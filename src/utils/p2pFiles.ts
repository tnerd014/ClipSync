// Zero-storage Direct Peer-to-Peer File Streaming Engine (WebRTC DataChannel).
// File bytes stream directly between paired devices in 64 KB binary chunks with backpressure,
// protected by WebRTC DTLS plus optional AES-256-GCM end-to-end encryption.
// Servers ONLY forward tiny signaling metadata (never store or touch file contents).

import { FileTransferProgress, SavedFileRecord, SaveLocationInfo } from '../types';
import {
  decryptBinaryChunk,
  encryptBinaryChunk,
  isWebCryptoAvailable,
  prepareBinaryAesKey,
} from './crypto';

const CHUNK_SIZE = 64 * 1024; // 64 KB safe SCTP binary frame across desktop & Android WebView
const WS_RELAY_CHUNK_SIZE = 48 * 1024; // 48 KB encrypted chunk for WebSocket tunnel fallback (~64 KB base64)
const WS_FALLBACK_DELAY_MS = 4500; // Auto-switch to encrypted WS relay if WebRTC P2P is blocked by NAT/firewall
const MAX_BUFFERED_AMOUNT = 2 * 1024 * 1024; // 2 MB pause threshold
const LOW_BUFFERED_THRESHOLD = 512 * 1024; // 512 KB resume threshold
const HANDSHAKE_TIMEOUT_MS = 18_000;
const DISK_STREAM_THRESHOLD = 150 * 1024 * 1024; // Stream directly to disk above 150 MB when supported
const MAX_IN_APP_PREVIEW_BYTES = 60 * 1024 * 1024; // Cap in-RAM preview buffer at 60 MB to prevent OOM on large videos

const RTC_CONFIG: RTCConfiguration = {
  // Public STUN servers enable direct NAT traversal over the internet;
  // on offline local Wi-Fi, WebRTC still gathers & connects via local host IP candidates automatically.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export type RtcSignalPayload =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'cancel' }
  | { kind: 'unavailable'; reason?: string }
  | { kind: 'ws-fallback' }
  | { kind: 'ws-meta'; totalBytes: number; encrypted: boolean; salt?: string }
  | { kind: 'ws-chunk'; seq: number; b64: string }
  | { kind: 'ws-ack'; seq: number }
  | { kind: 'ws-done' };

interface ActiveSession {
  transferId: string;
  fileId: string;
  peerDeviceId: string;
  direction: 'send' | 'receive';
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  remoteDescSet: boolean;
  canceled: boolean;
  finished: boolean;
  wsRelayMode?: boolean;
  timeoutId: ReturnType<typeof setTimeout> | null;
  writableStream?: any;
  androidSaveToken?: string;
  electronSaveToken?: string;
  onWsMeta?: (meta: { totalBytes: number; encrypted: boolean; salt?: string }) => void;
  onWsChunk?: (seq: number, b64: string) => void;
  onWsDone?: () => void;
  onWsFallback?: () => void;
  onWsAck?: (seq: number) => void;
}

interface AndroidFileBridge {
  beginSave: (fileName: string) => string;
  beginSaveWithMime?: (fileName: string, mime: string) => string;
  writeChunk: (token: string, base64Chunk: string) => boolean;
  finishSave: (token: string) => boolean;
  finishSaveDetailed?: (token: string) => string;
  abortSave: (token: string) => void;
  getSaveLocation?: () => string;
  setSavePreset?: (preset: string) => string;
  resetSaveLocation?: () => string;
  pickSaveFolder?: () => boolean;
  openSavedFile?: (uri: string, fileName: string, mime: string) => string;
  savedFileExists?: (uri: string) => boolean;
  pickShareFiles?: () => boolean;
  listSharedFiles?: () => string;
  readSharedChunk?: (sharedId: string, offset: number, length: number) => string;
  openSharedFile?: (sharedId: string) => string;
  removeSharedFile?: (sharedId: string) => boolean;
}

interface ElectronFileBridge {
  getSaveLocation?: () => Promise<{ path: string; label: string; isCustom: boolean }>;
  pickSaveFolder?: () => Promise<{ canceled: boolean; path: string; label: string; isCustom: boolean }>;
  resetSaveLocation?: () => Promise<{ path: string; label: string; isCustom: boolean }>;
  beginFileSave?: (fileName: string) => Promise<{ ok: boolean; token?: string; fileName?: string; folderLabel?: string }>;
  writeFileChunk?: (token: string, base64Chunk: string) => Promise<boolean>;
  finishFileSave?: (token: string) => Promise<{ ok: boolean; savedId?: string; fileName?: string; folderLabel?: string }>;
  abortFileSave?: (token: string) => Promise<void>;
  openSavedFile?: (savedId: string) => Promise<{ ok: boolean; revealedOnly?: boolean; missing?: boolean; reason?: string }>;
  revealSavedFile?: (savedId: string) => Promise<{ ok: boolean; missing?: boolean; reason?: string }>;
  checkSavedFile?: (savedId: string) => Promise<{ exists: boolean }>;
  pickShareFiles?: () => Promise<Array<{ sharedId: string; name: string; size: number; mime: string; createdAt: number }>>;
  listSharedFiles?: () => Promise<Array<{ sharedId: string; name: string; size: number; mime: string; createdAt: number; exists: boolean }>>;
  readSharedFileChunk?: (sharedId: string, offset: number, length: number) => Promise<{ ok: boolean; bytesRead?: number; base64?: string; missing?: boolean; reason?: string }>;
  openSharedFile?: (sharedId: string) => Promise<{ ok: boolean; revealedOnly?: boolean; missing?: boolean; reason?: string }>;
  removeSharedFile?: (sharedId: string) => Promise<boolean>;
}

export interface NativeSharedFileRef {
  sharedId: string;
  name: string;
  size: number;
  mime: string;
  createdAt: number;
  kind: 'electron' | 'android';
  exists?: boolean;
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function hasNativeSharePicker(): boolean {
  const electron = getElectronFileBridge();
  if (electron && typeof electron.pickShareFiles === 'function') return true;
  const android = getAndroidFileBridge();
  if (android && typeof android.pickShareFiles === 'function') return true;
  return false;
}

export async function pickNativeShareFiles(): Promise<NativeSharedFileRef[]> {
  const electron = getElectronFileBridge();
  if (electron && typeof electron.pickShareFiles === 'function') {
    try {
      const list = await electron.pickShareFiles();
      if (!Array.isArray(list)) return [];
      return list.map((item) => ({
        sharedId: item.sharedId,
        name: item.name,
        size: item.size,
        mime: item.mime || 'application/octet-stream',
        createdAt: item.createdAt || Date.now(),
        kind: 'electron' as const,
        exists: true,
      }));
    } catch {
      return [];
    }
  }
  const android = getAndroidFileBridge();
  if (android && typeof android.pickShareFiles === 'function') {
    return new Promise((resolve) => {
      let settled = false;
      const done = (items: NativeSharedFileRef[]) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('notejotter:files-picked', onPicked);
        resolve(items);
      };
      const onPicked = (evt: Event) => {
        const detail = (evt as CustomEvent).detail;
        if (!Array.isArray(detail)) {
          done([]);
          return;
        }
        done(
          detail
            .filter((x: any) => x && typeof x.sharedId === 'string')
            .map((x: any) => ({
              sharedId: x.sharedId,
              name: String(x.name || 'file'),
              size: Number(x.size || 0),
              mime: String(x.mime || 'application/octet-stream'),
              createdAt: Number(x.createdAt || Date.now()),
              kind: 'android' as const,
              exists: true,
            }))
        );
      };
      window.addEventListener('notejotter:files-picked', onPicked);
      const launched = android.pickShareFiles!();
      if (!launched) done([]);
    });
  }
  return [];
}

export async function listNativeSharedFiles(): Promise<NativeSharedFileRef[]> {
  const electron = getElectronFileBridge();
  if (electron && typeof electron.listSharedFiles === 'function') {
    try {
      const list = await electron.listSharedFiles();
      if (!Array.isArray(list)) return [];
      return list.map((x) => ({ ...x, kind: 'electron' as const }));
    } catch {
      return [];
    }
  }
  const android = getAndroidFileBridge();
  if (android && typeof android.listSharedFiles === 'function') {
    try {
      const raw = android.listSharedFiles();
      const parsed = JSON.parse(raw || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.map((x: any) => ({
        sharedId: String(x.sharedId || ''),
        name: String(x.name || 'file'),
        size: Number(x.size || 0),
        mime: String(x.mime || 'application/octet-stream'),
        createdAt: Number(x.createdAt || Date.now()),
        exists: Boolean(x.exists),
        kind: 'android' as const,
      }));
    } catch {
      return [];
    }
  }
  return [];
}

export async function openNativeSharedFile(
  sharedId: string,
  kind: 'electron' | 'android'
): Promise<{ ok: boolean; revealedOnly?: boolean; missing?: boolean; reason?: string }> {
  if (kind === 'electron') {
    const electron = getElectronFileBridge();
    if (electron && typeof electron.openSharedFile === 'function') {
      try {
        return await electron.openSharedFile(sharedId);
      } catch {
        return { ok: false, reason: 'Could not open file' };
      }
    }
  }
  if (kind === 'android') {
    const android = getAndroidFileBridge();
    if (android && typeof android.openSharedFile === 'function') {
      try {
        return JSON.parse(android.openSharedFile(sharedId));
      } catch {
        return { ok: false, reason: 'Could not open file' };
      }
    }
  }
  return { ok: false, reason: 'Native open unavailable' };
}

export async function removeNativeSharedFile(
  sharedId: string,
  kind: 'electron' | 'android'
): Promise<void> {
  if (kind === 'electron') {
    const electron = getElectronFileBridge();
    try { await electron?.removeSharedFile?.(sharedId); } catch {}
  } else if (kind === 'android') {
    const android = getAndroidFileBridge();
    try { android?.removeSharedFile?.(sharedId); } catch {}
  }
}

function getAndroidFileBridge(): AndroidFileBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as any).NoteJotterFiles;
  if (
    bridge &&
    typeof bridge.beginSave === 'function' &&
    typeof bridge.writeChunk === 'function' &&
    typeof bridge.finishSave === 'function' &&
    typeof bridge.abortSave === 'function'
  ) {
    return bridge as AndroidFileBridge;
  }
  return null;
}

