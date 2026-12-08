// Electron Main Process for Windows Sticky Notes (Serverless LAN Sync)
// Zero cloud servers, zero cloud databases
const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, screen, shell, dialog } = require('electron');
const path = require('path');
const os = require('os');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

let mainWindow = null;
let tray = null;
let embeddedServer = null;
let wss = null;
let currentLanPort = 8432;

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 2 * 60 * 1000; // 2 minutes
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

// In-memory sessions store
const sessions = new Map();
const clients = new Map(); // ws -> clientMeta
const pinRateLimits = new Map(); // ip -> { failedCount, lockedUntil, lastAttempt }

// Direct P2P file saving & registered file viewer state
const MAX_ACTIVE_FILE_SAVES = 4;
const MAX_FILE_CHUNK_B64_LEN = 1024 * 1024;
const MAX_SAVED_FILE_RECORDS = 200;
const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.scr', '.pif', '.cpl', '.hta', '.reg', '.lnk', '.sh', '.app',
]);
const pendingFileSaves = new Map(); // token -> { stream, targetPath, fileName, folderLabel }
const savedFileRegistry = new Map(); // savedId -> { path, fileName, folderLabel, savedAt }

function getSettingsFilePath() {
  return path.join(app.getPath('userData'), 'notejotter-settings.json');
}

function getSavedRegistryFilePath() {
  return path.join(app.getPath('userData'), 'notejotter-saved-files.json');
}

function readDesktopSettings() {
  try {
    const raw = fs.readFileSync(getSettingsFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDesktopSettings(next) {
  try {
    fs.writeFileSync(getSettingsFilePath(), JSON.stringify(next, null, 2), 'utf8');
  } catch {}
}

function loadSavedFileRegistry() {
  try {
    const raw = fs.readFileSync(getSavedRegistryFilePath(), 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (item && typeof item.id === 'string' && typeof item.path === 'string') {
        savedFileRegistry.set(item.id, {
          path: item.path,
          fileName: String(item.fileName || path.basename(item.path)),
          folderLabel: String(item.folderLabel || 'Downloads'),
          savedAt: Number(item.savedAt || Date.now()),
        });
      }
    }
  } catch {}
}

function persistSavedFileRegistry() {
  try {
    const entries = Array.from(savedFileRegistry.entries())
      .sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0))
      .slice(0, MAX_SAVED_FILE_RECORDS);
    savedFileRegistry.clear();
    const arr = [];
    for (const [id, meta] of entries) {
      savedFileRegistry.set(id, meta);
      arr.push({ id, ...meta });
    }
    fs.writeFileSync(getSavedRegistryFilePath(), JSON.stringify(arr, null, 2), 'utf8');
  } catch {}
}

function formatFolderLabel(dirPath, isCustom) {
  if (!isCustom) return 'Downloads';
  const base = path.basename(dirPath);
  const parent = path.basename(path.dirname(dirPath));
  if (parent && base && parent !== path.parse(dirPath).root) {
    return `${parent}/${base}`;
  }
  return base || dirPath;
}

function getEffectiveDownloadDir() {
  const defaultDir = app.getPath('downloads');
  const settings = readDesktopSettings();
  const customDir = typeof settings.downloadDir === 'string' ? settings.downloadDir.trim() : '';
  if (customDir) {
    try {
      const resolved = path.resolve(customDir);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return {
          dir: resolved,
          label: formatFolderLabel(resolved, true),
          isCustom: true,
        };
      }
    } catch {}
  }
  return {
    dir: path.resolve(defaultDir),
    label: 'Downloads',
    isCustom: false,
  };
}

function sanitizeDesktopFilename(raw) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 140);
  return cleaned || 'shared-file.bin';
}

function resolveUniqueTargetPath(dirPath, safeName) {
  const resolvedDir = path.resolve(dirPath);
  const parsed = path.parse(safeName);
  const base = parsed.name || 'shared-file';
  const ext = parsed.ext || '';
  for (let i = 0; i < 500; i++) {
    const candidateName = i === 0 ? safeName : `${base} (${i})${ext}`;
    const candidatePath = path.resolve(resolvedDir, candidateName);
    if (!candidatePath.startsWith(resolvedDir + path.sep)) {
      throw new Error('Invalid destination path');
    }
    if (!fs.existsSync(candidatePath)) {
      return { targetPath: candidatePath, fileName: candidateName };
    }
  }
  const fallbackName = `${base}_${Date.now()}${ext}`;
  const fallbackPath = path.resolve(resolvedDir, fallbackName);
  if (!fallbackPath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Invalid destination path');
  }
  return { targetPath: fallbackPath, fileName: fallbackName };
}

function abortDesktopFileSave(token) {
  if (!token) return;
  const entry = pendingFileSaves.get(token);
  if (!entry) return;
  pendingFileSaves.delete(token);
  try {
    entry.stream.destroy();
  } catch {}
  try {
    if (fs.existsSync(entry.targetPath)) {
      fs.unlinkSync(entry.targetPath);
    }
  } catch {}
}

function generatePin() {
  return String(crypto.randomInt(1000, 10000));
}

