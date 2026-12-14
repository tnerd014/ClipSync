import express from 'express';
import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface ClipItem {
  id: string;
  content: string;
  timestamp: number;
  device: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  category?: 'note' | 'code' | 'url' | 'number';
  fileIds?: string[];
  noteId?: string;
}

interface NoteState {
  id: string;
  content: string;
  color: string;
  fontSize: 'sm' | 'base' | 'lg';
  updatedAt: number;
  updatedBy: string;
  rev?: number;
  fileIds?: string[];
}

interface ClientMeta {
  ws: WebSocket;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  isHost: boolean;
  isTyping?: boolean;
}

interface SharedFileMeta {
  id: string;
  name: string; // May be E2EE-encrypted string when E2EE is enabled
  size: number;
  mime: string;
  senderDeviceId: string;
  senderDeviceName: string;
  createdAt: number;
  encrypted: boolean;
  noteId?: string;
}

interface SessionData {
  pin: string;
  hostDeviceId: string | null;
  note: NoteState & { isDefault?: boolean };
  history: ClipItem[];
  files: SharedFileMeta[];
  deletedIds: Set<string>;
  deletedContents: Set<string>;
  lastClearedAt: number;
  lastActivity: number;
}

interface RateLimitEntry {
  failedCount: number;
  lockedUntil: number;
  lastAttempt: number;
}

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 2 * 60 * 1000; // 2 minutes
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 1000;
const MAX_WS_CONNECTIONS = 2000;
const UNAUTH_WS_TIMEOUT_MS = 15 * 1000;
const MAX_TOMBSTONES = 500;
const MAX_NOTE_CONTENT_LEN = 512 * 1024;