function getElectronFileBridge(): ElectronFileBridge | null {
  if (typeof window === 'undefined') return null;
  const api = (window as any).electronAPI;
  if (
    api &&
    api.isElectron &&
    typeof api.beginFileSave === 'function' &&
    typeof api.writeFileChunk === 'function' &&
    typeof api.finishFileSave === 'function' &&
    typeof api.abortFileSave === 'function'
  ) {
    return api as ElectronFileBridge;
  }
  return null;
}

export type FilePreviewKind = 'image' | 'video' | 'audio' | 'text' | 'pdf' | 'other';

function extractExt(name: string): string {
  const clean = (name || '').trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot >= clean.length - 1) return '';
  return clean.slice(dot + 1);
}

export function inferPreviewKind(mime: string, name: string): FilePreviewKind {
  const lowerMime = (mime || '').trim().toLowerCase().split(';')[0];
  const ext = extractExt(name);

  // Exclude active SVG scripts from raw inline execution except safe <img> tag
  if (
    lowerMime === 'image/jpeg' ||
    lowerMime === 'image/jpg' ||
    lowerMime === 'image/png' ||
    lowerMime === 'image/gif' ||
    lowerMime === 'image/webp' ||
    lowerMime === 'image/bmp' ||
    lowerMime === 'image/avif' ||
    /^(jpe?g|png|gif|webp|bmp|avif|ico)$/.test(ext)
  ) {
    return 'image';
  }
  if (
    lowerMime.startsWith('video/') ||
    /^(mp4|m4v|webm|mov|ogv|3gp|mkv)$/.test(ext)
  ) {
    return 'video';
  }
  if (
    lowerMime.startsWith('audio/') ||
    /^(mp3|wav|m4a|aac|ogg|opus|flac)$/.test(ext)
  ) {
    return 'audio';
  }
  if (lowerMime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (
    lowerMime === 'text/plain' ||
    lowerMime === 'text/markdown' ||
    lowerMime === 'text/csv' ||
    lowerMime === 'application/json' ||
    /^(txt|md|markdown|json|csv|log|yml|yaml|ini|xml|ts|tsx|js|jsx|py|java|css|sql|env)$/.test(ext)
  ) {
    return 'text';
  }
  return 'other';
}

export function getSafePreviewMime(mime: string, name: string): string {
  const ext = extractExt(name);
  const extMap: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    ogv: 'video/ogg',
    '3gp': 'video/3gpp',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    opus: 'audio/opus',
    flac: 'audio/flac',
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8',
    md: 'text/plain; charset=utf-8',
    markdown: 'text/plain; charset=utf-8',
    csv: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    json: 'text/plain; charset=utf-8',
    yml: 'text/plain; charset=utf-8',
    yaml: 'text/plain; charset=utf-8',
    xml: 'text/plain; charset=utf-8',
  };
  if (extMap[ext]) return extMap[ext];

  const lower = (mime || '').trim().toLowerCase().split(';')[0];
  if (
    lower &&
    lower !== 'application/octet-stream' &&
    lower !== 'text/html' &&
    lower !== 'application/xhtml+xml' &&
    lower !== 'image/svg+xml' &&
    lower !== 'text/javascript' &&
    lower !== 'application/javascript'
  ) {
    if (lower.startsWith('text/')) return 'text/plain; charset=utf-8';
    return lower;
  }
  return 'application/octet-stream';
}