function timingSafePinEqual(provided, expected) {
  const a = Buffer.from(String(provided || '').trim(), 'utf8');
  const b = Buffer.from(String(expected || '').trim(), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = pinRateLimits.get(ip);
  if (!entry) return { allowed: true, retryAfterSec: 0 };
  if (entry.lockedUntil > now) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)) };
  }
  if (now - entry.lastAttempt > RATE_LIMIT_WINDOW_MS) {
    pinRateLimits.delete(ip);
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordFailedPin(ip) {
  const now = Date.now();
  const prev = pinRateLimits.get(ip);
  const failedCount = prev && now - prev.lastAttempt <= RATE_LIMIT_WINDOW_MS ? prev.failedCount + 1 : 1;
  if (failedCount >= MAX_PIN_ATTEMPTS) {
    pinRateLimits.set(ip, { failedCount: 0, lockedUntil: now + PIN_LOCKOUT_MS, lastAttempt: now });
    return { locked: true, remaining: 0, retryAfterSec: Math.ceil(PIN_LOCKOUT_MS / 1000) };
  }
  pinRateLimits.set(ip, { failedCount, lockedUntil: 0, lastAttempt: now });
  return { locked: false, remaining: MAX_PIN_ATTEMPTS - failedCount, retryAfterSec: 0 };
}

function clearFailedPin(ip) {
  pinRateLimits.delete(ip);
}

function kickDeviceById(targetDeviceId) {
  if (!targetDeviceId) return false;
  let removed = false;
  for (const [clientWs, meta] of clients.entries()) {
    if (!meta.isHost && meta.deviceId === targetDeviceId) {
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
      removed = true;
    }
  }
  if (removed) {
    if (pruneFilesForDevice('DEFAULT', targetDeviceId)) {
      const session = getOrCreateSession('DEFAULT');
      broadcastToSession('DEFAULT', {
        type: 'file:sync',
        files: session.files,
      });
    }
    const remoteClients = getSessionClients('DEFAULT');
    broadcastToSession('DEFAULT', {
      type: 'presence',
      clients: remoteClients,
      event: 'kicked',
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('lan:client-count', remoteClients.length);
    }
  }
  return removed;
}

function getOrCreateSession(sessionId) {
  const normalized = 'DEFAULT';
  let session = sessions.get(normalized);
  if (!session) {
    session = {
      pin: generatePin(),
      note: {
        id: 'note-1',
        content: '',
        color: 'yellow',
        fontSize: 'base',
        updatedAt: 0,
        updatedBy: 'ClipSync Desktop',
        rev: 1,
        isDefault: true,
      },
      history: [],
      files: [],
      deletedIds: new Set(),
      deletedContents: new Set(),
      lastClearedAt: 0,
    };
    sessions.set(normalized, session);
  }
  return session;
}

function sendToDevice(targetDeviceId, payload) {
  const json = JSON.stringify(payload);
  let sent = false;
  for (const [ws, meta] of clients.entries()) {
    if (meta.deviceId === targetDeviceId && ws.readyState === WebSocket.OPEN) {
      ws.send(json);
      sent = true;
    }
  }
  return sent;
}

function pruneFilesForDevice(sessionId, deviceId) {
  const session = getOrCreateSession(sessionId);
  if (!session.files || session.files.length === 0) return false;
  const before = session.files.length;
  session.files = session.files.filter(f => f.senderDeviceId !== deviceId);
  return session.files.length !== before;
}

function getSessionClients(sessionId) {
  const result = [];
  for (const [, meta] of clients.entries()) {
    // Only count remote/phone connections, not the PC's own local loopback socket
    if (!meta.isHost) {
      result.push({
        deviceId: meta.deviceId,
        deviceName: meta.deviceName,
        deviceType: meta.deviceType,
        isTyping: meta.isTyping,
      });
    }
  }
  return result;
}

function broadcastToSession(sessionId, payload, senderWs) {
  const json = JSON.stringify(payload);
  for (const [ws] of clients.entries()) {
    if (ws.readyState === WebSocket.OPEN) {
      if (!senderWs || ws !== senderWs) {
        ws.send(json);
      }
    }
  }
}

// Find and prioritize physical LAN IPv4 addresses over virtual switches (WSL, Hyper-V, VirtualBox, Docker)
function getAllLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const name of Object.keys(interfaces)) {
    const lowerName = name.toLowerCase();
    const isVirtual = lowerName.includes('virtualbox') ||
                      lowerName.includes('vmware') ||
                      lowerName.includes('vethernet') ||
                      lowerName.includes('wsl') ||
                      lowerName.includes('docker') ||
                      lowerName.includes('loopback') ||
                      lowerName.includes('pseudo') ||
                      lowerName.includes('teredo') ||
                      lowerName.includes('tailscale') ||
                      lowerName.includes('zerotier') ||
                      lowerName.includes('hamachi') ||
                      lowerName.includes('hyper-v');

    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const ip = iface.address;
        if (ip.startsWith('169.254.') || ip === '127.0.0.1') continue;

        let priority = 10;
        if (isVirtual) priority -= 100;
        if (lowerName.includes('wi-fi') || lowerName.includes('wireless') || lowerName.includes('wlan')) priority += 60;
        if (lowerName.includes('ethernet') || lowerName.includes('eth') || lowerName.includes('lan')) priority += 40;
        if (ip.startsWith('192.168.')) priority += 20;
        else if (ip.startsWith('10.')) priority += 10;
        else if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) priority += 5;

        candidates.push({ name, ip, priority });
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates;
}

function getLocalIpAddress() {
  const all = getAllLocalIpAddresses();
  if (all.length > 0 && all[0].priority > 0) {
    return all[0].ip;
  }
  return all.length > 0 ? all[0].ip : '127.0.0.1';
}

