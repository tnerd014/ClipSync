// Electron Main Process for Windows Sticky Notes (Serverless LAN Sync)
// Zero cloud servers, zero cloud databases
const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, screen, shell, dialog, nativeImage, clipboard } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

let mainWindow = null;
let tray = null;
let embeddedServer = null;
let discoverySocket = null;
let tunnelProcess = null;
let tunnelDownloadReq = null;
let tunnelRunId = 0;
let tunnelState = {
  active: false,
  starting: false,
  url: '',
  provider: '',
  statusText: '',
  downloadPercent: 0,
  error: '',
};
let liveTypeEnabled = false;
let liveTypeHelper = null;
let liveTypeQueue = Promise.resolve();
let activeUpdateReq = null;
let activeUpdatePartPath = '';
let downloadedUpdatePath = '';
let downloadedUpdateVersion = '';
let updateProgressState = {
  state: 'idle',
  version: '',
  percent: 0,
  receivedBytes: 0,
  totalBytes: 0,
  speedBytesPerSec: 0,
  etaSeconds: null,
  error: '',
};
let wss = null;
let currentLanPort = 8432;
const LAN_DISCOVERY_PORT = 8433;
const LAN_DISCOVERY_PROBE = 'NOTEJOTTER_DISCOVER_V1';

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 2 * 60 * 1000; // 2 minutes
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_RATE_LIMIT_ENTRIES = 1000;
const MAX_WS_CONNECTIONS = 64;
const UNAUTH_WS_TIMEOUT_MS = 15 * 1000;
const MAX_TOMBSTONES = 500;
const MAX_NOTE_CONTENT_LEN = 512 * 1024;
const hostAuthToken = crypto.randomBytes(32).toString('hex');

// In-memory sessions store
const sessions = new Map();
const clients = new Map(); // ws -> clientMeta
const pinRateLimits = new Map(); // ip -> { failedCount, lockedUntil, lastAttempt }

// Direct P2P file saving & registered file viewer state
const MAX_ACTIVE_FILE_SAVES = 4;
const MAX_FILE_CHUNK_B64_LEN = 1024 * 1024;
const MAX_SAVED_FILE_RECORDS = 200;
const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.msi', '.msix', '.appx', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.scr', '.pif', '.cpl', '.hta', '.reg', '.lnk',
  '.url', '.jar', '.iso', '.img', '.msc', '.chm', '.docm', '.xlsm', '.pptm',
  '.sh', '.app', '.apk', '.dmg', '.pkg',
]);
const pendingFileSaves = new Map(); // token -> { stream, targetPath, fileName, folderLabel }
const savedFileRegistry = new Map(); // savedId -> { path, fileName, folderLabel, savedAt }
const sharedFileRegistry = new Map(); // sharedId -> { path, name, size, mime, createdAt }

function getSettingsFilePath() {
  return path.join(app.getPath('userData'), 'notejotter-settings.json');
}

function getSavedRegistryFilePath() {
  return path.join(app.getPath('userData'), 'notejotter-saved-files.json');
}

function getSharedRegistryFilePath() {
  return path.join(app.getPath('userData'), 'notejotter-shared-files.json');
}

function guessMimeFromExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.zip': 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

function loadSharedFileRegistry() {
  try {
    const raw = fs.readFileSync(getSharedRegistryFilePath(), 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (item && typeof item.id === 'string' && typeof item.path === 'string') {
        sharedFileRegistry.set(item.id, {
          path: item.path,
          name: String(item.name || path.basename(item.path)),
          size: Number(item.size || 0),
          mime: String(item.mime || guessMimeFromExt(item.path)),
          createdAt: Number(item.createdAt || Date.now()),
        });
      }
    }
  } catch {}
}