const ANDROID_PRESETS: Array<{ id: 'downloads' | 'downloads_notejotter'; label: string }> = [
  { id: 'downloads', label: 'Downloads' },
  { id: 'downloads_notejotter', label: 'Downloads/NoteJotter' },
];

function parseAndroidLocationJson(raw: string): SaveLocationInfo {
  try {
    const parsed = JSON.parse(raw);
    const mode =
      parsed.mode === 'custom'
        ? 'custom'
        : parsed.mode === 'subfolder'
          ? 'subfolder'
          : 'default';
    return {
      mode,
      label: typeof parsed.label === 'string' && parsed.label ? parsed.label : 'Downloads',
      isCustom: Boolean(parsed.isCustom || mode === 'custom'),
      canChange: true,
      presets: ANDROID_PRESETS,
    };
  } catch {
    return {
      mode: 'default',
      label: 'Downloads',
      isCustom: false,
      canChange: true,
      presets: ANDROID_PRESETS,
    };
  }
}

export async function getEffectiveSaveLocation(): Promise<SaveLocationInfo> {
  const androidBridge = getAndroidFileBridge();
  if (androidBridge?.getSaveLocation) {
    try {
      return parseAndroidLocationJson(androidBridge.getSaveLocation());
    } catch {}
  }
  const electronBridge = getElectronFileBridge();
  if (electronBridge?.getSaveLocation) {
    try {
      const info = await electronBridge.getSaveLocation();
      return {
        mode: info.isCustom ? 'custom' : 'default',
        label: info.label || 'Downloads',
        fullPath: info.path,
        isCustom: Boolean(info.isCustom),
        canChange: true,
      };
    } catch {}
  }
  return {
    mode: 'browser',
    label: 'Downloads',
    isCustom: false,
    canChange: false,
  };
}

export async function setAndroidSavePreset(
  preset: 'downloads' | 'downloads_notejotter'
): Promise<SaveLocationInfo | null> {
  const androidBridge = getAndroidFileBridge();
  if (!androidBridge?.setSavePreset) return null;
  try {
    return parseAndroidLocationJson(androidBridge.setSavePreset(preset));
  } catch {
    return null;
  }
}

export async function pickNativeSaveFolder(): Promise<SaveLocationInfo | null> {
  const androidBridge = getAndroidFileBridge();
  if (androidBridge?.pickSaveFolder) {
    try {
      androidBridge.pickSaveFolder();
    } catch {}
    // Android picker delivers result asynchronously via 'notejotter:save-location-changed'
    return null;
  }
  const electronBridge = getElectronFileBridge();
  if (electronBridge?.pickSaveFolder) {
    try {
      const res = await electronBridge.pickSaveFolder();
      if (!res || res.canceled) return null;
      return {
        mode: res.isCustom ? 'custom' : 'default',
        label: res.label || 'Downloads',
        fullPath: res.path,
        isCustom: Boolean(res.isCustom),
        canChange: true,
      };
    } catch {
      return null;
    }
  }
  return null;
}

export async function resetNativeSaveLocation(): Promise<SaveLocationInfo | null> {
  const androidBridge = getAndroidFileBridge();
  if (androidBridge?.resetSaveLocation) {
    try {
      return parseAndroidLocationJson(androidBridge.resetSaveLocation());
    } catch {
      return null;
    }
  }
  const electronBridge = getElectronFileBridge();
  if (electronBridge?.resetSaveLocation) {
    try {
      const res = await electronBridge.resetSaveLocation();
      return {
        mode: 'default',
        label: res.label || 'Downloads',
        fullPath: res.path,
        isCustom: false,
        canChange: true,
      };
    } catch {
      return null;
    }
  }
  return null;
}

export async function openNativeSavedFile(
  record: SavedFileRecord
): Promise<{ ok: boolean; revealedOnly?: boolean; missing?: boolean; reason?: string }> {
  const androidBridge = getAndroidFileBridge();
  if (record.androidUri && androidBridge?.openSavedFile) {
    try {
      const raw = androidBridge.openSavedFile(
        record.androidUri,
        sanitizeFilename(record.name),
        record.mime || ''
      );
      const parsed = JSON.parse(raw);
      return {
        ok: Boolean(parsed.ok),
        missing: Boolean(parsed.missing),
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      };
    } catch {
      return { ok: false, reason: 'Could not open file on device' };
    }
  }
  const electronBridge = getElectronFileBridge();
  if (record.electronSavedId && electronBridge?.openSavedFile) {
    try {
      return await electronBridge.openSavedFile(record.electronSavedId);
    } catch {
      return { ok: false, reason: 'Could not open file on desktop' };
    }
  }
  return { ok: false, reason: 'Device viewer unavailable' };
}

export async function revealNativeSavedFile(
  record: SavedFileRecord
): Promise<{ ok: boolean; missing?: boolean; reason?: string }> {
  const electronBridge = getElectronFileBridge();
  if (record.electronSavedId && electronBridge?.revealSavedFile) {
    try {
      return await electronBridge.revealSavedFile(record.electronSavedId);
    } catch {
      return { ok: false, reason: 'Could not open folder' };
    }
  }
  return { ok: false, reason: 'Folder reveal unavailable' };
}

export function hasNativeFileOpenSupport(record?: SavedFileRecord | null): boolean {
  if (!record) return false;
  if (record.androidUri && getAndroidFileBridge()?.openSavedFile) return true;
  if (record.electronSavedId && getElectronFileBridge()?.openSavedFile) return true;
  return false;
}

export function hasNativeRevealSupport(record?: SavedFileRecord | null): boolean {
  if (!record) return false;
  return Boolean(record.electronSavedId && getElectronFileBridge()?.revealSavedFile);
}

function bytesToBase64(bytes: Uint8Array): string {
  const SLICE = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += SLICE) {
    const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
    binary += String.fromCharCode.apply(null, Array.from(sub));
  }
  return btoa(binary);
}

export interface P2pFileManagerCallbacks {
  sendSignal: (targetDeviceId: string, transferId: string, signal: RtcSignalPayload) => void;
  sendRequest: (targetDeviceId: string, fileId: string, transferId: string) => void;
  getE2eeSecret: () => { enabled: boolean; key: string };
  onProgress: (progress: FileTransferProgress) => void;
  onFileSaved?: (record: SavedFileRecord) => void;
  onNotify?: (message: string, tone: 'success' | 'info') => void;
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection !== 'undefined';
}