// MIME types for serving static web files over LAN
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Start embedded local HTTP + WebSocket server inside Electron
function startEmbeddedLanServer() {
  const server = http.createServer((req, res) => {
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // API: Health / LAN Info (never exposes session PIN to unauthenticated callers)
    if (pathname === '/api/lan-info' || pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'online',
        e2ee: true,
        port: currentLanPort,
        device: 'Windows Desktop (ClipSync)',
        clients: getSessionClients('DEFAULT').length,
      }));
      return;
    }

    // Static Web App Serving over LAN (with strict path boundary check)
    const distDir = path.resolve(__dirname, 'dist');
    const relativeReqPath = (pathname === '/' ? 'index.html' : pathname).replace(/^[/\\]+/, '');
    let filePath = path.resolve(distDir, relativeReqPath);

    if (filePath !== distDir && !filePath.startsWith(distDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        const indexPath = path.join(distDir, 'index.html');
        fs.readFile(indexPath, (readErr, content) => {
          if (readErr) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ClipSync Windows LAN Host Active');
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(content);
          }
        });
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      fs.readFile(filePath, (readErr, content) => {
        if (readErr) {
          res.writeHead(500);
          res.end('Server Error');
        } else {
          res.writeHead(200, { 'Content-Type': contentType });
          res.end(content);
        }
      });
    });
  });

  wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024 });

  wss.on('connection', (ws, req) => {
    let currentSessionId = 'DEFAULT';
    const remoteIp = req?.socket?.remoteAddress || 'unknown';
    const isLoopback = !req?.headers?.['x-forwarded-for'] && (remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1');

    ws.on('message', (message) => {
      try {
        const msg = JSON.parse(message.toString());
        if (!msg || typeof msg.type !== 'string') return;

        // Heartbeat Ping / Pong
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({
            type: 'pong',
            timestamp: msg.timestamp || Date.now(),
            serverTime: Date.now(),
          }));
          return;
        }

        if (msg.type === 'join') {
          currentSessionId = 'DEFAULT';
          const session = getOrCreateSession(currentSessionId);
          const isDesktopLocal = Boolean(isLoopback && (msg.deviceType === 'desktop' || msg.isDesktop));

          // PIN Security Verification + Brute-Force Lockout for remote devices:
          if (!isDesktopLocal && session.pin) {
            const limit = checkRateLimit(remoteIp);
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

            const clientPin = typeof msg.pin === 'string' ? msg.pin : '';
            if (!timingSafePinEqual(clientPin, session.pin)) {
              const fail = recordFailedPin(remoteIp);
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
            clearFailedPin(remoteIp);
          }

          clients.set(ws, {
            ws,
            sessionId: currentSessionId,
            deviceId: typeof msg.deviceId === 'string' && msg.deviceId.trim()
              ? msg.deviceId.trim().slice(0, 64)
              : 'dev-' + crypto.randomBytes(4).toString('hex'),
            deviceName: typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Phone',
            deviceType: msg.deviceType === 'desktop' || msg.deviceType === 'tablet' ? msg.deviceType : 'mobile',
            isHost: isDesktopLocal,
          });

          // 1. Smart Active Note Resolution on Handshake (Prevents overwriting saved PC notes or offline phone notes)
          if (msg.note && typeof msg.note.content === 'string') {
            const incomingText = msg.note.content.trim();
            const existingText = (session.note.content || '').trim();
            const incomingTime = msg.note.updatedAt || 0;
            const existingTime = session.note.updatedAt || 0;

            if (session.note.isDefault || !existingText) {
              if (incomingText) {
                session.note = {
                  ...session.note,
                  content: msg.note.content,
                  updatedAt: Math.min(incomingTime || Date.now(), Date.now() + 5000),
                  updatedBy: msg.deviceName || 'Device',
                  rev: Math.max(session.note.rev || 1, msg.note.rev || 1),
                  isDefault: false,
                };
                broadcastToSession(currentSessionId, {
                  type: 'text:update',
                  content: session.note.content,
                  rev: session.note.rev,
                  updatedAt: session.note.updatedAt,
                  updatedBy: session.note.updatedBy,
                  senderDeviceId: msg.deviceId || '',
                }, ws);
              }
            } else if (incomingText && incomingText !== existingText) {
              const clampedIncoming = Math.min(incomingTime || 0, Date.now() + 5000);
              // Both devices have different non-empty notes: keep the newer one on the pad and archive the older one to history!
              if (clampedIncoming > existingTime) {
                const archivedOld = {
                  id: `clip-${Date.now()}-arch`,
                  content: existingText,
                  timestamp: existingTime || Date.now() - 1000,
                  device: session.note.updatedBy || 'PC',
                  deviceType: 'desktop',
                };
                if (!session.history.some(c => c.content.trim() === existingText)) {
                  session.history = [archivedOld, ...session.history].slice(0, 50);
                }
                session.note = {
                  ...session.note,
                  content: msg.note.content,
                  updatedAt: clampedIncoming,
                  updatedBy: msg.deviceName || 'Phone',
                  rev: Math.max(session.note.rev || 1, msg.note.rev || 1) + 1,
                  isDefault: false,
                };
                broadcastToSession(currentSessionId, {
                  type: 'text:update',
                  content: session.note.content,
                  rev: session.note.rev,
                  updatedAt: session.note.updatedAt,
                  updatedBy: session.note.updatedBy,
                  senderDeviceId: msg.deviceId || '',
                }, ws);
              } else {
                const archivedIncoming = {
                  id: `clip-${Date.now()}-arch`,
                  content: incomingText,
                  timestamp: clampedIncoming || Date.now() - 1000,
                  device: msg.deviceName || 'Phone',
                  deviceType: msg.deviceType || 'mobile',
                };
                if (!session.history.some(c => c.content.trim() === incomingText)) {
                  session.history = [archivedIncoming, ...session.history].slice(0, 50);
                }
              }
            }
          }

          // 2. 2-Way History Merge with Tombstone Filtering (Prevents deleted or cleared notes from resurrecting)
          if (Array.isArray(msg.history) && msg.history.length > 0) {
            const combined = [...session.history];
            for (const incomingClip of msg.history) {
              if (!incomingClip || !incomingClip.content) continue;
              const cleanContent = incomingClip.content.trim();
              if (!cleanContent) continue;

              // Skip if deleted or cleared previously
              if (session.lastClearedAt && (incomingClip.timestamp || 0) <= session.lastClearedAt) continue;
              if (session.deletedIds.has(incomingClip.id) || session.deletedContents.has(cleanContent)) continue;

              if (!combined.some(c => c.id === incomingClip.id || c.content.trim() === cleanContent)) {
                combined.push(incomingClip);
              }
            }
            combined.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            session.history = combined.slice(0, 50);
          }

          // Broadcast updated note & merged history to all connected devices
          broadcastToSession(currentSessionId, {
            type: 'history:update',
            history: session.history,
          }, ws);
          broadcastToSession(currentSessionId, {
            type: 'text:update',
            content: session.note.content,
            rev: session.note.rev,
            updatedAt: session.note.updatedAt,
            updatedBy: session.note.updatedBy,
          }, ws);

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:message', {
              type: 'history:update',
              history: session.history,
            });
            mainWindow.webContents.send('lan:message', {
              type: 'text:update',
              content: session.note.content,
              rev: session.note.rev,
              deviceName: session.note.updatedBy,
            });
          }

          // Send full current note, PIN & merged history back to newly authenticated device
          ws.send(JSON.stringify({
            type: 'sync',
            sessionId: currentSessionId,
            pin: session.pin,
            note: session.note,
            history: session.history,
            files: session.files || [],
            clients: getSessionClients(currentSessionId),
          }));

          // Notify everyone in session
          const remoteClients = getSessionClients(currentSessionId);
          broadcastToSession(currentSessionId, {
            type: 'presence',
            clients: remoteClients,
            event: isDesktopLocal ? 'host' : 'joined',
            deviceName: msg.deviceName,
          });

          // Notify Electron UI only when an actual remote device connects
          if (!isDesktopLocal && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:client-count', remoteClients.length);
            mainWindow.webContents.send('lan:client-connected', {
              deviceName: msg.deviceName || 'Phone',
              deviceType: msg.deviceType || 'mobile',
              clientsCount: remoteClients.length,
            });
          }
          return;
        }

        // Reject all messages from unauthenticated sockets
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

        if (msg.type === 'pin:update') {
          if (!senderMeta.isHost) return;
          const session = getOrCreateSession(currentSessionId);
          if (typeof msg.pin === 'string' && /^\d{4}$/.test(msg.pin.trim())) {
            session.pin = msg.pin.trim();
            broadcastToSession(currentSessionId, {
              type: 'pin:updated',
              pin: session.pin,
            });
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('lan:pin-updated', session.pin);
            }
          }
        } else if (msg.type === 'device:kick') {
          if (!senderMeta.isHost) return;
          if (typeof msg.targetDeviceId === 'string') {
            kickDeviceById(msg.targetDeviceId);
          }
        } else if (msg.type === 'text:update') {
          const session = getOrCreateSession(currentSessionId);

          const nextRev = Math.max(session.note.rev || 0, msg.rev || 0) + 1;
          session.note.rev = nextRev;
          session.note.content = msg.content;
          session.note.updatedAt = Date.now();
          session.note.updatedBy = msg.deviceName || 'Connected Device';
          session.note.isDefault = false;

          broadcastToSession(currentSessionId, {
            type: 'text:update',
            content: msg.content,
            rev: nextRev,
            updatedAt: session.note.updatedAt,
            updatedBy: session.note.updatedBy,
            senderDeviceId: msg.deviceId,
          }, ws);

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:message', {
              type: 'text:update',
              content: msg.content,
              rev: nextRev,
              senderDeviceId: msg.deviceId,
              deviceName: msg.deviceName,
            });
          }
        } else if (msg.type === 'style:update') {
          const session = getOrCreateSession(currentSessionId);
          if (msg.color) session.note.color = msg.color;
          if (msg.fontSize) session.note.fontSize = msg.fontSize;

          broadcastToSession(currentSessionId, {
            type: 'style:update',
            color: msg.color,
            fontSize: msg.fontSize,
          }, ws);
        } else if (msg.type === 'history:add') {
          const session = getOrCreateSession(currentSessionId);
          if (msg.clip && msg.clip.content) {
            const clean = msg.clip.content.trim();
            session.deletedContents.delete(clean);
            session.deletedIds.delete(msg.clip.id);
            session.history = [msg.clip, ...session.history.filter(c => c.id !== msg.clip.id && c.content.trim() !== clean)].slice(0, 50);
            broadcastToSession(currentSessionId, {
              type: 'history:update',
              history: session.history,
            });
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('lan:message', {
                type: 'history:update',
                history: session.history,
              });
            }
          }
        } else if (msg.type === 'clip:delete') {
          const session = getOrCreateSession(currentSessionId);
          if (msg.clipId) session.deletedIds.add(msg.clipId);
          if (msg.clipContent) session.deletedContents.add(msg.clipContent.trim());
          for (const c of session.history) {
            if (c.id === msg.clipId) {
              session.deletedContents.add(c.content.trim());
            }
          }
          session.history = session.history.filter(c => c.id !== msg.clipId && (!msg.clipContent || c.content.trim() !== msg.clipContent.trim()));
          broadcastToSession(currentSessionId, {
            type: 'history:update',
            history: session.history,
          });
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:message', {
              type: 'history:update',
              history: session.history,
            });
          }
        } else if (msg.type === 'history:update' || msg.type === 'clip:clear_history') {
          const session = getOrCreateSession(currentSessionId);
          const nextHistory = Array.isArray(msg.history) ? msg.history : [];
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
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:message', {
              type: 'history:update',
              history: session.history,
            });
          }
        } else if (msg.type === 'file:offer') {
          const session = getOrCreateSession(currentSessionId);
          const rawFile = msg.file;
          if (!rawFile || typeof rawFile.id !== 'string' || typeof rawFile.name !== 'string') return;
          const cleanId = rawFile.id.trim().slice(0, 64);
          const size = Number(rawFile.size);
          if (!cleanId || !Number.isFinite(size) || size < 0 || size > 10 * 1024 * 1024 * 1024) return;
          const offer = {
            id: cleanId,
            name: rawFile.name.slice(0, 1024),
            size: Math.floor(size),
            mime: typeof rawFile.mime === 'string' ? rawFile.mime.slice(0, 128) : 'application/octet-stream',
            senderDeviceId: senderMeta.deviceId,
            senderDeviceName: senderMeta.deviceName || 'Device',
            createdAt: Date.now(),
            encrypted: Boolean(rawFile.encrypted),
          };
          session.files = [offer, ...(session.files || []).filter(f => f.id !== cleanId)].slice(0, 12);
          broadcastToSession(currentSessionId, {
            type: 'file:sync',
            files: session.files,
          });
        } else if (msg.type === 'file:remove') {
          const session = getOrCreateSession(currentSessionId);
          const fileId = typeof msg.fileId === 'string' ? msg.fileId.trim() : '';
          if (!fileId) return;
          const before = (session.files || []).length;
          session.files = (session.files || []).filter(
            f => !(f.id === fileId && (f.senderDeviceId === senderMeta.deviceId || senderMeta.isHost))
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
          const delivered = sendToDevice(targetDeviceId, {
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
          const allowedKinds = new Set(['offer', 'answer', 'ice', 'cancel', 'unavailable']);
          if (typeof signal.kind !== 'string' || !allowedKinds.has(signal.kind)) return;
          if (JSON.stringify(signal).length > 65536) return;
          sendToDevice(targetDeviceId, {
            type: 'rtc:signal',
            transferId,
            fromDeviceId: senderMeta.deviceId,
            signal,
          });
        } else if (msg.type === 'ping:buzz') {
          broadcastToSession(currentSessionId, {
            type: 'ping:notify',
            fromDevice: msg.deviceName || 'Device',
          }, ws);
        }
      } catch (err) {
        console.error('[ClipSync] Error parsing WS message:', err);
      }
    });

    ws.on('close', () => {
      const meta = clients.get(ws);
      const wasAuthenticated = clients.delete(ws);
      if (!wasAuthenticated) return;
      if (meta && meta.deviceId) {
        let stillOnline = false;
        for (const [, other] of clients.entries()) {
          if (other.deviceId === meta.deviceId) {
            stillOnline = true;
            break;
          }
        }
        if (!stillOnline && pruneFilesForDevice(currentSessionId, meta.deviceId)) {
          const session = getOrCreateSession(currentSessionId);
          broadcastToSession(currentSessionId, {
            type: 'file:sync',
            files: session.files,
          });
        }
      }
      const remoteClients = getSessionClients(currentSessionId);
      broadcastToSession(currentSessionId, {
        type: 'presence',
        clients: remoteClients,
        event: 'left',
      });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('lan:client-count', remoteClients.length);
      }
    });
  });

  // Dynamic Port Binding with automatic fallback if occupied
  function startListening(port, maxPort) {
    server.listen(port, '0.0.0.0', () => {
      currentLanPort = port;
      console.log(`[ClipSync] Embedded LAN Host listening on http://${getLocalIpAddress()}:${port}`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('lan:port-updated', port);
      }
    });

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < maxPort) {
        console.warn(`[ClipSync] Port ${port} is occupied, retrying port ${port + 1}...`);
        startListening(port + 1, maxPort);
      } else {
        console.error('[ClipSync] LAN Server listen error:', err);
      }
    });
  }

  startListening(currentLanPort, currentLanPort + 10);
  embeddedServer = server;
}