function addBoundedTombstone(set: Set<string>, value: string) {
  if (!value) return;
  if (set.size >= MAX_TOMBSTONES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function sanitizeClipItem(raw: any): ClipItem | null {
  if (!raw || typeof raw !== 'object' || typeof raw.content !== 'string') return null;
  const content = raw.content.slice(0, MAX_NOTE_CONTENT_LEN);
  if (!content.trim()) return null;
  const deviceType: ClipItem['deviceType'] =
    raw.deviceType === 'mobile' || raw.deviceType === 'tablet' ? raw.deviceType : 'desktop';
  const category: ClipItem['category'] =
    raw.category === 'code' || raw.category === 'url' || raw.category === 'number' ? raw.category : 'note';
  return {
    id:
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `clip-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    content,
    timestamp: Number.isFinite(Number(raw.timestamp)) ? Number(raw.timestamp) : Date.now(),
    device: typeof raw.device === 'string' ? raw.device.slice(0, 64) : 'Device',
    deviceType,
    fileIds: Array.isArray(raw.fileIds)
      ? raw.fileIds.filter((x: unknown) => typeof x === 'string' && x.trim()).slice(0, 50)
      : undefined,
    noteId: typeof raw.noteId === 'string' && raw.noteId.trim() ? raw.noteId.trim().slice(0, 64) : undefined,
    category,
  };
}

function sanitizeHistoryArray(rawList: unknown): ClipItem[] {
  if (!Array.isArray(rawList)) return [];
  const out: ClipItem[] = [];
  for (const item of rawList) {
    const clean = sanitizeClipItem(item);
    if (clean) out.push(clean);
    if (out.length >= 50) break;
  }
  return out;
}

function normalizeSessionId(raw: unknown): string {
  if (typeof raw !== 'string') return 'DEFAULT';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
  return cleaned || 'DEFAULT';
}

// In-memory sessions store
const sessions = new Map<string, SessionData>();
const clients = new Map<WebSocket, ClientMeta>();
const pinRateLimits = new Map<string, RateLimitEntry>();

function generatePin(): string {
  return String(crypto.randomInt(1000, 10000));
}

function timingSafePinEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected.trim(), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isStrictLoopback(req: http.IncomingMessage): boolean {
  if (req.headers['x-forwarded-for']) return false;
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

const MAX_ROOM_PIN_ATTEMPTS = 12;
const MAX_RATE_LIMIT_ENTRIES = 5000;

function getRateLimitKey(req: http.IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    const parts = fwd
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // Prefer the rightmost entry appended by the trusted reverse proxy (e.g. Cloud Run)
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

function pruneRateLimitMap(now: number) {
  if (pinRateLimits.size < MAX_RATE_LIMIT_ENTRIES) return;
  for (const [k, v] of pinRateLimits.entries()) {
    if (v.lockedUntil <= now && now - v.lastAttempt > RATE_LIMIT_WINDOW_MS) {
      pinRateLimits.delete(k);
    }
  }
  while (pinRateLimits.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldest = pinRateLimits.keys().next().value;
    if (!oldest) break;
    pinRateLimits.delete(oldest);
  }
}

function checkBucketLimit(bucketKey: string, now: number): { allowed: boolean; retryAfterSec: number } {
  const entry = pinRateLimits.get(bucketKey);
  if (!entry) return { allowed: true, retryAfterSec: 0 };
  if (entry.lockedUntil > now) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)) };
  }
  if (now - entry.lastAttempt > RATE_LIMIT_WINDOW_MS) {
    pinRateLimits.delete(bucketKey);
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordBucketFailure(
  bucketKey: string,
  maxAttempts: number,
  now: number
): { locked: boolean; remaining: number; retryAfterSec: number } {
  pruneRateLimitMap(now);
  const prev = pinRateLimits.get(bucketKey);
  const failedCount = prev && now - prev.lastAttempt <= RATE_LIMIT_WINDOW_MS ? prev.failedCount + 1 : 1;
  if (failedCount >= maxAttempts) {
    pinRateLimits.set(bucketKey, { failedCount: 0, lockedUntil: now + PIN_LOCKOUT_MS, lastAttempt: now });
    return { locked: true, remaining: 0, retryAfterSec: Math.ceil(PIN_LOCKOUT_MS / 1000) };
  }
  pinRateLimits.set(bucketKey, { failedCount, lockedUntil: 0, lastAttempt: now });
  return { locked: false, remaining: maxAttempts - failedCount, retryAfterSec: 0 };
}

function checkRateLimit(ip: string, sessionId?: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const ipCheck = checkBucketLimit(`ip:${ip}`, now);
  if (!ipCheck.allowed) return ipCheck;
  if (sessionId) {
    const roomCheck = checkBucketLimit(`room:${normalizeSessionId(sessionId)}`, now);
    if (!roomCheck.allowed) return roomCheck;
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordFailedPin(
  ip: string,
  sessionId?: string
): { locked: boolean; remaining: number; retryAfterSec: number } {
  const now = Date.now();
  const ipFail = recordBucketFailure(`ip:${ip}`, MAX_PIN_ATTEMPTS, now);
  if (sessionId) {
    const roomFail = recordBucketFailure(
      `room:${normalizeSessionId(sessionId)}`,
      MAX_ROOM_PIN_ATTEMPTS,
      now
    );
    if (roomFail.locked) return roomFail;
    if (!ipFail.locked && roomFail.remaining < ipFail.remaining) {
      return roomFail;
    }
  }
  return ipFail;
}

function clearFailedPin(ip: string, sessionId?: string) {
  pinRateLimits.delete(`ip:${ip}`);
  if (sessionId) {
    pinRateLimits.delete(`room:${normalizeSessionId(sessionId)}`);
  }
}

function evictOldestIdleSession() {
  let oldestKey: string | null = null;
  let oldestTime = Infinity;
  for (const [key, sess] of sessions.entries()) {
    if (key === 'DEFAULT') continue;
    if (getSessionClients(key).length === 0 && sess.lastActivity < oldestTime) {
      oldestTime = sess.lastActivity;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    sessions.delete(oldestKey);
  }
}

function getOrCreateSession(sessionId: string): SessionData {
  const normalized = normalizeSessionId(sessionId);
  let session = sessions.get(normalized);
  if (!session) {
    if (sessions.size >= MAX_SESSIONS) {
      evictOldestIdleSession();
    }
    session = {
      pin: generatePin(),
      hostDeviceId: null,
      note: {
        id: 'note-1',
        content: '',
        color: 'amber',
        fontSize: 'base',
        updatedAt: 0,
        updatedBy: 'ClipSync',
        rev: 1,
        isDefault: true,
      },
      history: [],
      files: [],
      deletedIds: new Set(),
      deletedContents: new Set(),
      lastClearedAt: 0,
      lastActivity: Date.now(),
    };
    sessions.set(normalized, session);
  } else {
    session.lastActivity = Date.now();
  }
  return session;
}

function broadcastToSession(sessionId: string, payload: any, senderWs?: WebSocket) {
  const normalized = normalizeSessionId(sessionId);
  const json = JSON.stringify(payload);
  for (const [ws, meta] of clients.entries()) {
    if (meta.sessionId !== normalized) continue;
    if (ws.readyState === WebSocket.OPEN) {
      if (!senderWs || ws !== senderWs) {
        ws.send(json);
      }
    }
  }
}

function sendToDeviceInSession(
  sessionId: string,
  targetDeviceId: string,
  payload: any
): boolean {
  const normalized = normalizeSessionId(sessionId);
  const json = JSON.stringify(payload);
  let sent = false;
  for (const [ws, meta] of clients.entries()) {
    if (meta.sessionId === normalized && meta.deviceId === targetDeviceId && ws.readyState === WebSocket.OPEN) {
      ws.send(json);
      sent = true;
    }
  }
  return sent;
}

function pruneFilesForDevice(sessionId: string, deviceId: string): boolean {
  const session = sessions.get(normalizeSessionId(sessionId));
  if (!session || session.files.length === 0) return false;
  const before = session.files.length;
  session.files = session.files.filter((f) => f.senderDeviceId !== deviceId);
  return session.files.length !== before;
}

function getSessionClients(sessionId: string) {
  const normalized = normalizeSessionId(sessionId);
  const result: Array<{ deviceId: string; deviceName: string; deviceType: string; isTyping?: boolean }> = [];
  for (const [, meta] of clients.entries()) {
    if (meta.sessionId !== normalized) continue;
    result.push({
      deviceId: meta.deviceId,
      deviceName: meta.deviceName,
      deviceType: meta.deviceType,
      isTyping: meta.isTyping,
    });
  }
  return result;
}

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024 });

  app.use(express.json({ limit: '2mb' }));

  // Public health check (never exposes session PIN; CORS enabled for Android/Electron Ping diagnostics)
  app.options('/api/health', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.sendStatus(204);
  });
  app.get('/api/health', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok', e2ee: true, timestamp: Date.now() });
  });

  // Public Privacy Policy route (for Play Store listing & browser access)
  app.get('/privacy', (req, res) => {
    const filePath =
      process.env.NODE_ENV === 'production'
        ? path.resolve(__dirname, 'dist/privacy.html')
        : path.resolve(__dirname, 'public/privacy.html');
    res.sendFile(filePath);
  });

  // Helper to authorize PIN-protected REST endpoints with brute-force lockout
  const requirePinHeader = (
    req: express.Request,
    res: express.Response,
    rawSessionId: string
  ): { sessionId: string; session: SessionData } | null => {
    const ip = getRateLimitKey(req);
    const sessionId = normalizeSessionId(rawSessionId);
    const limit = checkRateLimit(ip, sessionId);
    if (!limit.allowed) {
      res.status(429).json({ error: `Too many PIN attempts. Retry in ${limit.retryAfterSec}s.` });
      return null;
    }
    const session = sessionId === 'DEFAULT' ? getOrCreateSession('DEFAULT') : sessions.get(sessionId);
    const provided = String(req.headers['x-clipsync-pin'] || '');
    if (!session || !timingSafePinEqual(provided, session.pin)) {
      const fail = recordFailedPin(ip, sessionId);
      const msg = fail.locked
        ? `Too many wrong PINs. Locked for ${fail.retryAfterSec}s.`
        : 'Invalid room or x-clipsync-pin header.';
      res.status(fail.locked ? 429 : 401).json({ error: msg });
      return null;
    }
    clearFailedPin(ip, sessionId);
    session.lastActivity = Date.now();
    return { sessionId, session };
  };

  app.get('/api/session/:id', (req, res) => {
    const auth = requirePinHeader(req, res, req.params.id);
    if (!auth) return;
    res.json({
      sessionId: auth.sessionId,
      note: auth.session.note,
      history: auth.session.history,
      activeDevices: getSessionClients(auth.sessionId).length,
    });
  });

  // Direct Binary Downloads for Windows Desktop
  app.get('/api/download/windows-exe', (req, res) => {
    const exePath = path.resolve(__dirname, 'electron/dist-electron/win-unpacked/ClipSync.exe');
    res.download(exePath, 'ClipSync.exe', (err) => {
      if (err) {
        console.error('Error downloading ClipSync.exe:', err);
        res.status(404).send('Executable is being compiled. Please try again in a few moments.');
      }
    });
  });

  app.get('/api/download/windows-bundle', (req, res) => {
    const bundlePath = path.resolve(__dirname, 'electron/dist-electron/ClipSync-Windows-x64.tar.gz');
    res.download(bundlePath, 'ClipSync-Windows-x64.tar.gz', (err) => {
      if (err) {
        console.error('Error downloading Windows bundle:', err);
        res.status(404).send('Bundle not found.');
      }
    });
  });

  // REST paste endpoint for quick webhooks / script integration (PIN-protected)
  app.post('/api/session/:id/paste', (req, res) => {
    const auth = requirePinHeader(req, res, req.params.id);
    if (!auth) return;
    const { sessionId, session } = auth;
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const device = typeof req.body?.device === 'string' ? req.body.device.slice(0, 64) : 'API / Webhook';

    if (!text.trim()) {
      return res.status(400).json({ error: 'Text cannot be empty' });
    }

    session.note.content = text;
    session.note.updatedAt = Date.now();
    session.note.updatedBy = device;
    session.note.isDefault = false;

    const newClip: ClipItem = {
      id: 'clip-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      content: text,
      timestamp: Date.now(),
      device: device,
      deviceType: 'desktop',
      category: 'note',
    };
    session.history.unshift(newClip);
    if (session.history.length > 50) session.history.pop();

    broadcastToSession(sessionId, {
      type: 'sync',
      note: session.note,
      history: session.history,
      clients: getSessionClients(sessionId),
    });

    res.json({ success: true, clipId: newClip.id });
  });

  // WebSocket connections
  wss.on('connection', (ws, req) => {
    if (wss.clients.size > MAX_WS_CONNECTIONS) {
      ws.close(1013, 'Server busy');
      return;
    }
    let currentSessionId = 'DEFAULT';
    const isLoopback = isStrictLoopback(req);
    const clientIp = getRateLimitKey(req);

    const authTimer = setTimeout(() => {
      if (!clients.has(ws) && ws.readyState === WebSocket.OPEN) {
        try { ws.close(4001, 'Authentication timeout'); } catch {}
      }
    }, UNAUTH_WS_TIMEOUT_MS);
    ws.once('close', () => clearTimeout(authTimer));

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!msg || typeof msg.type !== 'string') return;

        // Heartbeat ping/pong
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({
            type: 'pong',
            timestamp: msg.timestamp || Date.now(),
            serverTime: Date.now(),
          }));
          return;
        }

        if (msg.type === 'join') {
          const requestedSessionId = normalizeSessionId(msg.sessionId);
          // If this socket was previously authenticated in a different room, remove old presence cleanly
          const prevMeta = clients.get(ws);
          if (prevMeta && prevMeta.sessionId !== requestedSessionId) {
            clients.delete(ws);
            broadcastToSession(prevMeta.sessionId, {
              type: 'presence',
              clients: getSessionClients(prevMeta.sessionId),
              event: 'left',
              deviceName: prevMeta.deviceName,
            });
          }

          currentSessionId = requestedSessionId;
          const session = getOrCreateSession(currentSessionId);
          const roomClientCount = getSessionClients(currentSessionId).length;
          const incomingDeviceId =
            typeof msg.deviceId === 'string' && msg.deviceId.trim()
              ? msg.deviceId.trim().slice(0, 64)
              : 'dev-' + crypto.randomBytes(4).toString('hex');

          // Host claim: strict loopback desktop OR the very first creator claiming an empty unclaimed room
          const isLocalDesktopHost = Boolean(isLoopback && msg.isDesktop);
          const isCustomRoom = currentSessionId !== 'DEFAULT' && currentSessionId.length >= 6;
          const isInitialHostClaim = Boolean(
            !session.hostDeviceId && roomClientCount === 0 && (msg.isDesktop || isCustomRoom)
          );
          const isVerifiedHost = isLocalDesktopHost || isInitialHostClaim;

          if (!isVerifiedHost && session.pin) {
            const limit = checkRateLimit(clientIp, currentSessionId);
            if (!limit.allowed) {
              ws.send(JSON.stringify({
                type: 'auth:error',
                sessionId: currentSessionId,
                requiresPin: true,
                locked: true,
                retryAfterSec: limit.retryAfterSec,
                message: `Too many tries. Wait ${limit.retryAfterSec}s`,
              }));
              return;
            }

            const providedPin = typeof msg.pin === 'string' ? msg.pin : '';
            if (!timingSafePinEqual(providedPin, session.pin)) {
              const fail = recordFailedPin(clientIp, currentSessionId);
              ws.send(JSON.stringify({
                type: 'auth:error',
                sessionId: currentSessionId,
                requiresPin: true,
                locked: fail.locked,
                retryAfterSec: fail.retryAfterSec,
                message: fail.locked
                  ? `Locked for ${fail.retryAfterSec}s`
                  : `Incorrect PIN (${fail.remaining} left)`,
              }));
              return;
            }
            clearFailedPin(clientIp, currentSessionId);
          }

          if (isVerifiedHost && !session.hostDeviceId) {
            session.hostDeviceId = incomingDeviceId;
            // Preserve the host's non-placeholder 4-digit PIN across server restarts
            if (
              isInitialHostClaim &&
              typeof msg.pin === 'string' &&
              /^\d{4}$/.test(msg.pin.trim()) &&
              msg.pin.trim() !== '4819'
            ) {
              session.pin = msg.pin.trim();
            }
          }
          const isHost = isVerifiedHost || (session.hostDeviceId === incomingDeviceId);

          clients.set(ws, {
            ws,
            sessionId: currentSessionId,
            deviceId: incomingDeviceId,
            deviceName: typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Browser',
            deviceType: msg.deviceType === 'mobile' || msg.deviceType === 'tablet' ? msg.deviceType : 'desktop',
            isHost,
          });

          // 1. Smart Active Note Resolution on Handshake (with clock-skew clamp & peer broadcast)
          let noteChangedOnJoin = false;
          let historyChangedOnJoin = false;
          const nowMs = Date.now();
          if (msg.note && typeof msg.note.content === 'string') {
            const incomingText = msg.note.content.trim();
            const existingText = (session.note.content || '').trim();
            const rawIncomingTime = Number(msg.note.updatedAt) || 0;
            const incomingTime = rawIncomingTime > 0 ? Math.min(rawIncomingTime, nowMs + 5000) : 0;
            const existingTime = session.note.updatedAt || 0;

            if (session.note.isDefault || !existingText) {
              if (incomingText) {
                session.note = {
                  ...session.note,
                  content: msg.note.content,
                  updatedAt: incomingTime || nowMs,
                  updatedBy: msg.deviceName || 'Device',
                  rev: Math.max(session.note.rev || 1, msg.note.rev || 1),
                  isDefault: false,
                };
                noteChangedOnJoin = true;
              }
            } else if (incomingText && incomingText !== existingText) {
              if (incomingTime > existingTime) {
                const archivedOld: ClipItem = {
                  id: `clip-${nowMs}-arch`,
                  content: existingText,
                  timestamp: existingTime || nowMs - 1000,
                  device: session.note.updatedBy || 'PC',
                  deviceType: 'desktop',
                };
                if (!session.history.some((c) => c.content.trim() === existingText)) {
                  session.history = [archivedOld, ...session.history].slice(0, 50);
                  historyChangedOnJoin = true;
                }
                session.note = {
                  ...session.note,
                  content: msg.note.content,
                  updatedAt: incomingTime,
                  updatedBy: msg.deviceName || 'Phone',
                  rev: Math.max(session.note.rev || 1, msg.note.rev || 1) + 1,
                  isDefault: false,
                };
                noteChangedOnJoin = true;
              } else {
                const archivedIncoming: ClipItem = {
                  id: `clip-${nowMs}-arch`,
                  content: incomingText,
                  timestamp: incomingTime || nowMs - 1000,
                  device: msg.deviceName || 'Phone',
                  deviceType: msg.deviceType || 'mobile',
                };
                if (!session.history.some((c) => c.content.trim() === incomingText)) {
                  session.history = [archivedIncoming, ...session.history].slice(0, 50);
                  historyChangedOnJoin = true;
                }
              }
            }
          }

          // 2. 2-Way History Merge with Tombstone Filtering
          if (Array.isArray(msg.history) && msg.history.length > 0) {
            const combined = [...session.history];
            const prevLen = combined.length;
            for (const rawIncomingClip of msg.history) {
              const incomingClip = sanitizeClipItem(rawIncomingClip);
              if (!incomingClip) continue;
              const cleanContent = incomingClip.content.trim();

              if (session.lastClearedAt && (incomingClip.timestamp || 0) <= session.lastClearedAt) continue;
              if (session.deletedIds.has(incomingClip.id) || session.deletedContents.has(cleanContent)) continue;

              if (!combined.some((c) => c.id === incomingClip.id || c.content.trim() === cleanContent)) {
                combined.push(incomingClip);
              }
            }
            combined.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            session.history = combined.slice(0, 50);
            if (combined.length !== prevLen) {
              historyChangedOnJoin = true;
            }
          }

          // Keep already-connected peers in lockstep when a joining device updates the room note or history
          if (noteChangedOnJoin && roomClientCount > 0) {
            broadcastToSession(
              currentSessionId,
              {
                type: 'text:update',
                content: session.note.content,
                rev: session.note.rev,
                updatedAt: session.note.updatedAt,
                updatedBy: session.note.updatedBy,
                senderDeviceId: incomingDeviceId,
              },
              ws
            );
          }

          if (historyChangedOnJoin && roomClientCount > 0) {
            broadcastToSession(
              currentSessionId,
              {
                type: 'history:update',
                history: session.history,
              },
              ws
            );
          }

          const allRoomClients = getSessionClients(currentSessionId);
          ws.send(
            JSON.stringify({
              type: 'sync',
              sessionId: currentSessionId,
              pin: session.pin,
              note: session.note,
              history: session.history,
              files: session.files,
              clients: allRoomClients,
              isHost,
              roomCreated: isInitialHostClaim,
            })
          );

          broadcastToSession(currentSessionId, {
            type: 'presence',
            clients: allRoomClients,
            event: 'joined',
            deviceName: msg.deviceName,
          });
          return;
        }

        // All other actions strictly require an authenticated joined socket
        const senderMeta = clients.get(ws);
        if (!senderMeta) {
          ws.send(JSON.stringify({
            type: 'auth:error',
            sessionId: currentSessionId,
            requiresPin: true,
            message: 'Authentication required',
          }));
          return;
        }
        currentSessionId = senderMeta.sessionId;

        if (msg.type === 'pin:update') {
          if (!senderMeta.isHost) return;
          const session = getOrCreateSession(currentSessionId);
          if (typeof msg.pin === 'string' && /^\d{4}$/.test(msg.pin.trim())) {
            session.pin = msg.pin.trim();
            broadcastToSession(currentSessionId, {
              type: 'pin:updated',
              pin: session.pin,
            });
          }
        } else if (msg.type === 'device:kick') {
          if (!senderMeta.isHost) return;
          const targetId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId : '';
          if (!targetId || targetId === senderMeta.deviceId) return;
          let kickedAny = false;
          for (const [clientWs, meta] of clients.entries()) {
            if (meta.sessionId === currentSessionId && meta.deviceId === targetId) {
              try {
                clientWs.send(JSON.stringify({
                  type: 'auth:error',
                  kicked: true,
                  requiresPin: true,
                  message: 'Disconnected by host',
                }));
                clientWs.close(4003, 'Disconnected by host');
              } catch {}
              clients.delete(clientWs);
              kickedAny = true;
            }
          }
          if (kickedAny) {
            const session = getOrCreateSession(currentSessionId);
            // Rotate PIN on kick so the removed device cannot immediately reconnect
            session.pin = generatePin();
            broadcastToSession(currentSessionId, {
              type: 'pin:updated',
              pin: session.pin,
            });
          }
          if (pruneFilesForDevice(currentSessionId, targetId)) {
            const session = getOrCreateSession(currentSessionId);
            broadcastToSession(currentSessionId, {
              type: 'file:sync',
              files: session.files,
            });
          }
          broadcastToSession(currentSessionId, {
            type: 'presence',
            clients: getSessionClients(currentSessionId),
            event: 'kicked',
          });
        } else if (msg.type === 'text:update') {
          if (typeof msg.content !== 'string') return;
          const session = getOrCreateSession(currentSessionId);
          const safeContent = msg.content.slice(0, MAX_NOTE_CONTENT_LEN);

          const nextRev = Math.max(session.note.rev || 0, Number(msg.rev) || 0) + 1;
          session.note.rev = nextRev;
          if (typeof msg.noteId === 'string' && msg.noteId.trim()) {
            session.note.id = msg.noteId.trim().slice(0, 64);
          }
          if (Array.isArray(msg.fileIds)) {
            session.note.fileIds = msg.fileIds.filter((x: unknown) => typeof x === 'string' && x.trim()).slice(0, 50);
          }
          session.note.content = safeContent;
          session.note.updatedAt = Date.now();
          session.note.updatedBy = typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Connected Device';
          session.note.isDefault = false;

          broadcastToSession(
            currentSessionId,
            {
              type: 'text:update',
              noteId: session.note.id,
              fileIds: session.note.fileIds,
              content: safeContent,
              rev: nextRev,
              updatedAt: session.note.updatedAt,
              updatedBy: session.note.updatedBy,
              senderDeviceId: senderMeta.deviceId,
            },
            ws
          );
        } else if (msg.type === 'style:update') {
          const session = getOrCreateSession(currentSessionId);
          if (typeof msg.color === 'string' && msg.color.length <= 32) session.note.color = msg.color;
          if (msg.fontSize === 'sm' || msg.fontSize === 'base' || msg.fontSize === 'lg') {
            session.note.fontSize = msg.fontSize;
          }
          session.note.updatedAt = Date.now();

          broadcastToSession(currentSessionId, {
            type: 'style:update',
            color: session.note.color,
            fontSize: session.note.fontSize,
            updatedAt: session.note.updatedAt,
          });
        } else if (msg.type === 'history:add') {
          const session = getOrCreateSession(currentSessionId);
          const cleanClip = sanitizeClipItem(msg.clip);
          if (cleanClip) {
            const clean = cleanClip.content.trim();
            session.deletedContents.delete(clean);
            session.deletedIds.delete(cleanClip.id);
            session.history = [cleanClip, ...session.history.filter((c) => c.id !== cleanClip.id && c.content.trim() !== clean)].slice(0, 50);
            broadcastToSession(currentSessionId, {
              type: 'history:update',
              history: session.history,
            });
          }
        } else if (msg.type === 'clip:save') {
          const session = getOrCreateSession(currentSessionId);
          const text = typeof msg.content === 'string' ? msg.content.slice(0, MAX_NOTE_CONTENT_LEN) : '';
          if (!text.trim()) return;

          const clip: ClipItem = {
            id: 'clip-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
            content: text,
            timestamp: Date.now(),
            device: typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Device',
            deviceType: msg.deviceType === 'mobile' || msg.deviceType === 'tablet' ? msg.deviceType : 'desktop',
            category: 'note',
          };
          session.history.unshift(clip);
          if (session.history.length > 50) session.history.pop();

          broadcastToSession(currentSessionId, {
            type: 'history:update',
            history: session.history,
            newClip: clip,
          });
        } else if (msg.type === 'clip:delete') {
          const session = getOrCreateSession(currentSessionId);
          const clipId = typeof msg.clipId === 'string' ? msg.clipId.trim().slice(0, 64) : '';
          const clipContent = typeof msg.clipContent === 'string' ? msg.clipContent.trim().slice(0, MAX_NOTE_CONTENT_LEN) : '';
          if (clipId) addBoundedTombstone(session.deletedIds, clipId);
          if (clipContent) addBoundedTombstone(session.deletedContents, clipContent);
          for (const c of session.history) {
            if (clipId && c.id === clipId && typeof c.content === 'string') {
              addBoundedTombstone(session.deletedContents, c.content.trim());
            }
          }
          session.history = session.history.filter((c) => c.id !== clipId && (!clipContent || c.content.trim() !== clipContent));

          broadcastToSession(currentSessionId, {
            type: 'history:update',
            history: session.history,
          });
        } else if (msg.type === 'history:update' || msg.type === 'clip:clear_history') {
          const session = getOrCreateSession(currentSessionId);
          const nextHistory = msg.type === 'clip:clear_history' ? [] : sanitizeHistoryArray(msg.history);
          if (nextHistory.length === 0) {
            session.lastClearedAt = Date.now();
            session.deletedIds.clear();
            session.deletedContents.clear();
          }
          session.history = nextHistory;

          broadcastToSession(currentSessionId, {
            type: 'history:update',
            history: session.history,
          });
        } else if (msg.type === 'ping:notify' || msg.type === 'ping:buzz') {
          if (!currentSessionId) return;
          // Notify other devices (e.g. beep, haptic, visual bounce)
          broadcastToSession(
            currentSessionId,
            {
              type: 'ping:notify',
              fromDevice: senderMeta.deviceName || 'Device',
              timestamp: Date.now(),
            },
            ws
          );
        } else if (msg.type === 'file:offer') {
          const session = getOrCreateSession(currentSessionId);
          const rawFile = msg.file;
          if (!rawFile || typeof rawFile.id !== 'string' || typeof rawFile.name !== 'string') return;
          const cleanId = rawFile.id.trim().slice(0, 64);
          const size = Number(rawFile.size);
          if (!cleanId || !Number.isFinite(size) || size < 0 || size > 10 * 1024 * 1024 * 1024) return;
          const offer: SharedFileMeta = {
            id: cleanId,
            name: rawFile.name.slice(0, 1024),
            size: Math.floor(size),
            mime: typeof rawFile.mime === 'string' ? rawFile.mime.slice(0, 128) : 'application/octet-stream',
            senderDeviceId: senderMeta.deviceId,
            senderDeviceName: senderMeta.deviceName || 'Device',
            createdAt: Number.isFinite(Number(rawFile.createdAt)) ? Number(rawFile.createdAt) : Date.now(),
            encrypted: Boolean(rawFile.encrypted),
            noteId: typeof rawFile.noteId === 'string' ? rawFile.noteId.trim().slice(0, 64) : undefined,
          };
          session.files = [offer, ...session.files.filter((f) => f.id !== cleanId)].slice(0, 50);
          broadcastToSession(currentSessionId, {
            type: 'file:sync',
            files: session.files,
          });
        } else if (msg.type === 'file:remove') {
          const session = getOrCreateSession(currentSessionId);
          const fileId = typeof msg.fileId === 'string' ? msg.fileId.trim() : '';
          if (!fileId) return;
          const before = session.files.length;
          session.files = session.files.filter(
            (f) => !(f.id === fileId && (f.senderDeviceId === senderMeta.deviceId || senderMeta.isHost))
          );
          if (session.files.length !== before) {
            broadcastToSession(currentSessionId, {
              type: 'file:sync',
              files: session.files,
            });
          }
        } else if (msg.type === 'file:request') {
          const targetDeviceId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId.trim() : '';
          const fileId = typeof msg.fileId === 'string' ? msg.fileId.trim().slice(0, 64) : '';
          const transferId = typeof msg.transferId === 'string' ? msg.transferId.trim().slice(0, 64) : '';
          if (!targetDeviceId || !fileId || !transferId || targetDeviceId === senderMeta.deviceId) return;
          const delivered = sendToDeviceInSession(currentSessionId, targetDeviceId, {
            type: 'file:request',
            fileId,
            transferId,
            fromDeviceId: senderMeta.deviceId,
            fromDeviceName: senderMeta.deviceName || 'Device',
          });
          if (!delivered) {
            ws.send(JSON.stringify({
              type: 'rtc:signal',
              transferId,
              fromDeviceId: targetDeviceId,
              signal: { kind: 'unavailable', reason: 'Sender is offline' },
            }));
          }
        } else if (msg.type === 'rtc:signal') {
          const targetDeviceId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId.trim() : '';
          const transferId = typeof msg.transferId === 'string' ? msg.transferId.trim().slice(0, 64) : '';
          const signal = msg.signal;
          if (!targetDeviceId || !transferId || !signal || typeof signal !== 'object') return;
          if (targetDeviceId === senderMeta.deviceId) return;
          const allowedKinds = new Set([
            'offer', 'answer', 'ice', 'cancel', 'unavailable',
            'ws-fallback', 'ws-meta', 'ws-chunk', 'ws-ack', 'ws-done',
          ]);
          if (typeof signal.kind !== 'string' || !allowedKinds.has(signal.kind)) return;
          const maxSignalLen = signal.kind === 'ws-chunk' ? 196608 : 65536;
          if (JSON.stringify(signal).length > maxSignalLen) return;
          sendToDeviceInSession(currentSessionId, targetDeviceId, {
            type: 'rtc:signal',
            transferId,
            fromDeviceId: senderMeta.deviceId,
            signal,
          });
        } else if (msg.type === 'typing') {
          if (!currentSessionId) return;
          const meta = clients.get(ws);
          if (meta) {
            meta.isTyping = !!msg.isTyping;
          }
          broadcastToSession(
            currentSessionId,
            {
              type: 'presence',
              clients: getSessionClients(currentSessionId),
            },
            ws
          );
        }
      } catch (err) {
        console.error('WebSocket message error:', err);
      }
    });

    ws.on('close', () => {
      const meta = clients.get(ws);
      if (meta) {
        const sid = meta.sessionId;
        const name = meta.deviceName;
        const devId = meta.deviceId;
        clients.delete(ws);
        // Only remove file offers if this device has no other active socket in the room
        const stillOnline = getSessionClients(sid).some((c) => c.deviceId === devId);
        if (!stillOnline && pruneFilesForDevice(sid, devId)) {
          const session = sessions.get(normalizeSessionId(sid));
          if (session) {
            broadcastToSession(sid, {
              type: 'file:sync',
              files: session.files,
            });
          }
        }
        broadcastToSession(sid, {
          type: 'presence',
          clients: getSessionClients(sid),
          event: 'left',
          deviceName: name,
        });
      }
    });
  });

  // Serve static assets in production or Vite middleware in development
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist/index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`ClipSync full-stack server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