function persistSharedFileRegistry() {
  try {
    const entries = Array.from(sharedFileRegistry.entries())
      .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
      .slice(0, MAX_SAVED_FILE_RECORDS);
    sharedFileRegistry.clear();
    const arr = [];
    for (const [id, meta] of entries) {
      sharedFileRegistry.set(id, meta);
      arr.push({ id, ...meta });
    }
    fs.writeFileSync(getSharedRegistryFilePath(), JSON.stringify(arr, null, 2), 'utf8');
  } catch {}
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

function pruneRateLimitMap(now) {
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

function addBoundedTombstone(set, value) {
  if (typeof value !== 'string' || !value) return;
  if (set.size >= MAX_TOMBSTONES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function sanitizeClipItem(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.content !== 'string') return null;
  const content = raw.content.slice(0, MAX_NOTE_CONTENT_LEN);
  if (!content.trim()) return null;
  const deviceType = raw.deviceType === 'mobile' || raw.deviceType === 'tablet' ? raw.deviceType : 'desktop';
  const category = ['note', 'code', 'url', 'number'].includes(raw.category) ? raw.category : 'note';
  return {
    id: typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 64)
      : `clip-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    content,
    timestamp: Number.isFinite(Number(raw.timestamp)) ? Number(raw.timestamp) : Date.now(),
    device: typeof raw.device === 'string' ? raw.device.slice(0, 64) : 'Device',
    deviceType,
    category,
    fileIds: Array.isArray(raw.fileIds)
      ? raw.fileIds.filter(x => typeof x === 'string' && x.trim()).slice(0, 50)
      : undefined,
    noteId: typeof raw.noteId === 'string' && raw.noteId.trim() ? raw.noteId.trim().slice(0, 64) : undefined,
  };
}

function sanitizeHistoryArray(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const clean = sanitizeClipItem(item);
    if (clean) out.push(clean);
    if (out.length >= 50) break;
  }
  return out;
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
  pruneRateLimitMap(now);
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
    const session = getOrCreateSession('DEFAULT');
    // Rotate PIN on kick so the removed device cannot immediately reconnect with the old PIN
    session.pin = generatePin();
    broadcastToSession('DEFAULT', { type: 'pin:updated', pin: session.pin });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('lan:pin-updated', session.pin);
    }
    if (pruneFilesForDevice('DEFAULT', targetDeviceId)) {
      broadcastToSession('DEFAULT', {
        type: 'file:sync',
        files: session.files,
      });
    }
    const remoteClients = getSessionClients('DEFAULT');
    broadcastToSession('DEFAULT', {
      type: 'presence',
      clients: getAllSessionClients('DEFAULT'),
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

function getAllSessionClients(sessionId) {
  const result = [];
  const seen = new Set();
  let hasHost = false;
  for (const [, meta] of clients.entries()) {
    if (seen.has(meta.deviceId)) continue;
    seen.add(meta.deviceId);
    if (meta.isHost) hasHost = true;
    result.push({
      deviceId: meta.deviceId,
      deviceName: meta.deviceName,
      deviceType: meta.deviceType,
      isTyping: meta.isTyping,
    });
  }
  if (!hasHost) {
    result.push({
      deviceId: 'electron-host',
      deviceName: (os.hostname() || 'Windows PC').slice(0, 48),
      deviceType: 'desktop',
    });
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
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // API: Health / LAN Info (never exposes session PIN to unauthenticated callers)
    if (pathname === '/api/lan-info' || pathname === '/api/health') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'online',
        e2ee: true,
        tls: false,
        port: currentLanPort,
        device: 'Windows Desktop (NoteJotter)',
        clients: getSessionClients('DEFAULT').length,
      }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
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
    if (wss.clients.size > MAX_WS_CONNECTIONS) {
      ws.close(1013, 'Server busy');
      return;
    }
    let currentSessionId = 'DEFAULT';
    const remoteIp = req?.socket?.remoteAddress || 'unknown';
    const isRawLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
    const cfConnectingIp = String(req?.headers?.['cf-connecting-ip'] || '').trim();
    const xffRaw = String(req?.headers?.['x-forwarded-for'] || '').trim();
    const forwardedIp = cfConnectingIp || (xffRaw ? xffRaw.split(',')[0].trim() : '');
    const isLoopback = !forwardedIp && isRawLoopback;
    const rateLimitIp = (isRawLoopback && forwardedIp) ? forwardedIp : remoteIp;
    const originHeader = String(req?.headers?.origin || '').trim();
    const isTrustedDesktopOrigin =
      !originHeader ||
      originHeader === 'null' ||
      originHeader.startsWith('file://') ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(originHeader);

    const authTimer = setTimeout(() => {
      if (!clients.has(ws) && ws.readyState === WebSocket.OPEN) {
        try { ws.close(4001, 'Authentication timeout'); } catch {}
      }
    }, UNAUTH_WS_TIMEOUT_MS);
    ws.once('close', () => clearTimeout(authTimer));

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
          // Require loopback + trusted desktop origin + per-launch IPC host token to prevent local website hijack
          const providedHostToken = typeof msg.hostToken === 'string' ? msg.hostToken : '';
          const isDesktopLocal = Boolean(
            isLoopback &&
            isTrustedDesktopOrigin &&
            (msg.deviceType === 'desktop' || msg.isDesktop) &&
            timingSafePinEqual(providedHostToken, hostAuthToken)
          );

          // PIN Security Verification + Brute-Force Lockout for remote devices:
          if (!isDesktopLocal && session.pin) {
            const limit = checkRateLimit(rateLimitIp);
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
              const fail = recordFailedPin(rateLimitIp);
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
            clearFailedPin(rateLimitIp);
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
          const allRoomClients = getAllSessionClients(currentSessionId);
          ws.send(JSON.stringify({
            type: 'sync',
            sessionId: currentSessionId,
            pin: session.pin,
            note: session.note,
            history: session.history,
            files: session.files || [],
            clients: allRoomClients,
          }));

          // Notify everyone in session
          const remoteClients = getSessionClients(currentSessionId);
          broadcastToSession(currentSessionId, {
            type: 'presence',
            clients: allRoomClients,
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
          if (typeof msg.content !== 'string') return;
          const session = getOrCreateSession(currentSessionId);
          const safeContent = msg.content.slice(0, MAX_NOTE_CONTENT_LEN);

          const nextRev = Math.max(session.note.rev || 0, Number(msg.rev) || 0) + 1;
          session.note.rev = nextRev;
          if (typeof msg.noteId === 'string' && msg.noteId.trim()) {
            session.note.id = msg.noteId.trim().slice(0, 64);
          }
          if (Array.isArray(msg.fileIds)) {
            session.note.fileIds = msg.fileIds.filter(x => typeof x === 'string' && x.trim()).slice(0, 50);
          }
          session.note.content = safeContent;
          session.note.updatedAt = Date.now();
          session.note.updatedBy = typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Connected Device';
          session.note.isDefault = false;

          broadcastToSession(currentSessionId, {
            type: 'text:update',
            noteId: session.note.id,
            fileIds: session.note.fileIds,
            content: safeContent,
            rev: nextRev,
            updatedAt: session.note.updatedAt,
            updatedBy: session.note.updatedBy,
            senderDeviceId: senderMeta.deviceId,
          }, ws);

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lan:message', {
              type: 'text:update',
              noteId: session.note.id,
              fileIds: session.note.fileIds,
              content: safeContent,
              rev: nextRev,
              senderDeviceId: senderMeta.deviceId,
              deviceName: session.note.updatedBy,
            });
          }
        } else if (msg.type === 'style:update') {
          const session = getOrCreateSession(currentSessionId);
          if (typeof msg.color === 'string' && msg.color.length <= 32) session.note.color = msg.color;
          if (msg.fontSize === 'sm' || msg.fontSize === 'base' || msg.fontSize === 'lg') {
            session.note.fontSize = msg.fontSize;
          }

          broadcastToSession(currentSessionId, {
            type: 'style:update',
            color: session.note.color,
            fontSize: session.note.fontSize,
          }, ws);
        } else if (msg.type === 'history:add') {
          const session = getOrCreateSession(currentSessionId);
          const cleanClip = sanitizeClipItem(msg.clip);
          if (cleanClip) {
            const clean = cleanClip.content.trim();
            session.deletedContents.delete(clean);
            session.deletedIds.delete(cleanClip.id);
            session.history = [cleanClip, ...session.history.filter(c => c.id !== cleanClip.id && c.content.trim() !== clean)].slice(0, 50);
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
          const clipId = typeof msg.clipId === 'string' ? msg.clipId.trim().slice(0, 64) : '';
          const clipContent = typeof msg.clipContent === 'string' ? msg.clipContent.trim().slice(0, MAX_NOTE_CONTENT_LEN) : '';
          if (clipId) addBoundedTombstone(session.deletedIds, clipId);
          if (clipContent) addBoundedTombstone(session.deletedContents, clipContent);
          for (const c of session.history) {
            if (clipId && c.id === clipId && typeof c.content === 'string') {
              addBoundedTombstone(session.deletedContents, c.content.trim());
            }
          }
          session.history = session.history.filter(c => c.id !== clipId && (!clipContent || c.content.trim() !== clipContent));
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
            createdAt: Number.isFinite(Number(rawFile.createdAt)) ? Number(rawFile.createdAt) : Date.now(),
            encrypted: Boolean(rawFile.encrypted),
            noteId: typeof rawFile.noteId === 'string' ? rawFile.noteId.trim().slice(0, 64) : undefined,
          };
          session.files = [offer, ...(session.files || []).filter(f => f.id !== cleanId)].slice(0, 50);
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
          const allowedKinds = new Set([
            'offer', 'answer', 'ice', 'cancel', 'unavailable',
            'ws-fallback', 'ws-meta', 'ws-chunk', 'ws-ack', 'ws-done',
          ]);
          if (typeof signal.kind !== 'string' || !allowedKinds.has(signal.kind)) return;
          const maxSignalLen = signal.kind === 'ws-chunk' ? 196608 : 65536;
          if (JSON.stringify(signal).length > maxSignalLen) return;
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
        clients: getAllSessionClients(currentSessionId),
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
let currentIsWidgetMode = false;
let lastOverlayOpts = { color: '#00000000', symbolColor: '#faf3e0', height: 38 };

function createWindow(options = {}) {
  const isWidget = Boolean(options.isWidget);
  currentIsWidgetMode = isWidget;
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
          titleBarOverlay: lastOverlayOpts,
        }),
    transparent: false,
    show: false,
    backgroundColor: '#171717',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  };

  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  const nextWindow = new BrowserWindow(windowConfig);
  const previousWindow = mainWindow;
  mainWindow = nextWindow;

  // Lock down DevTools / Console completely in installed production builds
  if (app.isPackaged) {
    nextWindow.webContents.on('before-input-event', (event, input) => {
      const key = String(input.key || '').toLowerCase();
      const ctrlOrMeta = Boolean(input.control || input.meta);
      if (
        key === 'f12' ||
        (ctrlOrMeta && input.shift && (key === 'i' || key === 'j' || key === 'c')) ||
        (ctrlOrMeta && key === 'u')
      ) {
        event.preventDefault();
      }
    });
    nextWindow.webContents.on('devtools-opened', () => {
      try { nextWindow.webContents.closeDevTools(); } catch {}
    });
  }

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

    ipcMain.handle('window:toggle-widget-mode', (e, isWidgetFlag) => {
      return handleToggleWidget(isWidgetFlag);
    });

    ipcMain.on('window:set-theme-overlay', (e, opts) => {
      if (opts && typeof opts.symbolColor === 'string') {
        lastOverlayOpts = {
          color: typeof opts.color === 'string' && opts.color ? opts.color : '#00000000',
          symbolColor: opts.symbolColor,
          height: 38,
        };
      }
      if (!mainWindow || mainWindow.isDestroyed() || currentIsWidgetMode) return;
      try {
        if (typeof mainWindow.setTitleBarOverlay === 'function') {
          mainWindow.setTitleBarOverlay(lastOverlayOpts);
        }
      } catch {}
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
        hostToken: hostAuthToken,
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

    const TRUSTED_UPDATE_HOSTS = new Set([
      'github.com',
      'objects.githubusercontent.com',
      'release-assets.githubusercontent.com',
      'github-releases.githubusercontent.com',
    ]);

    function isTrustedUpdateUrl(rawUrl) {
      try {
        const parsed = new URL(String(rawUrl || ''));
        return parsed.protocol === 'https:' && TRUSTED_UPDATE_HOSTS.has(parsed.hostname.toLowerCase());
      } catch {
        return false;
      }
    }

    function emitUpdateProgress(patch) {
      updateProgressState = { ...updateProgressState, ...patch };
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:progress', updateProgressState);
      }
    }

    function cancelActiveUpdateDownload() {
      if (activeUpdateReq) {
        try { activeUpdateReq.destroy(); } catch {}
        activeUpdateReq = null;
      }
      if (activeUpdatePartPath) {
        try {
          if (fs.existsSync(activeUpdatePartPath)) fs.unlinkSync(activeUpdatePartPath);
        } catch {}
        activeUpdatePartPath = '';
      }
    }

    ipcMain.handle('app:open-external', async (e, rawUrl) => {
      try {
        const parsed = new URL(String(rawUrl || ''));
        if (!isTrustedUpdateUrl(parsed.toString())) {
          return { ok: false, reason: 'Blocked untrusted URL' };
        }
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch {
        return { ok: false, reason: 'Invalid URL' };
      }
    });

    ipcMain.handle('update:get-status', () => {
      if (downloadedUpdatePath && !fs.existsSync(downloadedUpdatePath)) {
        downloadedUpdatePath = '';
        downloadedUpdateVersion = '';
        updateProgressState = { state: 'idle', version: '', percent: 0, receivedBytes: 0, totalBytes: 0, error: '' };
      }
      return updateProgressState;
    });

    ipcMain.handle('update:cancel', () => {
      cancelActiveUpdateDownload();
      emitUpdateProgress({ state: 'idle', percent: 0, receivedBytes: 0, totalBytes: 0, error: '' });
      return { ok: true };
    });

    ipcMain.handle('update:download', async (e, { url: rawUrl, version, assetName } = {}) => {
      const targetUrl = String(rawUrl || '').trim();
      const safeVer = String(version || 'latest').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 32) || 'latest';
      if (!isTrustedUpdateUrl(targetUrl)) {
        const err = 'Blocked untrusted update URL';
        emitUpdateProgress({ state: 'error', version: safeVer, error: err });
        return { ok: false, error: err };
      }

      // If this exact version is already downloaded and intact, reuse it immediately
      if (
        downloadedUpdateVersion === safeVer &&
        downloadedUpdatePath &&
        fs.existsSync(downloadedUpdatePath)
      ) {
        const size = fs.statSync(downloadedUpdatePath).size;
        emitUpdateProgress({
          state: 'downloaded',
          version: safeVer,
          percent: 100,
          receivedBytes: size,
          totalBytes: size,
          error: '',
        });
        return { ok: true, alreadyDownloaded: true };
      }

      cancelActiveUpdateDownload();
      downloadedUpdatePath = '';
      downloadedUpdateVersion = '';

      const updatesDir = path.join(app.getPath('temp'), 'NoteJotter-Updates');
      try {
        fs.mkdirSync(updatesDir, { recursive: true });
      } catch (mkdirErr) {
        const err = 'Could not create temp update folder';
        emitUpdateProgress({ state: 'error', version: safeVer, error: err });
        return { ok: false, error: err };
      }

      const rawName = String(assetName || `NoteJotter-Setup-${safeVer}.exe`).replace(/[^0-9A-Za-z._-]/g, '_');
      const finalName = rawName.toLowerCase().endsWith('.exe') ? rawName : `NoteJotter-Setup-${safeVer}.exe`;
      const finalPath = path.join(updatesDir, finalName);
      const partPath = `${finalPath}.part`;
      activeUpdatePartPath = partPath;

      emitUpdateProgress({
        state: 'downloading',
        version: safeVer,
        percent: 0,
        receivedBytes: 0,
        totalBytes: 0,
        error: '',
      });

      return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };

        const fetchWithRedirects = (currentUrl, hopsLeft) => {
          if (!isTrustedUpdateUrl(currentUrl)) {
            cancelActiveUpdateDownload();
            const err = 'Blocked untrusted redirect';
            emitUpdateProgress({ state: 'error', version: safeVer, error: err });
            return finish({ ok: false, error: err });
          }

          const req = https.get(
            currentUrl,
            {
              headers: {
                'User-Agent': `NoteJotter/${app.getVersion()}`,
                Accept: 'application/octet-stream',
              },
            },
            (res) => {
              const status = res.statusCode || 0;
              if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (hopsLeft <= 0) {
                  cancelActiveUpdateDownload();
                  const err = 'Too many redirects';
                  emitUpdateProgress({ state: 'error', version: safeVer, error: err });
                  return finish({ ok: false, error: err });
                }
                let nextUrl = '';
                try {
                  nextUrl = new URL(res.headers.location, currentUrl).toString();
                } catch {
                  nextUrl = '';
                }
                return fetchWithRedirects(nextUrl, hopsLeft - 1);
              }

              if (status !== 200) {
                res.resume();
                cancelActiveUpdateDownload();
                const err = `Download failed (HTTP ${status})`;
                emitUpdateProgress({ state: 'error', version: safeVer, error: err });
                return finish({ ok: false, error: err });
              }

              const totalBytes = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
              let receivedBytes = 0;
              let lastEmitAt = Date.now();
              let lastEmitBytes = 0;
              let smoothedSpeed = 0;
              const writeStream = fs.createWriteStream(partPath);

              writeStream.on('error', (err) => {
                try { res.destroy(); } catch {}
                cancelActiveUpdateDownload();
                const msg = err?.message || 'Failed to write installer';
                emitUpdateProgress({ state: 'error', version: safeVer, speedBytesPerSec: 0, etaSeconds: null, error: msg });
                finish({ ok: false, error: msg });
              });

              res.on('data', (chunk) => {
                receivedBytes += chunk.length;
                const now = Date.now();
                const dtMs = now - lastEmitAt;
                if (dtMs >= 160 || (totalBytes > 0 && receivedBytes >= totalBytes)) {
                  const instantSpeed = dtMs > 0 ? ((receivedBytes - lastEmitBytes) * 1000) / dtMs : 0;
                  smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instantSpeed * 0.35 : instantSpeed;
                  const remaining = totalBytes > 0 ? Math.max(0, totalBytes - receivedBytes) : 0;
                  const etaSeconds = smoothedSpeed > 1024 && remaining > 0 ? Math.ceil(remaining / smoothedSpeed) : null;
                  lastEmitAt = now;
                  lastEmitBytes = receivedBytes;
                  const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
                  emitUpdateProgress({
                    state: 'downloading',
                    version: safeVer,
                    percent,
                    receivedBytes,
                    totalBytes,
                    speedBytesPerSec: Math.round(smoothedSpeed),
                    etaSeconds,
                    error: '',
                  });
                }
              });

              res.on('error', (err) => {
                try { writeStream.destroy(); } catch {}
                cancelActiveUpdateDownload();
                const msg = err?.message || 'Network interrupted';
                emitUpdateProgress({ state: 'error', version: safeVer, error: msg });
                finish({ ok: false, error: msg });
              });

              writeStream.on('finish', () => {
                activeUpdateReq = null;
                activeUpdatePartPath = '';
                try {
                  // Verify PE header ('MZ') so we never launch an HTML error page
                  const fd = fs.openSync(partPath, 'r');
                  const magic = Buffer.alloc(2);
                  fs.readSync(fd, magic, 0, 2, 0);
                  fs.closeSync(fd);
                  if (magic[0] !== 0x4d || magic[1] !== 0x5a) {
                    fs.unlinkSync(partPath);
                    const err = 'Downloaded file is not a valid Windows installer';
                    emitUpdateProgress({ state: 'error', version: safeVer, error: err });
                    return finish({ ok: false, error: err });
                  }
                  if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
                  fs.renameSync(partPath, finalPath);
                  downloadedUpdatePath = finalPath;
                  downloadedUpdateVersion = safeVer;
                  const finalSize = fs.statSync(finalPath).size;
                  emitUpdateProgress({
                    state: 'downloaded',
                    version: safeVer,
                    percent: 100,
                    receivedBytes: finalSize,
                    totalBytes: finalSize,
                    error: '',
                  });
                  finish({ ok: true });
                } catch (err) {
                  try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
                  const msg = err?.message || 'Failed to finalize installer';
                  emitUpdateProgress({ state: 'error', version: safeVer, error: msg });
                  finish({ ok: false, error: msg });
                }
              });

              res.pipe(writeStream);
            }
          );

          activeUpdateReq = req;
          req.on('error', (err) => {
            if (settled) return;
            cancelActiveUpdateDownload();
            const msg = err?.message || 'Could not reach GitHub';
            emitUpdateProgress({ state: 'error', version: safeVer, error: msg });
            finish({ ok: false, error: msg });
          });
        };

        fetchWithRedirects(targetUrl, 6);
      });
    });

    ipcMain.handle('update:install-and-restart', async () => {
      if (!downloadedUpdatePath || !downloadedUpdatePath.toLowerCase().endsWith('.exe') || !fs.existsSync(downloadedUpdatePath)) {
        return { ok: false, error: 'Installer not found — please download again' };
      }
      try {
        // shell.openPath uses ShellExecuteExW so UAC elevation works cleanly and detaches from NoteJotter
        let errStr = await shell.openPath(downloadedUpdatePath);
        if (errStr) {
          // Fallback to cmd start
          try {
            const child = spawn('cmd.exe', ['/c', 'start', '', downloadedUpdatePath], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            });
            child.unref();
            errStr = '';
          } catch {}
        }
        if (errStr) {
          return { ok: false, error: errStr };
        }
        // Destroy windows and exit immediately so WebSockets/tray never lock NoteJotter.exe during NSIS upgrade
        setTimeout(() => {
          try {
            if (liveTypeHelper) { try { liveTypeHelper.kill(); } catch {} }
            if (tunnelProcess) { try { tunnelProcess.kill(); } catch {} }
            for (const win of BrowserWindow.getAllWindows()) {
              try { win.destroy(); } catch {}
            }
          } catch {}
          app.exit(0);
        }, 450);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Could not start installer' };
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
            const onDrain = () => {
              entry.stream.removeListener('error', onError);
              resolve(true);
            };
            const onError = () => {
              entry.stream.removeListener('drain', onDrain);
              abortDesktopFileSave(token);
              resolve(false);
            };
            entry.stream.once('drain', onDrain);
            entry.stream.once('error', onError);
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
          // Apply Windows Mark-of-the-Web (ZoneId=3) to files received from remote peers
          if (process.platform === 'win32') {
            try {
              fs.writeFileSync(`${entry.targetPath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n', 'utf8');
            } catch {}
          }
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

    // Persistent outgoing shared-file picker & on-demand disk chunk reader (zero duplicate storage)
    ipcMain.handle('files:pick-share-files', async () => {
      const result = await dialog.showOpenDialog(mainWindow || undefined, {
        title: 'Attach Files',
        properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return [];
      }
      const picked = [];
      for (const fp of result.filePaths.slice(0, 12)) {
        try {
          const stat = fs.statSync(fp);
          if (!stat.isFile()) continue;
          const sharedId = crypto.randomUUID();
          const meta = {
            path: fp,
            name: path.basename(fp),
            size: stat.size,
            mime: guessMimeFromExt(fp),
            createdAt: Date.now(),
          };
          sharedFileRegistry.set(sharedId, meta);
          picked.push({
            sharedId,
            name: meta.name,
            size: meta.size,
            mime: meta.mime,
            createdAt: meta.createdAt,
          });
        } catch {}
      }
      if (picked.length > 0) {
        persistSharedFileRegistry();
      }
      return picked;
    });

    ipcMain.handle('files:list-shared', () => {
      const list = [];
      for (const [sharedId, meta] of sharedFileRegistry.entries()) {
        let exists = false;
        let size = meta.size;
        try {
          const stat = fs.statSync(meta.path);
          if (stat.isFile()) {
            exists = true;
            size = stat.size;
          }
        } catch {}
        list.push({
          sharedId,
          name: meta.name,
          size,
          mime: meta.mime,
          createdAt: meta.createdAt,
          exists,
        });
      }
      return list;
    });

    ipcMain.handle('files:read-shared-chunk', (e, sharedId, offset, length) => {
      if (typeof sharedId !== 'string') return { ok: false, reason: 'Invalid file ID' };
      const meta = sharedFileRegistry.get(sharedId);
      if (!meta) return { ok: false, missing: true, reason: 'File no longer registered' };
      const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
      const safeLen = Math.max(1, Math.min(256 * 1024, Math.floor(Number(length) || 65536)));
      let fd = null;
      try {
        fd = fs.openSync(meta.path, 'r');
        const buf = Buffer.allocUnsafe(safeLen);
        const bytesRead = fs.readSync(fd, buf, 0, safeLen, safeOffset);
        return {
          ok: true,
          bytesRead,
          base64: bytesRead > 0 ? buf.subarray(0, bytesRead).toString('base64') : '',
        };
      } catch {
        return { ok: false, missing: true, reason: 'File was moved or deleted on PC' };
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
    });

    ipcMain.handle('files:open-shared', async (e, sharedId) => {
      if (typeof sharedId !== 'string') return { ok: false, reason: 'File reference missing' };
      const meta = sharedFileRegistry.get(sharedId);
      if (!meta || !fs.existsSync(meta.path)) {
        return { ok: false, missing: true, reason: 'File was moved or deleted' };
      }
      const ext = path.extname(meta.path).toLowerCase();
      if (EXECUTABLE_EXTENSIONS.has(ext)) {
        shell.showItemInFolder(meta.path);
        return { ok: true, revealedOnly: true };
      }
      const errMsg = await shell.openPath(meta.path);
      return errMsg ? { ok: false, reason: errMsg } : { ok: true };
    });

    ipcMain.handle('files:remove-shared', (e, sharedId) => {
      if (typeof sharedId !== 'string') return false;
      const deleted = sharedFileRegistry.delete(sharedId);
      if (deleted) persistSharedFileRegistry();
      return deleted;
    });

    // Native OS drag-out: drag any saved or locally shared file directly out of NoteJotter into other apps
    const defaultDragIconPath = fs.existsSync(path.join(__dirname, 'icon.png'))
      ? path.join(__dirname, 'icon.png')
      : path.join(__dirname, 'icon.ico');
    let cachedDragIcon = null;
    try {
      if (fs.existsSync(defaultDragIconPath)) {
        cachedDragIcon = nativeImage.createFromPath(defaultDragIconPath).resize({ width: 32, height: 32 });
      }
    } catch {}

    ipcMain.on('files:start-drag', (event, ref) => {
      try {
        if (!ref || typeof ref !== 'object') return;
        let targetPath = '';
        if (typeof ref.savedId === 'string' && savedFileRegistry.has(ref.savedId)) {
          targetPath = savedFileRegistry.get(ref.savedId).path;
        } else if (typeof ref.sharedId === 'string' && sharedFileRegistry.has(ref.sharedId)) {
          targetPath = sharedFileRegistry.get(ref.sharedId).path;
        }
        if (!targetPath || !fs.existsSync(targetPath)) return;

        let dragIcon = cachedDragIcon;
        const ext = path.extname(targetPath).toLowerCase();
        if (['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) {
          try {
            const stat = fs.statSync(targetPath);
            if (stat.isFile() && stat.size > 0 && stat.size <= 15 * 1024 * 1024) {
              const thumb = nativeImage.createFromPath(targetPath);
              if (!thumb.isEmpty()) {
                dragIcon = thumb.resize({ width: 48 });
              }
            }
          } catch {}
        }
        if (!dragIcon || dragIcon.isEmpty()) {
          dragIcon = nativeImage.createEmpty();
        }
        event.sender.startDrag({
          file: targetPath,
          icon: dragIcon,
        });
      } catch (err) {
        console.warn('[NoteJotter] Native file drag failed:', err.message);
      }
    });

    // Built-in PC Direct Internet Tunnel (Cloudflare Quick Tunnel primary + OpenSSH localhost.run fallback)
    // Zero cloud hosting, zero account required — traffic goes straight to this PC's local port.
    const emitTunnelState = () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tunnel:status', { ...tunnelState });
      }
    };

    const stopDirectTunnel = () => {
      tunnelRunId += 1;
      if (tunnelDownloadReq) {
        try { tunnelDownloadReq.destroy(); } catch {}
        tunnelDownloadReq = null;
      }
      if (tunnelProcess) {
        try { tunnelProcess.kill(); } catch {}
        tunnelProcess = null;
      }
      tunnelState = {
        active: false,
        starting: false,
        url: '',
        provider: '',
        statusText: '',
        downloadPercent: 0,
        error: '',
      };
      emitTunnelState();
    };

    const isValidWinExe = (filePath) => {
      try {
        if (!fs.existsSync(filePath)) return false;
        const stat = fs.statSync(filePath);
        if (stat.size < 1024 * 1024) return false;
        const fd = fs.openSync(filePath, 'r');
        const magic = Buffer.alloc(2);
        fs.readSync(fd, magic, 0, 2, 0);
        fs.closeSync(fd);
        return magic[0] === 0x4d && magic[1] === 0x5a;
      } catch {
        return false;
      }
    };

    const ensureCloudflaredBinary = () => {
      const binDir = path.join(app.getPath('userData'), 'bin');
      const targetExe = path.join(binDir, 'cloudflared.exe');
      if (isValidWinExe(targetExe)) {
        return Promise.resolve({ ok: true, exePath: targetExe });
      }

      const partPath = `${targetExe}.part`;
      try {
        fs.mkdirSync(binDir, { recursive: true });
      } catch {
        return Promise.resolve({ ok: false, error: 'Could not create bin folder' });
      }

      const downloadUrl =
        process.arch === 'ia32'
          ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-386.exe'
          : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

      tunnelState = {
        ...tunnelState,
        starting: true,
        provider: 'Cloudflare',
        statusText: 'Setting up Cloudflare (one-time)...',
        downloadPercent: 0,
        error: '',
      };
      emitTunnelState();

      return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          tunnelDownloadReq = null;
          resolve(res);
        };

        const cleanupPart = () => {
          try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
        };

        const fetchUrl = (currentUrl, hopsLeft) => {
          if (!isTrustedUpdateUrl(currentUrl)) {
            cleanupPart();
            return finish({ ok: false, error: 'Untrusted Cloudflare download redirect' });
          }

          const req = https.get(
            currentUrl,
            {
              headers: {
                'User-Agent': `NoteJotter/${app.getVersion()}`,
                Accept: 'application/octet-stream',
              },
            },
            (res) => {
              const status = res.statusCode || 0;
              if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (hopsLeft <= 0) {
                  cleanupPart();
                  return finish({ ok: false, error: 'Too many redirects' });
                }
                let nextUrl = '';
                try { nextUrl = new URL(res.headers.location, currentUrl).toString(); } catch {}
                return fetchUrl(nextUrl, hopsLeft - 1);
              }
              if (status !== 200) {
                res.resume();
                cleanupPart();
                return finish({ ok: false, error: `Cloudflare download HTTP ${status}` });
              }

              const totalBytes = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
              let received = 0;
              let lastEmit = 0;
              const ws = fs.createWriteStream(partPath);

              ws.on('error', () => {
                try { res.destroy(); } catch {}
                cleanupPart();
                finish({ ok: false, error: 'Failed to write cloudflared.exe' });
              });

              res.on('data', (chunk) => {
                received += chunk.length;
                const now = Date.now();
                if (now - lastEmit >= 120 || (totalBytes > 0 && received >= totalBytes)) {
                  lastEmit = now;
                  const pct = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 0;
                  tunnelState = {
                    ...tunnelState,
                    statusText: `Setting up Cloudflare (${pct}%)...`,
                    downloadPercent: pct,
                  };
                  emitTunnelState();
                }
              });

              res.on('error', () => {
                try { ws.destroy(); } catch {}
                cleanupPart();
                finish({ ok: false, error: 'Download interrupted' });
              });

              ws.on('finish', () => {
                if (!isValidWinExe(partPath)) {
                  cleanupPart();
                  return finish({ ok: false, error: 'Invalid cloudflared binary' });
                }
                try {
                  if (fs.existsSync(targetExe)) fs.unlinkSync(targetExe);
                  fs.renameSync(partPath, targetExe);
                  finish({ ok: true, exePath: targetExe });
                } catch {
                  cleanupPart();
                  finish({ ok: false, error: 'Failed to save cloudflared.exe' });
                }
              });

              res.pipe(ws);
            }
          );

          tunnelDownloadReq = req;
          req.on('error', () => {
            cleanupPart();
            finish({ ok: false, error: 'Could not download Cloudflare tunnel' });
          });
        };

        fetchUrl(downloadUrl, 6);
      });
    };

    const waitForTunnelReachable = async (baseUrl, runId) => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && tunnelRunId === runId) {
        const ok = await new Promise((resolve) => {
          const req = https.get(`${baseUrl}/api/health`, { timeout: 2000 }, (res) => {
            res.resume();
            resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 500);
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => {
            try { req.destroy(); } catch {}
            resolve(false);
          });
        });
        if (ok) return true;
        await new Promise((r) => setTimeout(r, 600));
      }
      return false;
    };

    const startCloudflaredTunnel = (exePath, runId) => {
      tunnelState = {
        active: false,
        starting: true,
        url: '',
        provider: 'Cloudflare',
        statusText: 'Connecting to Cloudflare...',
        downloadPercent: 0,
        error: '',
      };
      emitTunnelState();

      return new Promise((resolve) => {
        let settled = false;
        let sawUrl = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve(result);
        };

        const timeoutId = setTimeout(() => {
          if (!tunnelState.active && !sawUrl) {
            if (tunnelProcess) {
              try { tunnelProcess.kill(); } catch {}
              tunnelProcess = null;
            }
            finish({ ok: false, error: 'Cloudflare tunnel timed out' });
          }
        }, 30000);

        let proc;
        try {
          proc = spawn(
            exePath,
            ['tunnel', '--url', `http://127.0.0.1:${currentLanPort}`, '--no-autoupdate'],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
          );
        } catch {
          return finish({ ok: false, error: 'Could not launch cloudflared' });
        }

        tunnelProcess = proc;

        const handleOutput = (chunk) => {
          const text = chunk.toString('utf8');
          const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
          if (match && !sawUrl && tunnelRunId === runId) {
            sawUrl = true;
            const foundUrl = match[0];
            tunnelState = {
              ...tunnelState,
              statusText: 'Verifying Cloudflare DNS...',
            };
            emitTunnelState();
            waitForTunnelReachable(foundUrl, runId).then(() => {
              if (tunnelRunId !== runId || tunnelProcess !== proc) {
                return finish({ ok: false, canceled: true });
              }
              tunnelState = {
                active: true,
                starting: false,
                url: foundUrl,
                provider: 'Cloudflare',
                statusText: '',
                downloadPercent: 0,
                error: '',
              };
              emitTunnelState();
              finish({ ok: true, ...tunnelState });
            });
          }
        };

        proc.stdout.on('data', handleOutput);
        proc.stderr.on('data', handleOutput);

        proc.on('error', () => {
          if (tunnelProcess === proc) tunnelProcess = null;
          finish({ ok: false, error: 'Could not start Cloudflare tunnel' });
        });

        proc.on('exit', () => {
          const wasStarting = tunnelState.starting;
          if (tunnelProcess === proc) tunnelProcess = null;
          if (wasStarting) {
            finish({ ok: false, error: 'Cloudflare tunnel exited before connecting' });
          } else if (tunnelState.active) {
            tunnelState = {
              active: false,
              starting: false,
              url: '',
              provider: '',
              statusText: '',
              downloadPercent: 0,
              error: '',
            };
            emitTunnelState();
          }
        });
      });
    };

    const startSshFallbackTunnel = () => {
      tunnelState = {
        active: false,
        starting: true,
        url: '',
        provider: 'localhost.run',
        statusText: 'Connecting via fallback link...',
        downloadPercent: 0,
        error: '',
      };
      emitTunnelState();

      return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          resolve(result);
        };

        const timeoutId = setTimeout(() => {
          if (!tunnelState.active) {
            stopDirectTunnel();
            tunnelState.error = 'Timed out starting internet link. Check your internet connection or firewall.';
            emitTunnelState();
            finish({ ok: false, error: tunnelState.error });
          }
        }, 20000);

        const args = [
          '-o', 'StrictHostKeyChecking=accept-new',
          '-o', 'ExitOnForwardFailure=yes',
          '-o', 'ServerAliveInterval=30',
          '-o', 'ServerAliveCountMax=3',
          '-o', 'BatchMode=yes',
          '-R', `80:127.0.0.1:${currentLanPort}`,
          'nokey@localhost.run',
        ];

        let proc;
        try {
          proc = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch {
          tunnelState = {
            active: false,
            starting: false,
            url: '',
            provider: '',
            statusText: '',
            downloadPercent: 0,
            error: 'Could not start Cloudflare or OpenSSH tunnel.',
          };
          emitTunnelState();
          finish({ ok: false, error: tunnelState.error });
          return;
        }

        tunnelProcess = proc;

        const handleOutput = (chunk) => {
          const text = chunk.toString('utf8');
          const match = text.match(/https:\/\/[a-zA-Z0-9.-]+\.(?:lhr\.life|localhost\.run)/);
          if (match && !tunnelState.active) {
            tunnelState = {
              active: true,
              starting: false,
              url: match[0],
              provider: 'localhost.run',
              statusText: '',
              downloadPercent: 0,
              error: '',
            };
            emitTunnelState();
            finish({ ok: true, ...tunnelState });
          }
        };

        proc.stdout.on('data', handleOutput);
        proc.stderr.on('data', handleOutput);

        proc.on('error', () => {
          if (tunnelProcess === proc) tunnelProcess = null;
          tunnelState = {
            active: false,
            starting: false,
            url: '',
            provider: '',
            statusText: '',
            downloadPercent: 0,
            error: 'Could not launch fallback OpenSSH client.',
          };
          emitTunnelState();
          finish({ ok: false, error: tunnelState.error });
        });

        proc.on('exit', () => {
          const wasStarting = tunnelState.starting;
          if (tunnelProcess === proc) tunnelProcess = null;
          tunnelState = {
            active: false,
            starting: false,
            url: '',
            provider: '',
            statusText: '',
            downloadPercent: 0,
            error: wasStarting ? 'Internet link closed before connecting.' : '',
          };
          emitTunnelState();
          if (wasStarting) {
            finish({ ok: false, error: tunnelState.error });
          }
        });
      });
    };

    ipcMain.handle('tunnel:status', () => ({ ...tunnelState }));

    ipcMain.handle('tunnel:stop', () => {
      stopDirectTunnel();
      return { ok: true };
    });

    ipcMain.handle('tunnel:start', async () => {
      if (tunnelState.active && tunnelState.url && tunnelProcess) {
        return { ok: true, ...tunnelState };
      }
      stopDirectTunnel();
      const runId = tunnelRunId;

      // 1. Try Cloudflare Quick Tunnel first (auto-downloads cloudflared.exe once on demand)
      if (process.platform === 'win32') {
        const binRes = await ensureCloudflaredBinary();
        if (tunnelRunId !== runId) {
          return { ok: false, canceled: true };
        }
        if (binRes.ok && binRes.exePath) {
          const cfRes = await startCloudflaredTunnel(binRes.exePath, runId);
          if (tunnelRunId !== runId) {
            return { ok: false, canceled: true };
          }
          if (cfRes.ok) return cfRes;
        }
      }

      if (tunnelRunId !== runId) {
        return { ok: false, canceled: true };
      }
      // 2. Fallback to built-in OpenSSH (localhost.run) if Cloudflare couldn't connect
      return startSshFallbackTunnel();
    });

    // Live Type to Active App v2 (Windows): native Win32 SendInput (KEYEVENTF_UNICODE + VK_BACK/RETURN/LEFT/RIGHT)
    // Zero clipboard pollution for normal typing, preserves MS Word formatting, ~1ms latency, synchronous OK ACKs.
    let liveTypePendingResolve = null;
    let liveTypeStdoutBuf = '';

    const stopLiveTypeHelper = () => {
      if (liveTypePendingResolve) {
        try { liveTypePendingResolve(); } catch {}
        liveTypePendingResolve = null;
      }
      liveTypeStdoutBuf = '';
      if (liveTypeHelper) {
        try { liveTypeHelper.stdin.end(); } catch {}
        try { liveTypeHelper.kill(); } catch {}
        liveTypeHelper = null;
      }
    };

    const ensureLiveTypeHelper = () => {
      if (process.platform !== 'win32') return null;
      if (liveTypeHelper && !liveTypeHelper.killed) return liveTypeHelper;
      try {
        const psScript = `
$code = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class NoteJotterInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public InputUnion U; }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

  const uint INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;

  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  static INPUT VkInput(ushort vk, bool up) {
    return new INPUT {
      type = INPUT_KEYBOARD,
      U = new InputUnion {
        ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = up ? KEYEVENTF_KEYUP : 0u, time = 0, dwExtraInfo = IntPtr.Zero }
      }
    };
  }

  static INPUT UniInput(char ch, bool up) {
    return new INPUT {
      type = INPUT_KEYBOARD,
      U = new InputUnion {
        ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)ch, dwFlags = up ? (KEYEVENTF_UNICODE | KEYEVENTF_KEYUP) : KEYEVENTF_UNICODE, time = 0, dwExtraInfo = IntPtr.Zero }
      }
    };
  }

  static void Flush(List<INPUT> list) {
    if (list.Count == 0) return;
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    list.Clear();
  }

  public static void SendVk(ushort vk, int count) {
    if (count <= 0) return;
    var list = new List<INPUT>(Math.Min(count * 2, 64));
    for (int i = 0; i < count; i++) {
      list.Add(VkInput(vk, false));
      list.Add(VkInput(vk, true));
      if (list.Count >= 40) Flush(list);
    }
    Flush(list);
  }

  public static void SendPaste() {
    var arr = new INPUT[] {
      VkInput(0x11, false),
      VkInput(0x56, false),
      VkInput(0x56, true),
      VkInput(0x11, true)
    };
    SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendText(string s) {
    if (string.IsNullOrEmpty(s)) return;
    var list = new List<INPUT>(64);
    for (int i = 0; i < s.Length; i++) {
      char ch = s[i];
      if (ch == '\\r') {
        if (i + 1 < s.Length && s[i + 1] == '\\n') i++;
        list.Add(VkInput(0x0D, false));
        list.Add(VkInput(0x0D, true));
      } else if (ch == '\\n') {
        list.Add(VkInput(0x0D, false));
        list.Add(VkInput(0x0D, true));
      } else if (ch == '\\t') {
        list.Add(VkInput(0x09, false));
        list.Add(VkInput(0x09, true));
      } else {
        list.Add(UniInput(ch, false));
        list.Add(UniInput(ch, true));
      }
      if (list.Count >= 64) Flush(list);
    }
    Flush(list);
  }
}
"@
Add-Type -TypeDefinition $code -Language CSharp
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ($line -eq "PASTE") {
    [NoteJotterInput]::SendPaste()
  } elseif ($line -match "^KEY:(\\d+):(\\d+)$") {
    $vk = [uint16]$Matches[1]
    $n = [Math]::Min([int]$Matches[2], 200)
    if ($n -gt 0) { [NoteJotterInput]::SendVk($vk, $n) }
  } elseif ($line.StartsWith("TEXT:")) {
    $b64 = $line.Substring(5)
    if ($b64.Length -gt 0) {
      $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
      [NoteJotterInput]::SendText($txt)
    }
  }
  [Console]::Out.WriteLine("OK")
  [Console]::Out.Flush()
}
`;
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        liveTypeStdoutBuf = '';
        proc.stdout.on('data', (chunk) => {
          liveTypeStdoutBuf += chunk.toString('utf8');
          let nl;
          while ((nl = liveTypeStdoutBuf.indexOf('\n')) !== -1) {
            const line = liveTypeStdoutBuf.slice(0, nl).trim();
            liveTypeStdoutBuf = liveTypeStdoutBuf.slice(nl + 1);
            if (line === 'OK' && liveTypePendingResolve) {
              const fn = liveTypePendingResolve;
              liveTypePendingResolve = null;
              fn();
            }
          }
        });
        proc.on('exit', () => {
          if (liveTypePendingResolve) {
            const fn = liveTypePendingResolve;
            liveTypePendingResolve = null;
            fn();
          }
          if (liveTypeHelper === proc) liveTypeHelper = null;
        });
        proc.on('error', () => {
          if (liveTypePendingResolve) {
            const fn = liveTypePendingResolve;
            liveTypePendingResolve = null;
            fn();
          }
          if (liveTypeHelper === proc) liveTypeHelper = null;
        });
        liveTypeHelper = proc;
        return proc;
      } catch {
        return null;
      }
    };

    const sendLiveTypeCmd = (helper, cmd, timeoutMs = 1500) => {
      return new Promise((resolve) => {
        if (!helper || helper.killed || !helper.stdin || helper.stdin.destroyed) {
          return resolve();
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (liveTypePendingResolve === finish) liveTypePendingResolve = null;
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        liveTypePendingResolve = finish;
        try {
          helper.stdin.write(`${cmd}\n`);
        } catch {
          finish();
        }
      });
    };

    ipcMain.handle('livetype:set-enabled', (e, flag) => {
      liveTypeEnabled = Boolean(flag) && process.platform === 'win32';
      if (liveTypeEnabled) {
        ensureLiveTypeHelper();
      } else {
        stopLiveTypeHelper();
      }
      return liveTypeEnabled;
    });

    ipcMain.handle('livetype:get-enabled', () => liveTypeEnabled);

    ipcMain.on('livetype:delta', (e, delta) => {
      if (!liveTypeEnabled || process.platform !== 'win32') return;
      if (!delta || typeof delta !== 'object') return;
      // Never inject keystrokes while NoteJotter itself is the focused window
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;

      const leftSteps = Math.max(0, Math.min(24, Math.floor(Number(delta.leftSteps) || 0)));
      const backspaces = Math.max(0, Math.min(160, Math.floor(Number(delta.backspaces) || 0)));
      const insertText = typeof delta.insertText === 'string' ? delta.insertText.slice(0, 8192) : '';
      const rightSteps = Math.max(0, Math.min(24, Math.floor(Number(delta.rightSteps) || 0)));
      if (leftSteps === 0 && backspaces === 0 && !insertText && rightSteps === 0) return;

      liveTypeQueue = liveTypeQueue.then(async () => {
        if (!liveTypeEnabled) return;
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;
        const helper = ensureLiveTypeHelper();
        if (!helper || !helper.stdin || helper.stdin.destroyed) return;

        if (leftSteps > 0) {
          await sendLiveTypeCmd(helper, `KEY:37:${leftSteps}`);
        }
        if (backspaces > 0) {
          await sendLiveTypeCmd(helper, `KEY:8:${backspaces}`);
        }
        if (insertText) {
          if (insertText.length <= 200) {
            const b64 = Buffer.from(insertText, 'utf8').toString('base64');
            await sendLiveTypeCmd(helper, `TEXT:${b64}`);
          } else {
            // Fast-path clipboard paste only for large multi-paragraph pastes (> 200 chars)
            const prevClip = clipboard.readText();
            clipboard.writeText(insertText);
            await sendLiveTypeCmd(helper, 'PASTE');
            await new Promise((r) => setTimeout(r, 90));
            try {
              if (clipboard.readText() === insertText) {
                clipboard.writeText(prevClip);
              }
            } catch {}
          }
        }
        if (rightSteps > 0) {
          await sendLiveTypeCmd(helper, `KEY:39:${rightSteps}`);
        }
      }).catch(() => {});
    });

    ipcMain.handle('ocr:pick-and-extract', async () => {
      if (process.platform !== 'win32') {
        return { ok: false, error: 'Built-in OCR is supported on Windows' };
      }
      const result = await dialog.showOpenDialog(mainWindow || undefined, {
        title: 'Select Image to Extract Text',
        properties: ['openFile'],
        filters: [
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp', 'gif', 'tif', 'tiff'] },
        ],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { ok: false, canceled: true };
      }
      const imagePath = path.resolve(result.filePaths[0]);
      if (!fs.existsSync(imagePath)) {
        return { ok: false, error: 'Selected image not found' };
      }

      const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await-WinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}

$imgPath = $env:NOTEJOTTER_OCR_PATH
$file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
$stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {
  $lang = [Windows.Globalization.Language]::new('en-US')
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
}
if (-not $engine) {
  Write-Output 'OCR_ERR:No Windows OCR language pack installed'
  exit 0
}

$ocrResult = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @()
foreach ($line in $ocrResult.Lines) {
  $lines += $line.Text
}
$joined = ($lines -join "\`n").Trim()
$b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($joined))
Write-Output ("OCR_B64:" + $b64)
`;
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

      return new Promise((resolve) => {
        let out = '';
        let errOut = '';
        const proc = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
          {
            windowsHide: true,
            env: { ...process.env, NOTEJOTTER_OCR_PATH: imagePath },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        const timer = setTimeout(() => {
          try { proc.kill(); } catch {}
          resolve({ ok: false, error: 'OCR timed out' });
        }, 20000);
        proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
        proc.stderr.on('data', (d) => { errOut += d.toString('utf8'); });
        proc.on('error', () => {
          clearTimeout(timer);
          resolve({ ok: false, error: 'Could not launch Windows OCR' });
        });
        proc.on('close', () => {
          clearTimeout(timer);
          const b64Line = out.split(/\r?\n/).find((l) => l.startsWith('OCR_B64:'));
          if (b64Line) {
            const text = Buffer.from(b64Line.slice('OCR_B64:'.length).trim(), 'base64').toString('utf8');
            return resolve({ ok: true, text });
          }
          const errLine = out.split(/\r?\n/).find((l) => l.startsWith('OCR_ERR:'));
          if (errLine) {
            return resolve({ ok: false, error: errLine.slice('OCR_ERR:'.length).trim() });
          }
          resolve({ ok: false, error: errOut.trim().slice(0, 120) || 'Could not extract text from image' });
        });
      });
    });

    // Broadcast to all connected Android devices
    ipcMain.on('lan:broadcast', (e, payload) => {
      if (!payload || typeof payload !== 'object') return;
      broadcastToSession('DEFAULT', payload);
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

// Lightweight UDP responder so Android NoteJotter can auto-discover this PC on the same Wi-Fi
// Never broadcasts PINs or E2EE keys—only hostname, LAN IP, and port.
function startLanDiscoveryResponder() {
  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => {
      console.warn('[NoteJotter] LAN discovery socket warning:', err.message);
      try { sock.close(); } catch {}
      if (discoverySocket === sock) discoverySocket = null;
    });
    sock.on('message', (msg, rinfo) => {
      try {
        if (msg.toString('utf8').trim() !== LAN_DISCOVERY_PROBE) return;
        const reply = Buffer.from(JSON.stringify({
          app: 'NoteJotter',
          name: (os.hostname() || 'Windows PC').slice(0, 48),
          ip: getLocalIpAddress(),
          port: currentLanPort,
        }), 'utf8');
        sock.send(reply, rinfo.port, rinfo.address);
      } catch {}
    });
    sock.bind(LAN_DISCOVERY_PORT, '0.0.0.0', () => {
      try { sock.setBroadcast(true); } catch {}
    });
    discoverySocket = sock;
  } catch (err) {
    console.warn('[NoteJotter] LAN discovery unavailable:', err.message);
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
    loadSharedFileRegistry();
    startEmbeddedLanServer();
    startLanDiscoveryResponder();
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
  if (activeUpdateReq) {
    try { activeUpdateReq.destroy(); } catch {}
    activeUpdateReq = null;
  }
  if (activeUpdatePartPath) {
    try {
      if (fs.existsSync(activeUpdatePartPath)) fs.unlinkSync(activeUpdatePartPath);
    } catch {}
    activeUpdatePartPath = '';
  }
  if (liveTypeHelper) {
    try { liveTypeHelper.kill(); } catch {}
    liveTypeHelper = null;
  }
  if (tunnelDownloadReq) {
    try { tunnelDownloadReq.destroy(); } catch {}
    tunnelDownloadReq = null;
  }
  if (tunnelProcess) {
    try { tunnelProcess.kill(); } catch {}
    tunnelProcess = null;
  }
  if (discoverySocket) {
    try { discoverySocket.close(); } catch {}
    discoverySocket = null;
  }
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