let isSwappingWindow = false;
let ipcRegistered = false;

function createWindow(options = {}) {
  const isWidget = Boolean(options.isWidget);
  const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico'))
    ? path.join(__dirname, 'icon.ico')
    : path.join(__dirname, 'icon.png');

  const windowConfig = {
    width: isWidget ? 280 : 480,
    height: isWidget ? 360 : 620,
    minWidth: isWidget ? 220 : 260,
    minHeight: isWidget ? 240 : 200,
    ...(typeof options.x === 'number' && typeof options.y === 'number'
      ? { x: options.x, y: options.y }
      : {}),
    ...(isWidget
      ? {
          // Mini Widget Mode: Frameless sticky note without Windows 11 caption controls
          frame: false,
          alwaysOnTop: true,
        }
      : {
          // Standard Desktop Mode: Native Windows 11 caption controls + Snap Layouts
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: '#34180d',
            symbolColor: '#faf3e0',
            height: 38,
          },
        }),
    transparent: false,
    show: false,
    backgroundColor: '#171717',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  };

  const nextWindow = new BrowserWindow(windowConfig);
  const previousWindow = mainWindow;
  mainWindow = nextWindow;

  // Guard against untrusted popup windows or frame navigation: open http(s) links in user's browser
  const openSafeExternal = (rawUrl) => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
    } catch {}
  };

  nextWindow.webContents.setWindowOpenHandler(({ url }) => {
    openSafeExternal(url);
    return { action: 'deny' };
  });

  nextWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      const isLocalApp =
        parsed.protocol === 'file:' ||
        (process.env.NODE_ENV === 'development' &&
          parsed.protocol === 'http:' &&
          (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
          parsed.port === '3000');
      if (!isLocalApp) {
        event.preventDefault();
        openSafeExternal(targetUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  nextWindow.once('ready-to-show', () => {
    nextWindow.show();
    nextWindow.focus();
    if (previousWindow && !previousWindow.isDestroyed() && previousWindow !== nextWindow) {
      isSwappingWindow = true;
      previousWindow.destroy();
      isSwappingWindow = false;
    }
  });

  setTimeout(() => {
    if (nextWindow && !nextWindow.isDestroyed() && !nextWindow.isVisible()) {
      nextWindow.show();
      if (previousWindow && !previousWindow.isDestroyed() && previousWindow !== nextWindow) {
        isSwappingWindow = true;
        previousWindow.destroy();
        isSwappingWindow = false;
      }
    }
  }, 2500);

  const isDev = process.env.NODE_ENV === 'development';
  const queryParam = isWidget ? '?widget=1' : '';
  if (isDev) {
    nextWindow.loadURL(`http://localhost:3000${queryParam}`);
  } else {
    const candidatePaths = [
      path.join(__dirname, 'dist', 'index.html'),
      path.join(__dirname, '../dist', 'index.html'),
      path.join(app.getAppPath(), 'dist', 'index.html'),
      path.join(__dirname, 'index.html'),
    ];

    let found = false;
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        console.log('[ClipSync] Loading HTML from:', p);
        nextWindow.loadFile(p, isWidget ? { query: { widget: '1' } } : undefined);
        found = true;
        break;
      }
    }

    if (!found) {
      console.error('[ClipSync] CRITICAL: Could not find index.html in candidates:', candidatePaths);
      nextWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
        <!DOCTYPE html>
        <html>
        <head><title>ClipSync</title></head>
        <body style="background:#171717;color:#fde047;font-family:sans-serif;padding:30px;text-align:center;">
          <h2>ClipSync Windows Host</h2>
          <p style="color:#e2e8f0;">LAN Server is running on port ${currentLanPort}.</p>
          <p style="color:#94a3b8;font-size:12px;">Local IP: ${getLocalIpAddress()}</p>
        </body>
        </html>
      `));
    }
  }

  if (!ipcRegistered) {
    ipcRegistered = true;

    // Window control IPC handlers
    ipcMain.on('window:minimize', () => mainWindow && !mainWindow.isDestroyed() && mainWindow.minimize());
    ipcMain.on('window:maximize', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    });
    ipcMain.on('window:close', () => mainWindow && !mainWindow.isDestroyed() && mainWindow.hide());
    ipcMain.on('window:set-always-on-top', (e, flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(Boolean(flag));
      }
    });
    ipcMain.handle('window:toggle-always-on-top', (e, flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(Boolean(flag));
        return mainWindow.isAlwaysOnTop();
      }
      return Boolean(flag);
    });

    // Toggle Mini Sticky Note Desktop Widget Mode (Switches between Native WCO Window and Frameless Widget)
    const handleToggleWidget = (isWidgetFlag) => {
      if (!mainWindow || mainWindow.isDestroyed()) return { isWidgetMode: Boolean(isWidgetFlag), alwaysOnTop: Boolean(isWidgetFlag) };
      try {
        const bounds = mainWindow.getBounds();
        createWindow({
          isWidget: Boolean(isWidgetFlag),
          x: bounds.x,
          y: bounds.y,
        });
        return {
          isWidgetMode: Boolean(isWidgetFlag),
          alwaysOnTop: Boolean(isWidgetFlag),
        };
      } catch (err) {
        console.error('[ClipSync] Error toggling widget mode:', err);
        return { isWidgetMode: Boolean(isWidgetFlag), alwaysOnTop: Boolean(isWidgetFlag) };
      }
    };

    ipcMain.on('window:toggle-widget-mode', (e, isWidgetFlag) => {
      handleToggleWidget(isWidgetFlag);
    });
    ipcMain.handle('window:toggle-widget-mode', (e, isWidgetFlag) => {
      return handleToggleWidget(isWidgetFlag);
    });

    // Windows 11 Snap Layouts integration
    ipcMain.on('window:snap', (e, layout) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try {
        const currentDisplay = screen.getDisplayMatching(mainWindow.getBounds());
        const { x, y, width, height } = currentDisplay.workArea;

        if (mainWindow.isMaximized()) {
          mainWindow.unmaximize();
        }

        if (layout === 'left-half') {
          mainWindow.setBounds({ x, y, width: Math.floor(width / 2), height });
        } else if (layout === 'right-half') {
          mainWindow.setBounds({ x: x + Math.floor(width / 2), y, width: Math.floor(width / 2), height });
        } else if (layout === 'top-right') {
          mainWindow.setBounds({ x: x + Math.floor(width / 2), y, width: Math.floor(width / 2), height: Math.floor(height / 2) });
        } else if (layout === 'bottom-right') {
          mainWindow.setBounds({ x: x + Math.floor(width / 2), y: y + Math.floor(height / 2), width: Math.floor(width / 2), height: Math.floor(height / 2) });
        } else if (layout === 'widget-corner') {
          mainWindow.setBounds({ x: x + width - 300, y: y + height - 390, width: 280, height: 360 });
        } else if (layout === 'center-note') {
          mainWindow.setBounds({ x: x + Math.floor((width - 480) / 2), y: y + Math.floor((height - 620) / 2), width: 480, height: 620 });
        }
      } catch (err) {
        console.error('[ClipSync] Error snapping window:', err);
      }
    });

    // LAN network info
    ipcMain.handle('lan:get-info', () => {
      const all = getAllLocalIpAddresses();
      const defaultSession = getOrCreateSession('DEFAULT');
      return {
        ip: getLocalIpAddress(),
        allIps: all.map(c => ({ name: c.name, ip: c.ip })),
        port: currentLanPort,
        pin: defaultSession.pin,
        clients: getSessionClients('DEFAULT').length,
      };
    });

    ipcMain.handle('lan:set-pin', (e, newPin) => {
      const session = getOrCreateSession('DEFAULT');
      if (typeof newPin === 'string' && /^\d{4}$/.test(newPin.trim())) {
        session.pin = newPin.trim();
        broadcastToSession('DEFAULT', { type: 'pin:updated', pin: session.pin });
        return session.pin;
      }
      return session.pin;
    });

    ipcMain.handle('lan:regenerate-pin', () => {
      const session = getOrCreateSession('DEFAULT');
      session.pin = generatePin();
      broadcastToSession('DEFAULT', { type: 'pin:updated', pin: session.pin });
      return session.pin;
    });

    ipcMain.handle('lan:kick-device', (e, targetDeviceId) => {
      return kickDeviceById(String(targetDeviceId || ''));
    });

    ipcMain.handle('app:get-version', () => {
      return app.getVersion();
    });

    ipcMain.handle('app:open-external', async (e, rawUrl) => {
      try {
        const parsed = new URL(String(rawUrl || ''));
        const allowedHosts = new Set([
          'github.com',
          'objects.githubusercontent.com',
          'release-assets.githubusercontent.com',
          'github-releases.githubusercontent.com',
        ]);
        if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname.toLowerCase())) {
          return { ok: false, reason: 'Blocked untrusted URL' };
        }
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch {
        return { ok: false, reason: 'Invalid URL' };
      }
    });

    // Direct P2P file save location, chunked writer, and safe saved-file viewer
    ipcMain.handle('files:get-save-location', () => {
      const info = getEffectiveDownloadDir();
      return { path: info.dir, label: info.label, isCustom: info.isCustom };
    });

    ipcMain.handle('files:pick-save-folder', async () => {
      const current = getEffectiveDownloadDir();
      const result = await dialog.showOpenDialog(mainWindow || undefined, {
        title: 'Choose Download Folder',
        defaultPath: current.dir,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { canceled: true, path: current.dir, label: current.label, isCustom: current.isCustom };
      }
      const chosen = path.resolve(result.filePaths[0]);
      const defaultDir = path.resolve(app.getPath('downloads'));
      const settings = readDesktopSettings();
      if (chosen.toLowerCase() === defaultDir.toLowerCase()) {
        delete settings.downloadDir;
        writeDesktopSettings(settings);
        return { canceled: false, path: defaultDir, label: 'Downloads', isCustom: false };
      }
      settings.downloadDir = chosen;
      writeDesktopSettings(settings);
      return {
        canceled: false,
        path: chosen,
        label: formatFolderLabel(chosen, true),
        isCustom: true,
      };
    });

    ipcMain.handle('files:reset-save-location', () => {
      const settings = readDesktopSettings();
      delete settings.downloadDir;
      writeDesktopSettings(settings);
      const info = getEffectiveDownloadDir();
      return { path: info.dir, label: info.label, isCustom: info.isCustom };
    });

    ipcMain.handle('files:begin-save', (e, rawFileName) => {
      if (pendingFileSaves.size >= MAX_ACTIVE_FILE_SAVES) {
        return { ok: false, reason: 'Too many simultaneous downloads' };
      }
      try {
        const { dir, label } = getEffectiveDownloadDir();
        fs.mkdirSync(dir, { recursive: true });
        const safeName = sanitizeDesktopFilename(rawFileName);
        const { targetPath, fileName } = resolveUniqueTargetPath(dir, safeName);
        const stream = fs.createWriteStream(targetPath, { flags: 'wx' });
        const token = crypto.randomUUID();
        pendingFileSaves.set(token, { stream, targetPath, fileName, folderLabel: label });
        return { ok: true, token, fileName, folderLabel: label };
      } catch {
        return { ok: false, reason: 'Could not create destination file' };
      }
    });

    ipcMain.handle('files:write-chunk', (e, token, base64Chunk) => {
      if (
        typeof token !== 'string' ||
        typeof base64Chunk !== 'string' ||
        base64Chunk.length > MAX_FILE_CHUNK_B64_LEN
      ) {
        return false;
      }
      const entry = pendingFileSaves.get(token);
      if (!entry) return false;
      return new Promise((resolve) => {
        try {
          const buf = Buffer.from(base64Chunk, 'base64');
          const ok = entry.stream.write(buf);
          if (ok) {
            resolve(true);
          } else {
            entry.stream.once('drain', () => resolve(true));
            entry.stream.once('error', () => {
              abortDesktopFileSave(token);
              resolve(false);
            });
          }
        } catch {
          abortDesktopFileSave(token);
          resolve(false);
        }
      });
    });

    ipcMain.handle('files:finish-save', (e, token) => {
      if (typeof token !== 'string') return { ok: false };
      const entry = pendingFileSaves.get(token);
      if (!entry) return { ok: false };
      pendingFileSaves.delete(token);
      return new Promise((resolve) => {
        entry.stream.on('error', () => {
          try {
            if (fs.existsSync(entry.targetPath)) fs.unlinkSync(entry.targetPath);
          } catch {}
          resolve({ ok: false });
        });
        entry.stream.end(() => {
          const savedId = crypto.randomUUID();
          savedFileRegistry.set(savedId, {
            path: entry.targetPath,
            fileName: entry.fileName,
            folderLabel: entry.folderLabel,
            savedAt: Date.now(),
          });
          persistSavedFileRegistry();
          resolve({
            ok: true,
            savedId,
            fileName: entry.fileName,
            folderLabel: entry.folderLabel,
          });
        });
      });
    });

    ipcMain.handle('files:abort-save', (e, token) => {
      if (typeof token === 'string') {
        abortDesktopFileSave(token);
      }
    });

    ipcMain.handle('files:check-saved', (e, savedId) => {
      if (typeof savedId !== 'string') return { exists: false };
      const record = savedFileRegistry.get(savedId);
      if (!record) return { exists: false };
      try {
        return { exists: fs.existsSync(record.path) };
      } catch {
        return { exists: false };
      }
    });

    ipcMain.handle('files:open-saved', async (e, savedId) => {
      if (typeof savedId !== 'string') return { ok: false, reason: 'File reference missing' };
      const record = savedFileRegistry.get(savedId);
      if (!record) return { ok: false, missing: true, reason: 'File record unavailable' };
      if (!fs.existsSync(record.path)) {
        savedFileRegistry.delete(savedId);
        persistSavedFileRegistry();
        return { ok: false, missing: true, reason: 'File was moved or deleted' };
      }
      const ext = path.extname(record.path).toLowerCase();
      if (EXECUTABLE_EXTENSIONS.has(ext)) {
        shell.showItemInFolder(record.path);
        return { ok: true, revealedOnly: true };
      }
      const errMsg = await shell.openPath(record.path);
      if (errMsg) {
        return { ok: false, reason: errMsg };
      }
      return { ok: true };
    });

    ipcMain.handle('files:reveal-saved', (e, savedId) => {
      if (typeof savedId !== 'string') return { ok: false, reason: 'File reference missing' };
      const record = savedFileRegistry.get(savedId);
      if (!record || !fs.existsSync(record.path)) {
        return { ok: false, missing: true, reason: 'File was moved or deleted' };
      }
      shell.showItemInFolder(record.path);
      return { ok: true };
    });

    // Broadcast to all connected Android devices
    ipcMain.on('lan:broadcast', (e, payload) => {
      const currentSessionId = (payload.sessionId || 'DEFAULT').trim().toUpperCase();
      broadcastToSession(currentSessionId, payload);
      if (currentSessionId !== 'DEFAULT') {
        broadcastToSession('DEFAULT', payload);
      }
    });
  }
}

function createTray() {
  try {
    const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico'))
      ? path.join(__dirname, 'icon.ico')
      : path.join(__dirname, 'icon.png');

    tray = new Tray(iconPath);
    const contextMenu = Menu.buildFromTemplate([
      { 
        label: 'Show Sticky Note', 
        click: () => { 
          if (mainWindow) { 
            mainWindow.show(); 
            mainWindow.focus(); 
          } 
        } 
      },
      { label: `LAN Host: ${getLocalIpAddress()}:${currentLanPort}`, enabled: false },
      { type: 'separator' },
      { label: 'Quit NoteJotter', click: () => app.quit() },
    ]);
    tray.setToolTip('NoteJotter - Live Note Sync');
    tray.setContextMenu(contextMenu);
    tray.on('click', () => {
      if (mainWindow) {
        mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
      }
    });
  } catch (err) {
    console.warn('[ClipSync] Tray icon initialization skipped:', err.message);
  }
}

// Single instance lock (prevent multiple background instances)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    loadSavedFileRegistry();
    startEmbeddedLanServer();
    createWindow();
    createTray();

    // Global hotkey: Ctrl+Alt+S to toggle Sticky Note
    try {
      globalShortcut.register('CommandOrControl+Alt+S', () => {
        if (mainWindow) {
          if (mainWindow.isVisible()) {
            mainWindow.hide();
          } else {
            mainWindow.show();
            mainWindow.focus();
          }
        }
      });
    } catch {
      // Hotkey registration optional
    }
  });
}

app.on('window-all-closed', () => {
  if (isSwappingWindow) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  for (const token of Array.from(pendingFileSaves.keys())) {
    abortDesktopFileSave(token);
  }
  try {
    globalShortcut.unregisterAll();
  } catch {}
  if (embeddedServer) {
    embeddedServer.close();
  }
});