export function sanitizeFilename(raw: string): string {
  const base = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim();
  const safe = base.slice(0, 140);
  return safe || 'shared-file.bin';
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${formatFileSize(bps)}/s`;
}

function generateTransferId(): string {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(8);
    window.crypto.getRandomValues(bytes);
    return (
      'tx-' +
      Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
    );
  }
  return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function triggerSafeBlobDownload(chunks: Uint8Array[], fileName: string) {
  // Always use application/octet-stream to prevent inline script execution (HTML/SVG)
  const blob = new Blob(chunks as BlobPart[], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFilename(fileName);
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Keep blob URL alive briefly so mobile browsers / WebViews finish saving
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }, 60_000);
}

export class P2pFileManager {
  private localFiles = new Map<string, File>();
  private nativeLocalFiles = new Map<string, NativeSharedFileRef>();
  private sessions = new Map<string, ActiveSession>();
  private callbacks: P2pFileManagerCallbacks;

  constructor(callbacks: P2pFileManagerCallbacks) {
    this.callbacks = callbacks;
  }

  public updateCallbacks(callbacks: P2pFileManagerCallbacks) {
    this.callbacks = callbacks;
  }

  public registerLocalFile(fileId: string, file: File) {
    this.localFiles.set(fileId, file);
  }

  public registerNativeLocalFile(fileId: string, ref: NativeSharedFileRef) {
    this.nativeLocalFiles.set(fileId, ref);
  }

  public unregisterLocalFile(fileId: string) {
    this.localFiles.delete(fileId);
    this.nativeLocalFiles.delete(fileId);
    for (const [txId, sess] of this.sessions.entries()) {
      if (sess.fileId === fileId && sess.direction === 'send' && !sess.finished) {
        this.cancelTransfer(txId);
      }
    }
  }

  public getLocalFile(fileId: string): File | undefined {
    return this.localFiles.get(fileId);
  }

  public getNativeLocalFile(fileId: string): NativeSharedFileRef | undefined {
    return this.nativeLocalFiles.get(fileId);
  }

  public hasLocalFile(fileId: string): boolean {
    return this.localFiles.has(fileId) || this.nativeLocalFiles.has(fileId);
  }

  // Receiver calls this when clicking "Download" on a remote peer's offered file
  public async requestDownload(
    fileId: string,
    fileName: string,
    fileSize: number,
    senderDeviceId: string,
    fileMime = 'application/octet-stream'
  ): Promise<string | null> {
    if (!isWebRtcSupported()) {
      this.callbacks.onNotify?.('Peer-to-peer transfers are unsupported in this browser', 'info');
      return null;
    }

    const safeName = sanitizeFilename(fileName);
    const previewKind = inferPreviewKind(fileMime, safeName);
    const safePreviewMime = getSafePreviewMime(fileMime, safeName);
    const shouldKeepPreviewInRam =
      (previewKind === 'image' ||
        previewKind === 'video' ||
        previewKind === 'audio' ||
        previewKind === 'text') &&
      fileSize >= 0 &&
      fileSize <= MAX_IN_APP_PREVIEW_BYTES;
    const transferId = generateTransferId();

    // Direct-to-disk streaming on Android APK (MediaStore / custom SAF folder),
    // Electron desktop (configured Downloads folder), or large browser files (>150 MB)
    const androidBridge = getAndroidFileBridge();
    const electronBridge = !androidBridge ? getElectronFileBridge() : null;
    let androidSaveToken: string | undefined = undefined;
    let electronSaveToken: string | undefined = undefined;
    let writableStream: any = undefined;
    let targetLocationLabel = 'Downloads';

    if (androidBridge) {
      try {
        const token =
          typeof androidBridge.beginSaveWithMime === 'function'
            ? androidBridge.beginSaveWithMime(safeName, safePreviewMime)
            : androidBridge.beginSave(safeName);
        if (token) {
          androidSaveToken = token;
        }
      } catch {
        androidSaveToken = undefined;
      }
    } else if (electronBridge?.beginFileSave) {
      try {
        const started = await electronBridge.beginFileSave(safeName);
        if (started?.ok && started.token) {
          electronSaveToken = started.token;
          if (started.folderLabel) targetLocationLabel = started.folderLabel;
        }
      } catch {
        electronSaveToken = undefined;
      }
    } else if (
      fileSize >= DISK_STREAM_THRESHOLD &&
      typeof (window as any).showSaveFilePicker === 'function'
    ) {
      try {
        const handle = await (window as any).showSaveFilePicker({
          suggestedName: safeName,
        });
        writableStream = await handle.createWritable();
        targetLocationLabel = 'Chosen folder';
      } catch (err: any) {
        if (err?.name === 'AbortError') return null; // user canceled save dialog
        writableStream = undefined;
      }
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const session: ActiveSession = {
      transferId,
      fileId,
      peerDeviceId: senderDeviceId,
      direction: 'receive',
      pc,
      dc: null,
      pendingIce: [],
      remoteDescSet: false,
      canceled: false,
      finished: false,
      timeoutId: null,
      writableStream,
      androidSaveToken,
      electronSaveToken,
    };
    this.sessions.set(transferId, session);

    const emit = (patch: Partial<FileTransferProgress>) => {
      this.callbacks.onProgress({
        transferId,
        fileId,
        direction: 'receive',
        status: 'connecting',
        transferredBytes: 0,
        totalBytes: fileSize,
        percent: 0,
        speedBps: 0,
        ...patch,
      });
    };

    emit({ status: 'connecting' });

    let expectedBytes = fileSize;
    let receivedBytes = 0;
    let isEncrypted = false;
    let aesKey: CryptoKey | null = null;
    let startTime = Date.now();
    let lastEmit = 0;
    const memoryChunks: Uint8Array[] = [];
    const previewChunks: Uint8Array[] = [];
    let previewBytes = 0;
    let chain = Promise.resolve();

    const triggerWsFallback = () => {
      if (session.wsRelayMode || session.canceled || session.finished) return;
      if (session.dc && session.dc.readyState === 'open') return;
      session.wsRelayMode = true;
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
      }
      try {
        pc.onicecandidate = null;
        pc.onconnectionstatechange = null;
        pc.ondatachannel = null;
        pc.close();
      } catch {}
      startTime = Date.now();
      emit({ status: 'connecting' });
      this.callbacks.sendSignal(senderDeviceId, transferId, { kind: 'ws-fallback' });
      session.timeoutId = setTimeout(() => {
        if (!session.finished && !session.canceled && receivedBytes === 0) {
          this.failSession(session, 'Transfer timed out — check connection');
        }
      }, 20000);
    };

    session.timeoutId = setTimeout(() => {
      if (!session.finished && !session.canceled && (!session.dc || session.dc.readyState !== 'open')) {
        triggerWsFallback();
      }
    }, WS_FALLBACK_DELAY_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.canceled && !session.finished && !session.wsRelayMode) {
        this.callbacks.sendSignal(senderDeviceId, transferId, {
          kind: 'ice',
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (session.canceled || session.finished || session.wsRelayMode) return;
      if (pc.connectionState === 'failed') {
        triggerWsFallback();
      } else if (pc.connectionState === 'disconnected') {
        // Give ICE 4s to recover transiently before failing
        setTimeout(() => {
          if (!session.canceled && !session.finished && !session.wsRelayMode && pc.connectionState !== 'connected') {
            if (receivedBytes === 0) {
              triggerWsFallback();
            } else {
              this.failSession(session, 'Peer disconnected');
            }
          }
        }, 4000);
      }
    };

    const processIncomingPayload = (payload: string | ArrayBuffer | Blob) => {
      if (session.canceled || session.finished) return;

      chain = chain.then(async () => {
        if (session.canceled || session.finished) return;

        if (typeof payload === 'string') {
            try {
              const ctrl = JSON.parse(payload);
              if (ctrl.kind === 'meta') {
                if (Number.isFinite(ctrl.totalBytes) && ctrl.totalBytes >= 0) {
                  expectedBytes = ctrl.totalBytes;
                }
                isEncrypted = Boolean(ctrl.encrypted);
                if (isEncrypted) {
                  const { key } = this.callbacks.getE2eeSecret();
                  const prepared = await prepareBinaryAesKey(key, ctrl.salt);
                  if (!prepared) {
                    this.failSession(session, 'Missing or wrong E2EE key');
                    return;
                  }
                  aesKey = prepared.key;
                }
                if (expectedBytes === 0) {
                  // Empty 0-byte file completes immediately on 'done'
                  return;
                }
              } else if (ctrl.kind === 'done') {
                if (receivedBytes !== expectedBytes) {
                  this.failSession(session, 'Incomplete transfer');
                  return;
                }
                session.finished = true;
                let finalLocationLabel = targetLocationLabel;
                let finalFileName = safeName;
                let androidUri: string | undefined;
                let electronSavedId: string | undefined;
                let previewObjectUrl: string | undefined;

                if (session.androidSaveToken && androidBridge) {
                  const tok = session.androidSaveToken;
                  session.androidSaveToken = undefined;
                  if (typeof androidBridge.finishSaveDetailed === 'function') {
                    let parsed: any = null;
                    try {
                      parsed = JSON.parse(androidBridge.finishSaveDetailed(tok));
                    } catch {
                      parsed = null;
                    }
                    if (!parsed || !parsed.ok) {
                      session.finished = false;
                      this.failSession(session, 'Could not finish saving file on device');
                      return;
                    }
                    if (typeof parsed.uri === 'string' && parsed.uri) androidUri = parsed.uri;
                    if (typeof parsed.label === 'string' && parsed.label) finalLocationLabel = parsed.label;
                    if (typeof parsed.fileName === 'string' && parsed.fileName) finalFileName = parsed.fileName;
                  } else {
                    const ok = androidBridge.finishSave(tok);
                    if (!ok) {
                      session.finished = false;
                      this.failSession(session, 'Could not finish saving file on device');
                      return;
                    }
                    finalLocationLabel = 'Downloads';
                  }
                } else if (session.electronSaveToken && electronBridge?.finishFileSave) {
                  const tok = session.electronSaveToken;
                  session.electronSaveToken = undefined;
                  const res = await electronBridge.finishFileSave(tok);
                  if (!res || !res.ok) {
                    session.finished = false;
                    this.failSession(session, 'Could not finish saving file on desktop');
                    return;
                  }
                  if (res.savedId) electronSavedId = res.savedId;
                  if (res.folderLabel) finalLocationLabel = res.folderLabel;
                  if (res.fileName) finalFileName = res.fileName;
                } else if (session.writableStream) {
                  await session.writableStream.close();
                  session.writableStream = undefined;
                } else {
                  triggerSafeBlobDownload(memoryChunks, safeName);
                  if (shouldKeepPreviewInRam && memoryChunks.length > 0) {
                    const previewBlob = new Blob(memoryChunks as BlobPart[], {
                      type: safePreviewMime,
                    });
                    previewObjectUrl = URL.createObjectURL(previewBlob);
                  }
                  memoryChunks.length = 0;
                }

                if (!previewObjectUrl && shouldKeepPreviewInRam && previewChunks.length > 0) {
                  try {
                    const previewBlob = new Blob(previewChunks as BlobPart[], {
                      type: safePreviewMime,
                    });
                    previewObjectUrl = URL.createObjectURL(previewBlob);
                  } catch {}
                }
                previewChunks.length = 0;

                const savedRecord: SavedFileRecord = {
                  fileId,
                  name: finalFileName,
                  mime: safePreviewMime,
                  size: expectedBytes,
                  savedAt: Date.now(),
                  locationLabel: finalLocationLabel,
                  androidUri,
                  electronSavedId,
                  objectUrl: previewObjectUrl,
                };
                this.callbacks.onFileSaved?.(savedRecord);

                const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
                emit({
                  status: 'done',
                  transferredBytes: expectedBytes,
                  totalBytes: expectedBytes,
                  percent: 100,
                  speedBps: Math.round(expectedBytes / elapsedSec),
                });
                this.callbacks.onNotify?.(
                  `Saved ${finalFileName} to ${finalLocationLabel}`,
                  'success'
                );
                this.cleanupSession(transferId);
              }
            } catch {
              this.failSession(session, 'Invalid transfer header');
            }
            return;
          }

          let rawBuf: ArrayBuffer;
          if (payload instanceof ArrayBuffer) {
            rawBuf = payload;
          } else if (payload instanceof Blob) {
            rawBuf = await payload.arrayBuffer();
          } else {
            return;
          }

          let plainBytes: Uint8Array;
          if (isEncrypted) {
            if (!aesKey) {
              this.failSession(session, 'Missing E2EE key');
              return;
            }
            const dec = await decryptBinaryChunk(rawBuf, aesKey);
            if (!dec) {
              this.failSession(session, 'Decryption failed — check E2EE key');
              return;
            }
            plainBytes = dec;
          } else {
            plainBytes = new Uint8Array(rawBuf);
          }

          receivedBytes += plainBytes.byteLength;
          if (receivedBytes > expectedBytes + CHUNK_SIZE) {
            this.failSession(session, 'Unexpected file size mismatch');
            return;
          }

          if (session.androidSaveToken && androidBridge) {
            const wrote = androidBridge.writeChunk(
              session.androidSaveToken,
              bytesToBase64(plainBytes)
            );
            if (!wrote) {
              session.androidSaveToken = undefined;
              this.failSession(session, 'Could not write file to device storage');
              return;
            }
            if (shouldKeepPreviewInRam && previewBytes + plainBytes.byteLength <= MAX_IN_APP_PREVIEW_BYTES) {
              previewChunks.push(plainBytes);
              previewBytes += plainBytes.byteLength;
            }
          } else if (session.electronSaveToken && electronBridge?.writeFileChunk) {
            const wrote = await electronBridge.writeFileChunk(
              session.electronSaveToken,
              bytesToBase64(plainBytes)
            );
            if (!wrote) {
              session.electronSaveToken = undefined;
              this.failSession(session, 'Could not write file to download folder');
              return;
            }
            if (shouldKeepPreviewInRam && previewBytes + plainBytes.byteLength <= MAX_IN_APP_PREVIEW_BYTES) {
              previewChunks.push(plainBytes);
              previewBytes += plainBytes.byteLength;
            }
          } else if (session.writableStream) {
            await session.writableStream.write(plainBytes);
          } else {
            memoryChunks.push(plainBytes);
          }

          const now = Date.now();
          if (now - lastEmit >= 100 || receivedBytes >= expectedBytes) {
            lastEmit = now;
            const elapsedSec = Math.max((now - startTime) / 1000, 0.05);
            const percent =
              expectedBytes > 0
                ? Math.min(99, Math.round((receivedBytes / expectedBytes) * 100))
                : 100;
            emit({
              status: 'transferring',
              transferredBytes: receivedBytes,
              totalBytes: expectedBytes,
              percent,
              speedBps: Math.round(receivedBytes / elapsedSec),
            });
          }
        });
      };

    session.onWsMeta = (meta) => {
      if (session.canceled || session.finished) return;
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
      }
      startTime = Date.now();
      emit({ status: 'transferring' });
      processIncomingPayload(JSON.stringify({ kind: 'meta', ...meta }));
    };

    session.onWsChunk = (seq, b64) => {
      if (session.canceled || session.finished) return;
      try {
        const buf = base64ToArrayBuffer(b64);
        processIncomingPayload(buf);
        chain = chain.then(() => {
          if (!session.canceled && !session.finished) {
            this.callbacks.sendSignal(senderDeviceId, transferId, { kind: 'ws-ack', seq });
          }
        });
      } catch {
        this.failSession(session, 'Corrupted chunk received');
      }
    };

    session.onWsDone = () => {
      if (session.canceled || session.finished) return;
      processIncomingPayload(JSON.stringify({ kind: 'done' }));
    };

    pc.ondatachannel = (event) => {
      if (session.wsRelayMode) return;
      const dc = event.channel;
      dc.binaryType = 'arraybuffer';
      session.dc = dc;

      dc.onopen = () => {
        if (session.wsRelayMode) {
          try { dc.close(); } catch {}
          return;
        }
        if (session.timeoutId) {
          clearTimeout(session.timeoutId);
          session.timeoutId = null;
        }
        startTime = Date.now();
        emit({ status: 'transferring' });
      };

      dc.onmessage = (msgEvt) => {
        if (session.wsRelayMode) return;
        processIncomingPayload(msgEvt.data);
      };

      dc.onerror = () => {
        if (!session.canceled && !session.finished && !session.wsRelayMode) {
          if (receivedBytes === 0) {
            triggerWsFallback();
          } else {
            this.failSession(session, 'Data channel error');
          }
        }
      };
    };

    // Tell the sender to initiate the WebRTC offer & DataChannel
    this.callbacks.sendRequest(senderDeviceId, fileId, transferId);
    return transferId;
  }

  // Sender handles an incoming file:request from a paired peer
  public async handleIncomingRequest(
    fileId: string,
    transferId: string,
    requesterDeviceId: string
  ) {
    const file = this.localFiles.get(fileId);
    const nativeRef = !file ? this.nativeLocalFiles.get(fileId) : undefined;
    if (!file && !nativeRef) {
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'unavailable',
        reason: 'File is no longer available on sender',
      });
      return;
    }
    const totalFileSize = file ? file.size : nativeRef!.size;

    if (!isWebRtcSupported()) {
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'unavailable',
        reason: 'Sender browser does not support WebRTC',
      });
      return;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('notejotter-file', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_BUFFERED_THRESHOLD;

    const session: ActiveSession = {
      transferId,
      fileId,
      peerDeviceId: requesterDeviceId,
      direction: 'send',
      pc,
      dc,
      pendingIce: [],
      remoteDescSet: false,
      canceled: false,
      finished: false,
      timeoutId: null,
    };
    this.sessions.set(transferId, session);

    const emit = (patch: Partial<FileTransferProgress>) => {
      this.callbacks.onProgress({
        transferId,
        fileId,
        direction: 'send',
        status: 'connecting',
        transferredBytes: 0,
        totalBytes: totalFileSize,
        percent: 0,
        speedBps: 0,
        ...patch,
      });
    };

    emit({ status: 'connecting' });

    session.timeoutId = setTimeout(() => {
      if (!session.finished && !session.canceled && dc.readyState !== 'open') {
        this.failSession(session, 'Could not connect directly to peer');
      }
    }, HANDSHAKE_TIMEOUT_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.canceled && !session.finished) {
        this.callbacks.sendSignal(requesterDeviceId, transferId, {
          kind: 'ice',
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      // Do not fail immediately on ICE failure: receiver will send 'ws-fallback' to stream via encrypted WebSocket
      if (session.canceled || session.finished || session.wsRelayMode) return;
    };

    session.onWsFallback = async () => {
      if (session.wsRelayMode || session.canceled || session.finished) return;
      session.wsRelayMode = true;
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
      }
      try {
        dc.onopen = null;
        dc.close();
      } catch {}
      try {
        pc.onicecandidate = null;
        pc.onconnectionstatechange = null;
        pc.close();
      } catch {}

      try {
        const { enabled, key } = this.callbacks.getE2eeSecret();
        let aesKey: CryptoKey | null = null;
        let salt: string | undefined;
        let encrypted = false;

        if (enabled && key.trim() && isWebCryptoAvailable()) {
          const prepared = await prepareBinaryAesKey(key);
          if (prepared) {
            aesKey = prepared.key;
            salt = prepared.salt;
            encrypted = true;
          }
        }

        this.callbacks.sendSignal(requesterDeviceId, transferId, {
          kind: 'ws-meta',
          totalBytes: totalFileSize,
          encrypted,
          salt,
        });

        let ackedSeq = -1;
        let ackWaiter: (() => void) | null = null;
        session.onWsAck = (seq: number) => {
          if (seq > ackedSeq) ackedSeq = seq;
          if (ackWaiter) {
            const fn = ackWaiter;
            ackWaiter = null;
            fn();
          }
        };

        const waitForAck = (targetSeq: number) =>
          new Promise<boolean>((resolve) => {
            if (ackedSeq >= targetSeq || session.canceled || session.finished) {
              return resolve(!session.canceled && !session.finished);
            }
            const timer = setTimeout(() => {
              ackWaiter = null;
              resolve(false);
            }, 15000);
            const check = () => {
              if (ackedSeq >= targetSeq) {
                clearTimeout(timer);
                resolve(true);
              } else if (session.canceled || session.finished) {
                clearTimeout(timer);
                resolve(false);
              } else {
                ackWaiter = check;
              }
            };
            ackWaiter = check;
          });

        const startTime = Date.now();
        let lastEmit = 0;
        let offset = 0;
        let seq = 0;

        while (offset < totalFileSize) {
          if (session.canceled || session.finished) return;

          // Sliding window of 2 chunks (~96 KB in flight) for smooth speed without saturating WS
          if (seq >= 2 && ackedSeq < seq - 2) {
            const ok = await waitForAck(seq - 1);
            if (!ok) {
              if (!session.canceled && !session.finished) {
                this.failSession(session, 'Transfer stalled — peer did not acknowledge');
              }
              return;
            }
          }

          let plainBuf: ArrayBuffer;
          const chunkLen = Math.min(WS_RELAY_CHUNK_SIZE, totalFileSize - offset);
          if (file) {
            const slice = file.slice(offset, offset + chunkLen);
            plainBuf = await slice.arrayBuffer();
          } else if (nativeRef && nativeRef.kind === 'electron') {
            const electron = getElectronFileBridge();
            const res = await electron?.readSharedFileChunk?.(nativeRef.sharedId, offset, chunkLen);
            if (!res || !res.ok || !res.base64) {
              this.failSession(session, res?.reason || 'File was moved or deleted on PC');
              return;
            }
            plainBuf = base64ToArrayBuffer(res.base64);
          } else if (nativeRef && nativeRef.kind === 'android') {
            const android = getAndroidFileBridge();
            const raw = android?.readSharedChunk?.(nativeRef.sharedId, offset, chunkLen);
            const res = raw ? JSON.parse(raw) : null;
            if (!res || !res.ok || !res.base64) {
              this.failSession(session, res?.reason || 'File was moved or deleted on Android');
              return;
            }
            plainBuf = base64ToArrayBuffer(res.base64);
          } else {
            this.failSession(session, 'File source unavailable');
            return;
          }

          if (plainBuf.byteLength === 0) break;
          const wireBuf = aesKey ? await encryptBinaryChunk(plainBuf, aesKey) : plainBuf;
          if (session.canceled || session.finished) return;

          this.callbacks.sendSignal(requesterDeviceId, transferId, {
            kind: 'ws-chunk',
            seq,
            b64: bytesToBase64(new Uint8Array(wireBuf)),
          });

          seq += 1;
          offset += plainBuf.byteLength;
          const now = Date.now();
          if (now - lastEmit >= 120 || offset >= totalFileSize) {
            lastEmit = now;
            const elapsedSec = Math.max((now - startTime) / 1000, 0.05);
            emit({
              status: 'transferring',
              transferredBytes: offset,
              totalBytes: totalFileSize,
              percent: totalFileSize > 0 ? Math.min(99, Math.round((offset / totalFileSize) * 100)) : 100,
              speedBps: Math.round(offset / elapsedSec),
            });
          }
        }

        if (seq > 0 && ackedSeq < seq - 1) {
          await waitForAck(seq - 1);
        }
        if (session.canceled || session.finished) return;

        this.callbacks.sendSignal(requesterDeviceId, transferId, { kind: 'ws-done' });
        session.finished = true;
        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
        emit({
          status: 'done',
          transferredBytes: totalFileSize,
          totalBytes: totalFileSize,
          percent: 100,
          speedBps: Math.round(totalFileSize / elapsedSec),
        });
        this.cleanupSession(transferId);
      } catch (err: any) {
        if (!session.canceled && !session.finished) {
          this.failSession(session, err?.message || 'Encrypted relay transfer failed');
        }
      }
    };

    dc.onopen = async () => {
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = null;
      }

      try {
        const { enabled, key } = this.callbacks.getE2eeSecret();
        let aesKey: CryptoKey | null = null;
        let salt: string | undefined;
        let encrypted = false;

        if (enabled && key.trim() && isWebCryptoAvailable()) {
          const prepared = await prepareBinaryAesKey(key);
          if (prepared) {
            aesKey = prepared.key;
            salt = prepared.salt;
            encrypted = true;
          }
        }

        dc.send(
          JSON.stringify({
            kind: 'meta',
            totalBytes: totalFileSize,
            encrypted,
            salt,
          })
        );

        const startTime = Date.now();
        let lastEmit = 0;
        let offset = 0;

        while (offset < totalFileSize) {
          if (session.canceled || dc.readyState !== 'open') return;

          if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
            await new Promise<void>((resolve) => {
              const onLow = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                dc.removeEventListener('close', onClose);
                resolve();
              };
              const onClose = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                dc.removeEventListener('close', onClose);
                resolve();
              };
              dc.addEventListener('bufferedamountlow', onLow);
              dc.addEventListener('close', onClose);
            });
          }

          if (session.canceled || dc.readyState !== 'open') return;

          let plainBuf: ArrayBuffer;
          const chunkLen = Math.min(CHUNK_SIZE, totalFileSize - offset);
          if (file) {
            const slice = file.slice(offset, offset + chunkLen);
            plainBuf = await slice.arrayBuffer();
          } else if (nativeRef && nativeRef.kind === 'electron') {
            const electron = getElectronFileBridge();
            const res = await electron?.readSharedFileChunk?.(nativeRef.sharedId, offset, chunkLen);
            if (!res || !res.ok || !res.base64) {
              this.failSession(session, res?.reason || 'File was moved or deleted on PC');
              return;
            }
            plainBuf = base64ToArrayBuffer(res.base64);
          } else if (nativeRef && nativeRef.kind === 'android') {
            const android = getAndroidFileBridge();
            const raw = android?.readSharedChunk?.(nativeRef.sharedId, offset, chunkLen);
            const res = raw ? JSON.parse(raw) : null;
            if (!res || !res.ok || !res.base64) {
              this.failSession(session, res?.reason || 'File was moved or deleted on Android');
              return;
            }
            plainBuf = base64ToArrayBuffer(res.base64);
          } else {
            this.failSession(session, 'File source unavailable');
            return;
          }

          if (plainBuf.byteLength === 0) break;
          const wireBuf = aesKey ? await encryptBinaryChunk(plainBuf, aesKey) : plainBuf;

          if (session.canceled || dc.readyState !== 'open') return;
          dc.send(wireBuf);

          offset += plainBuf.byteLength;
          const now = Date.now();
          if (now - lastEmit >= 100 || offset >= totalFileSize) {
            lastEmit = now;
            const elapsedSec = Math.max((now - startTime) / 1000, 0.05);
            emit({
              status: 'transferring',
              transferredBytes: offset,
              totalBytes: totalFileSize,
              percent: totalFileSize > 0 ? Math.min(99, Math.round((offset / totalFileSize) * 100)) : 100,
              speedBps: Math.round(offset / elapsedSec),
            });
          }
        }

        // Wait briefly for buffered bytes to flush before sending completion signal
        if (dc.bufferedAmount > LOW_BUFFERED_THRESHOLD && dc.readyState === 'open') {
          await new Promise<void>((resolve) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
            setTimeout(resolve, 2500);
          });
        }

        if (session.canceled || dc.readyState !== 'open') return;
        dc.send(JSON.stringify({ kind: 'done' }));
        session.finished = true;

        const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.05);
        emit({
          status: 'done',
          transferredBytes: totalFileSize,
          totalBytes: totalFileSize,
          percent: 100,
          speedBps: Math.round(totalFileSize / elapsedSec),
        });

        // Give receiver a moment to finish draining the 'done' packet before closing
        setTimeout(() => this.cleanupSession(transferId), 1500);
      } catch {
        if (!session.canceled && !session.finished) {
          this.failSession(session, 'Failed reading file');
        }
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.callbacks.sendSignal(requesterDeviceId, transferId, {
        kind: 'offer',
        sdp: offer,
      });
    } catch {
      this.failSession(session, 'Could not start P2P offer');
    }
  }

  public async handleIncomingSignal(
    transferId: string,
    fromDeviceId: string,
    signal: RtcSignalPayload
  ) {
    const session = this.sessions.get(transferId);
    if (!session || session.peerDeviceId !== fromDeviceId) return;

    if (signal.kind === 'cancel') {
      session.canceled = true;
      this.callbacks.onProgress({
        transferId,
        fileId: session.fileId,
        direction: session.direction,
        status: 'canceled',
        transferredBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
      });
      this.cleanupSession(transferId);
      return;
    }

    if (signal.kind === 'unavailable') {
      this.failSession(session, signal.reason || 'File unavailable on sender');
      return;
    }

    if (signal.kind === 'ws-fallback' && session.direction === 'send') {
      session.onWsFallback?.();
      return;
    }
    if (signal.kind === 'ws-meta' && session.direction === 'receive') {
      session.onWsMeta?.(signal);
      return;
    }
    if (signal.kind === 'ws-chunk' && session.direction === 'receive') {
      session.onWsChunk?.(signal.seq, signal.b64);
      return;
    }
    if (signal.kind === 'ws-ack' && session.direction === 'send') {
      session.onWsAck?.(signal.seq);
      return;
    }
    if (signal.kind === 'ws-done' && session.direction === 'receive') {
      session.onWsDone?.();
      return;
    }

    if (session.wsRelayMode) return;

    try {
      if (signal.kind === 'offer' && session.direction === 'receive') {
        await session.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        session.remoteDescSet = true;
        await this.flushPendingIce(session);
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        this.callbacks.sendSignal(fromDeviceId, transferId, {
          kind: 'answer',
          sdp: answer,
        });
      } else if (signal.kind === 'answer' && session.direction === 'send') {
        await session.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        session.remoteDescSet = true;
        await this.flushPendingIce(session);
      } else if (signal.kind === 'ice') {
        if (session.remoteDescSet) {
          await session.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        } else {
          session.pendingIce.push(signal.candidate);
        }
      }
    } catch {
      if (!session.canceled && !session.finished) {
        this.failSession(session, 'WebRTC signaling failed');
      }
    }
  }

  private async flushPendingIce(session: ActiveSession) {
    while (session.pendingIce.length > 0) {
      const candidate = session.pendingIce.shift();
      if (!candidate) continue;
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  }

  public cancelTransfer(transferId: string) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    session.canceled = true;
    try {
      this.callbacks.sendSignal(session.peerDeviceId, transferId, { kind: 'cancel' });
    } catch {}
    this.callbacks.onProgress({
      transferId,
      fileId: session.fileId,
      direction: session.direction,
      status: 'canceled',
      transferredBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
    });
    this.cleanupSession(transferId);
  }

  private failSession(session: ActiveSession, reason: string) {
    if (session.finished || session.canceled) return;
    session.finished = true;
    this.callbacks.onProgress({
      transferId: session.transferId,
      fileId: session.fileId,
      direction: session.direction,
      status: 'error',
      transferredBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      error: reason,
    });
    this.cleanupSession(session.transferId);
  }

  private cleanupSession(transferId: string) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    this.sessions.delete(transferId);
    if (session.timeoutId) {
      clearTimeout(session.timeoutId);
      session.timeoutId = null;
    }
    if (session.androidSaveToken) {
      const bridge = getAndroidFileBridge();
      try {
        bridge?.abortSave(session.androidSaveToken);
      } catch {}
      session.androidSaveToken = undefined;
    }
    if (session.electronSaveToken) {
      const eBridge = getElectronFileBridge();
      try {
        eBridge?.abortFileSave?.(session.electronSaveToken);
      } catch {}
      session.electronSaveToken = undefined;
    }
    if (session.writableStream) {
      try {
        session.writableStream.abort();
      } catch {}
      session.writableStream = undefined;
    }
    if (session.dc) {
      try {
        session.dc.onopen = null;
        session.dc.onmessage = null;
        session.dc.onerror = null;
        session.dc.close();
      } catch {}
    }
    try {
      session.pc.onicecandidate = null;
      session.pc.onconnectionstatechange = null;
      session.pc.ondatachannel = null;
      session.pc.close();
    } catch {}
  }

  public destroyAllTransfers() {
    for (const txId of Array.from(this.sessions.keys())) {
      this.cleanupSession(txId);
    }
  }

  public clearAll() {
    this.destroyAllTransfers();
    this.localFiles.clear();
  }
}
