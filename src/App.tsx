import React, { useState, useEffect, useRef, useCallback } from 'react';
import { 
  getDeviceInfo, 
  getStoredDeviceId, 
  playSyncChime, 
  playPingChime, 
  triggerHaptic 
} from './utils/device';
import {
  generateE2eeKey,
  encryptText,
  decryptText,
  isEncryptedPayload,
  isWebCryptoAvailable,
  extractKeyFromUrl,
  extractKeyFromCurrentWindow,
} from './utils/crypto';
import {
  NoteState,
  ClipItem,
  ConnectedDevice,
  StickyColor,
  SharedFileOffer,
  FileTransferProgress,
  ConnectionFeedback,
  SavedFileRecord,
} from './types';
import {
  P2pFileManager,
  getSafePreviewMime,
  hasNativeFileOpenSupport,
  hasNativeSharePicker,
  inferPreviewKind,
  isWebRtcSupported,
  listNativeSharedFiles,
  openNativeSavedFile,
  openNativeSharedFile,
  pickNativeShareFiles,
  removeNativeSharedFile,
  revealNativeSavedFile,
  sanitizeFilename,
} from './utils/p2pFiles';
import { AndroidApp } from './platforms/AndroidApp';
import { WindowsApp } from './platforms/WindowsApp';
import { LanDirectModal } from './components/LanDirectModal';
import { QrScannerModal } from './components/QrScannerModal';
import { OcrScannerModal } from './components/OcrScannerModal';
import { PermissionsModal } from './components/PermissionsModal';
import { PrivacyPolicyModal } from './components/PrivacyPolicyModal';
import { UpdateModal } from './components/UpdateModal';
import { PinModal } from './components/PinModal';
import { TroubleshootModal } from './components/TroubleshootModal';
import { FilePreviewModal } from './components/FilePreviewModal';
import {
  ThemeColorId,
  ThemeStyleId,
  loadSavedThemeColor,
  loadSavedThemeStyle,
  resolveTheme,
  saveThemeSelection,
} from './utils/themes';
import {
  IS_PLAY_STORE_BUILD,
  UpdateCheckResult,
  UpdateReleaseInfo,
  checkForGitHubUpdate,
  clearSkippedVersion,
  getBuildAppVersion,
  getConfiguredGitHubRepo,
  getSkippedVersion,
  setSkippedVersion,
} from './utils/updater';
import { Bell, CheckCircle2, Loader2, QrCode } from 'lucide-react';

const DEFAULT_CLOUD_RELAY_URL = ((import.meta as any).env?.VITE_CLOUD_RELAY_URL || '')
  .trim()
  .replace(/\/+$/, '');

const SAVED_FILES_STORAGE_KEY = 'notejotter_saved_files';
const FILE_HISTORY_STORAGE_KEY = 'notejotter_file_history';
const MAX_STORED_SAVED_FILES = 80;
const MAX_FILE_HISTORY = 100;

function loadPersistedFileHistory(): SharedFileOffer[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(FILE_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((f: any) => f && typeof f.id === 'string' && typeof f.name === 'string')
      .slice(0, MAX_FILE_HISTORY)
      .map((f: any) => ({
        id: f.id,
        name: f.name,
        size: Number(f.size || 0),
        mime: typeof f.mime === 'string' ? f.mime : 'application/octet-stream',
        senderDeviceId: typeof f.senderDeviceId === 'string' ? f.senderDeviceId : '',
        senderDeviceName: typeof f.senderDeviceName === 'string' ? f.senderDeviceName : 'Paired device',
        createdAt: Number(f.createdAt || Date.now()),
        encrypted: Boolean(f.encrypted),
        isLocal: Boolean(f.isLocal),
        noteId: typeof f.noteId === 'string' ? f.noteId : undefined,
        localSourceId: typeof f.localSourceId === 'string' ? f.localSourceId : undefined,
        localSourceKind:
          f.localSourceKind === 'electron' || f.localSourceKind === 'android' || f.localSourceKind === 'memory'
            ? f.localSourceKind
            : undefined,
      }));
  } catch {
    return [];
  }
}

function persistFileHistory(items: SharedFileOffer[]) {
  if (typeof window === 'undefined') return;
  try {
    const trimmed = items
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, MAX_FILE_HISTORY)
      .map(({ isOffline: _omit, ...rest }) => rest);
    safeStorageSet(FILE_HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {}
}

function loadPersistedSavedFiles(): Record<string, SavedFileRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(SAVED_FILES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, SavedFileRecord> = {};
    for (const [id, rec] of Object.entries<any>(parsed)) {
      if (rec && typeof rec.fileId === 'string' && typeof rec.name === 'string') {
        out[id] = {
          fileId: rec.fileId,
          name: rec.name,
          mime: typeof rec.mime === 'string' ? rec.mime : 'application/octet-stream',
          size: Number(rec.size || 0),
          savedAt: Number(rec.savedAt || Date.now()),
          locationLabel: typeof rec.locationLabel === 'string' ? rec.locationLabel : 'Downloads',
          androidUri: typeof rec.androidUri === 'string' ? rec.androidUri : undefined,
          electronSavedId: typeof rec.electronSavedId === 'string' ? rec.electronSavedId : undefined,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistSavedFiles(records: Record<string, SavedFileRecord>) {
  try {
    const sorted = Object.values(records)
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      .slice(0, MAX_STORED_SAVED_FILES);
    const serializable: Record<string, Omit<SavedFileRecord, 'objectUrl'>> = {};
    for (const rec of sorted) {
      serializable[rec.fileId] = {
        fileId: rec.fileId,
        name: rec.name,
        mime: rec.mime,
        size: rec.size,
        savedAt: rec.savedAt,
        locationLabel: rec.locationLabel,
        androidUri: rec.androidUri,
        electronSavedId: rec.electronSavedId,
      };
    }
    safeStorageSet(SAVED_FILES_STORAGE_KEY, JSON.stringify(serializable));
  } catch {}
}

function buildWebSocketUrl(rawHost: string, port: number): string {
  const trimmed = (rawHost || '').trim();
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
    return trimmed;
  }
  if (trimmed.startsWith('https://')) {
    try {
      const u = new URL(trimmed);
      return `wss://${u.host}`;
    } catch {
      return `wss://${trimmed.slice('https://'.length)}`;
    }
  }
  if (trimmed.startsWith('http://')) {
    try {
      const u = new URL(trimmed);
      return `ws://${u.host}`;
    } catch {
      return `ws://${trimmed.slice('http://'.length)}`;
    }
  }
  const hostOnly = trimmed && trimmed !== 'localhost' ? trimmed : '127.0.0.1';
  if (hostOnly.includes(':')) {
    return `ws://${hostOnly}`;
  }
  if (port === 443) {
    return `wss://${hostOnly}`;
  }
  return `ws://${hostOnly}:${port || 8432}`;
}

function generateSecurePinBrowser(): string {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const arr = new Uint32Array(1);
    window.crypto.getRandomValues(arr);
    return String(1000 + (arr[0] % 9000));
  }
  return String(Math.floor(1000 + Math.random() * 9000));
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars (power of 2, no modulo bias)

function sanitizeRoomId(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
}

function generateSecureRoomId(length = 8): string {
  const bytes = new Uint8Array(length);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_ALPHABET[bytes[i] & 31];
  }
  return out;
}

function isHostedHttpsBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  const isElectronEnv = Boolean((window as any).electronAPI) || /Electron/i.test(navigator.userAgent);
  const isCapacitorEnv = Boolean((window as any).Capacitor?.isNativePlatform?.() || (window as any).Capacitor);
  if (isElectronEnv || isCapacitorEnv) return false;
  return (
    window.location.protocol === 'https:' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  );
}

// Safe localStorage wrapper to prevent QuotaExceededError in mobile webviews
function safeStorageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (err: any) {
    if (err?.name === 'QuotaExceededError' || err?.code === 22) {
      console.warn('[ClipSync] LocalStorage quota exceeded, clearing older history clips...');
      try {
        const hist = localStorage.getItem('clipsync_history');
        if (hist) {
          const parsed = JSON.parse(hist);
          if (Array.isArray(parsed) && parsed.length > 5) {
            localStorage.setItem('clipsync_history', JSON.stringify(parsed.slice(0, 5)));
          }
        }
        localStorage.setItem(key, value);
      } catch {
        // Ignore fallback errors
      }
    }
  }
}

export default function App() {
  const [deviceInfo] = useState(() => getDeviceInfo());
  const [deviceId] = useState(() => getStoredDeviceId());

  // Strict, permanent platform separation:
  // 1. Electron .exe app is 100% desktop view ('windows') ALWAYS. Resizing sticky note never flips to mobile!
  // 2. Android APK (Capacitor or native Android UA) is 100% mobile view ('android') ALWAYS. Never switches to windows!
  // 3. Web browser preview allows explicit override with ?platform=windows or ?platform=android, defaulting by device UA / screen width.
  const [currentPlatform] = useState<'windows' | 'android'>(() => {
    if (typeof window === 'undefined') return 'windows';

    const params = new URLSearchParams(window.location.search);
    const platformParam = params.get('platform')?.toLowerCase();
    if (platformParam === 'windows' || platformParam === 'desktop') return 'windows';
    if (platformParam === 'android' || platformParam === 'mobile') return 'android';

    // Electron check (window.electronAPI or userAgent)
    const isElectronEnv = Boolean((window as any).electronAPI) || /Electron/i.test(navigator.userAgent);
    if (isElectronEnv) return 'windows';

    // Native Android / Capacitor check
    const isCapacitor = Boolean((window as any).Capacitor?.isNativePlatform?.() || (window as any).Capacitor);
    const isAndroid = /Android/i.test(navigator.userAgent);
    if (isCapacitor || isAndroid) return 'android';

    // Standard web browser fallback
    return /iPhone|iPad|Mobile/i.test(navigator.userAgent) || window.innerWidth < 768 ? 'android' : 'windows';
  });

  const isMobile = currentPlatform === 'android';

  // Local Area Network (LAN) IP & Port (or HTTPS origin when hosted on the web)
  const [lanIp, setLanIp] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlHost = params.get('host');
      if (urlHost) return urlHost;
      if (isHostedHttpsBrowser()) {
        if (params.has('room')) {
          safeStorageSet('clipsync_lan_ip', window.location.hostname);
          safeStorageSet(
            'clipsync_lan_port',
            String(window.location.port ? parseInt(window.location.port, 10) : 443)
          );
        }
        return window.location.hostname;
      }
      const saved = localStorage.getItem('clipsync_lan_ip');
      if (saved) return saved;
      return window.location.hostname === 'localhost' ? '127.0.0.1' : window.location.hostname;
    }
    return '127.0.0.1';
  });

  const [lanPort, setLanPort] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlPort = params.get('port');
      if (urlPort) {
        const parsed = parseInt(urlPort, 10);
        if (!isNaN(parsed) && !(isHostedHttpsBrowser() && parsed === 8432)) return parsed;
      }
      if (isHostedHttpsBrowser()) {
        return window.location.port ? parseInt(window.location.port, 10) : 443;
      }
      const saved = localStorage.getItem('clipsync_lan_port');
      if (saved) return parseInt(saved, 10);
      if (window.location.port && window.location.port !== '3000') {
        return parseInt(window.location.port, 10);
      }
    }
    return 8432;
  });

  // Pairing Security PIN (4-digit numeric code to protect against unauthorized devices)
  const [pin, setPin] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlPin = params.get('pin');
      if (urlPin) {
        safeStorageSet('clipsync_pin', urlPin.trim());
        return urlPin.trim();
      }
      const saved = localStorage.getItem('clipsync_pin');
      if (saved) return saved;
      if (isHostedHttpsBrowser()) {
        const freshPin = generateSecurePinBrowser();
        safeStorageSet('clipsync_pin', freshPin);
        return freshPin;
      }
    }
    return '4819';
  });

  // End-to-End Encryption (AES-256-GCM) key — stays strictly on paired devices
  const [e2eeKey, setE2eeKey] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    const urlKey = extractKeyFromCurrentWindow();
    if (urlKey) {
      safeStorageSet('clipsync_e2ee_key', urlKey);
      return urlKey;
    }
    const saved = localStorage.getItem('clipsync_e2ee_key');
    if (saved) return saved;
    if (currentPlatform === 'windows' && isWebCryptoAvailable()) {
      try {
        const fresh = generateE2eeKey();
        safeStorageSet('clipsync_e2ee_key', fresh);
        return fresh;
      } catch {
        return '';
      }
    }
    return '';
  });

  const [e2eeEnabled, setE2eeEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (!isWebCryptoAvailable()) return false;
    const urlKey = extractKeyFromCurrentWindow();
    if (urlKey) {
      safeStorageSet('clipsync_e2ee_enabled', 'true');
      return true;
    }
    const savedPref = localStorage.getItem('clipsync_e2ee_enabled');
    if (savedPref === 'false') return false;
    if (savedPref === 'true') return true;
    return currentPlatform === 'windows';
  });

  // Windows-to-Windows Client Mode: when set, Electron connects to another PC's LAN/relay server
  const [remotePcTarget, setRemotePcTarget] = useState<{ host: string; port: number } | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem('clipsync_remote_target');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.host === 'string' && parsed.host.trim()) {
          return { host: parsed.host.trim(), port: Number(parsed.port) || 8432 };
        }
      }
    } catch {}
    return null;
  });

  const [allIps, setAllIps] = useState<Array<{ name: string; ip: string }>>([]);
  const [needsPairing, setNeedsPairing] = useState<boolean>(false);
  const [wsRetryTrigger, setWsRetryTrigger] = useState<number>(0);
  const [isElectron, setIsElectron] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return Boolean((window as any).electronAPI) || /Electron/i.test(navigator.userAgent);
  });

  // Scrub pairing secrets (PIN / #k= key) from browser address bar after capturing
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      let dirty = false;
      if (url.searchParams.has('pin')) {
        url.searchParams.delete('pin');
        dirty = true;
      }
      if (url.searchParams.has('k')) {
        url.searchParams.delete('k');
        dirty = true;
      }
      if (url.hash && url.hash.includes('k=')) {
        url.hash = '';
        dirty = true;
      }
      if (dirty && window.history?.replaceState) {
        window.history.replaceState({}, document.title, url.pathname + url.search);
      }
    } catch {}
  }, []);

  // Workspace Session ID: unique random room on hosted HTTPS web, DEFAULT for local LAN Wi-Fi pairing
  const [sessionId, setSessionId] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const roomParam = params.get('room');
      if (roomParam && roomParam.trim()) {
        const cleaned = sanitizeRoomId(roomParam);
        if (cleaned) {
          safeStorageSet('clipsync_room', cleaned);
          return cleaned;
        }
      }
      const savedRoom = sanitizeRoomId(localStorage.getItem('clipsync_room') || '');
      if (isHostedHttpsBrowser()) {
        if (savedRoom && savedRoom !== 'DEFAULT') {
          return savedRoom;
        }
        const freshRoom = generateSecureRoomId();
        safeStorageSet('clipsync_room', freshRoom);
        return freshRoom;
      }
      // On Android APK or Electron joined to a remote HTTPS server, restore saved custom room
      const savedIp = (localStorage.getItem('clipsync_lan_ip') || '').trim();
      const savedRemote = localStorage.getItem('clipsync_remote_target') || '';
      if (
        savedRoom &&
        savedRoom !== 'DEFAULT' &&
        (/^(https|wss):\/\//i.test(savedIp) || /https?:\/\/|wss?:\/\//i.test(savedRemote))
      ) {
        return savedRoom;
      }
    }
    return 'DEFAULT';
  });

  // Note State with localStorage persistence & versioning
  const [note, setNote] = useState<NoteState>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('clipsync_note');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (e) {
          console.error('Failed to parse saved note:', e);
        }
      }
    }
    return {
      id: 'note-1',
      content: '',
      color: 'yellow',
      fontSize: 'base',
      updatedAt: Date.now(),
      updatedBy: 'NoteJotter',
      rev: 1,
    };
  });

  // History with localStorage persistence
  const [history, setHistory] = useState<ClipItem[]>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('clipsync_history');
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch (e) {
          console.error('Failed to parse saved history:', e);
        }
      }
    }
    return [];
  });

  const [connectedDevices, setConnectedDevices] = useState<ConnectedDevice[]>([]);
  const [remoteTypingDevice, setRemoteTypingDevice] = useState<string | null>(null);

  // Modals & UI States
  const [isConnected, setIsConnected] = useState(false);
  const [isLanModalOpen, setIsLanModalOpen] = useState(false);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isPermissionsOpen, setIsPermissionsOpen] = useState(false);
  const [isPrivacyOpen, setIsPrivacyOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string>(() => getBuildAppVersion());
  const [skippedVersion, setSkippedVersionState] = useState<string>(() => getSkippedVersion());
  const [availableUpdate, setAvailableUpdate] = useState<UpdateReleaseInfo | null>(null);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false);
  const [isPinModalOpen, setIsPinModalOpen] = useState(false);
  const [pinErrorMessage, setPinErrorMessage] = useState<string | null>(null);
  const [isTroubleshootOpen, setIsTroubleshootOpen] = useState(false);
  const [androidHostInfo, setAndroidHostInfo] = useState<{
    ip: string;
    port: number;
    pin: string;
    hostToken: string;
  } | null>(null);
  const androidHostRef = useRef<{
    ip: string;
    port: number;
    pin: string;
    hostToken: string;
  } | null>(null);
  useEffect(() => {
    androidHostRef.current = androidHostInfo;
  }, [androidHostInfo]);
  const hasNativeAndroidHost =
    typeof window !== 'undefined' && typeof (window as any).NoteJotterLan?.startHost === 'function';
  const [themeStyle, setThemeStyle] = useState<ThemeStyleId>(() => loadSavedThemeStyle());
  const [themeColor, setThemeColor] = useState<ThemeColorId>(() => loadSavedThemeColor());
  const [liveTypeEnabled, setLiveTypeEnabled] = useState(false);
  const [isOcrScannerOpen, setIsOcrScannerOpen] = useState(false);
  const [isScanningOcr, setIsScanningOcr] = useState(false);
  const liveTypeEnabledRef = useRef(false);
  const liveTypeBaselineRef = useRef('');
  const liveTypeNoteIdRef = useRef('');
  const lastLiveTypedRevRef = useRef(0);
  const activeTheme = resolveTheme(themeStyle, themeColor);

  const dispatchLiveTypeDelta = useCallback(
    (nextTextRaw: string, incomingRev?: number, incomingNoteId?: string) => {
      const electronAPI = (window as any).electronAPI;
      const nextText = nextTextRaw.replace(/\r\n/g, '\n');
      const cleanNoteId = typeof incomingNoteId === 'string' && incomingNoteId.trim() ? incomingNoteId.trim() : '';

      if (!liveTypeEnabledRef.current || !electronAPI?.sendLiveTypeDelta) {
        liveTypeBaselineRef.current = nextText;
        if (cleanNoteId) liveTypeNoteIdRef.current = cleanNoteId;
        return;
      }
      if (incomingRev && incomingRev === lastLiveTypedRevRef.current) return;

      // Note switch (New Note / Restore from History) → reset baseline silently without deleting in Word
      if (cleanNoteId && liveTypeNoteIdRef.current && cleanNoteId !== liveTypeNoteIdRef.current) {
        liveTypeNoteIdRef.current = cleanNoteId;
        liveTypeBaselineRef.current = nextText;
        if (incomingRev) lastLiveTypedRevRef.current = incomingRev;
        return;
      }
      if (cleanNoteId) liveTypeNoteIdRef.current = cleanNoteId;

      const prevText = liveTypeBaselineRef.current;
      liveTypeBaselineRef.current = nextText;
      if (incomingRev) lastLiveTypedRevRef.current = incomingRev;
      if (prevText === nextText) return;

      // Split by Unicode code points so emojis count as 1 backspace instead of 2
      const prevChars = Array.from(prevText);
      const nextChars = Array.from(nextText);

      let p = 0;
      const minLen = Math.min(prevChars.length, nextChars.length);
      while (p < minLen && prevChars[p] === nextChars[p]) {
        p++;
      }

      let s = 0;
      while (
        s < prevChars.length - p &&
        s < nextChars.length - p &&
        prevChars[prevChars.length - 1 - s] === nextChars[nextChars.length - 1 - s]
      ) {
        s++;
      }

      const deletedCount = prevChars.length - p - s;
      const insertText = nextChars.slice(p, nextChars.length - s).join('');

      if (deletedCount === 0 && !insertText) return;

      // Normal end-of-note typing/deleting/dictation (s === 0) or nearby typo/autocorrect fix (s <= 24)
      if (s <= 24 && deletedCount <= 160) {
        electronAPI.sendLiveTypeDelta({
          leftSteps: s,
          backspaces: deletedCount,
          insertText,
          rightSteps: s,
        });
      }
    },
    []
  );

  const handleChangeTheme = useCallback((nextStyle: ThemeStyleId, nextColor: ThemeColorId) => {
    setThemeStyle(nextStyle);
    setThemeColor(nextColor);
    saveThemeSelection(nextStyle, nextColor);
  }, []);

  useEffect(() => {
    const electronAPI = (window as any).electronAPI;
    if (electronAPI?.isElectron && typeof electronAPI.setThemeOverlay === 'function') {
      if (isTroubleshootOpen) {
        electronAPI.setThemeOverlay({
          color: '#00000000',
          symbolColor: '#f4f4f5',
        });
      } else {
        electronAPI.setThemeOverlay({
          color: '#00000000',
          symbolColor: activeTheme.overlaySymbol,
        });
      }
    }
  }, [activeTheme.overlayBg, activeTheme.overlaySymbol, isTroubleshootOpen]);

  const [soundEnabled] = useState<boolean>(() => {
    return localStorage.getItem('clipsync_sound') !== 'false';
  });
  const [buzzNotification, setBuzzNotification] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<{ message: string; type: 'info' | 'success' } | null>(null);
  const [cloudRelayUrl, setCloudRelayUrl] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const saved = (localStorage.getItem('clipsync_relay_url') || '').trim().replace(/\/+$/, '');
      if (saved && /^https:\/\//i.test(saved)) return saved;
    }
    return DEFAULT_CLOUD_RELAY_URL;
  });
  const [connectionFeedback, setConnectionFeedback] = useState<ConnectionFeedback>(() => ({
    phase: 'idle',
    label: '',
    updatedAt: Date.now(),
  }));

  // References
  const wsRef = useRef<WebSocket | null>(null);
  const textDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const autoSaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastSavedContentRef = useRef<string>(note.content);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastPongRef = useRef<number>(Date.now());
  const typingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const suppressReconnectRef = useRef<boolean>(false);
  const decryptWarnedRef = useRef<boolean>(false);
  const e2eeKeyRef = useRef<string>(e2eeKey);
  const e2eeEnabledRef = useRef<boolean>(e2eeEnabled);
  const remotePcTargetRef = useRef<{ host: string; port: number } | null>(remotePcTarget);
  const pinRef = useRef<string>(pin);
  const electronHostTokenRef = useRef<string>('');
  const e2eeInsecureWarnedRef = useRef<boolean>(false);

  // Direct Peer-to-Peer (WebRTC DataChannel) File Streaming State — zero server storage
  const [sharedFiles, setSharedFiles] = useState<SharedFileOffer[]>([]);
  const [fileHistory, setFileHistory] = useState<SharedFileOffer[]>(() =>
    loadPersistedFileHistory()
  );
  const [fileTransfers, setFileTransfers] = useState<Record<string, FileTransferProgress>>({});
  const [savedFiles, setSavedFiles] = useState<Record<string, SavedFileRecord>>(() =>
    loadPersistedSavedFiles()
  );
  const [previewState, setPreviewState] = useState<{
    file: SharedFileOffer;
    localObjectUrl?: string;
  } | null>(null);
  const p2pManagerRef = useRef<P2pFileManager | null>(null);
  const localOffersRef = useRef<SharedFileOffer[]>([]);
  const lastWireFilesRef = useRef<any[]>([]);
  const savedFilesRef = useRef<Record<string, SavedFileRecord>>(savedFiles);
  const fileHistoryRef = useRef<SharedFileOffer[]>(fileHistory);
  const noteRef = useRef<NoteState>(note);
  const roomScopeRef = useRef<string>('');

  useEffect(() => {
    fileHistoryRef.current = fileHistory;
  }, [fileHistory]);

  useEffect(() => {
    noteRef.current = note;
  }, [note]);

  const mergeFileHistory = useCallback((incoming: SharedFileOffer[]) => {
    if (!incoming || incoming.length === 0) return;
    setFileHistory((prev) => {
      const byId = new Map<string, SharedFileOffer>();
      for (const item of prev) {
        byId.set(item.id, item);
      }
      for (const item of incoming) {
        const existing = byId.get(item.id);
        byId.set(item.id, {
          ...(existing || {}),
          ...item,
          noteId: item.noteId || existing?.noteId,
          localSourceId: item.localSourceId || existing?.localSourceId,
          localSourceKind: item.localSourceKind || existing?.localSourceKind,
          isLocal: item.isLocal ?? existing?.isLocal,
        });
      }
      const next = Array.from(byId.values())
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, MAX_FILE_HISTORY);
      fileHistoryRef.current = next;
      persistFileHistory(next);
      return next;
    });
  }, []);

  useEffect(() => {
    e2eeKeyRef.current = e2eeKey;
    decryptWarnedRef.current = false;
  }, [e2eeKey]);

  useEffect(() => {
    e2eeEnabledRef.current = e2eeEnabled;
  }, [e2eeEnabled]);

  useEffect(() => {
    remotePcTargetRef.current = remotePcTarget;
  }, [remotePcTarget]);

  useEffect(() => {
    pinRef.current = pin;
  }, [pin]);

  useEffect(() => {
    savedFilesRef.current = savedFiles;
  }, [savedFiles]);

  const isE2eeActive = Boolean(e2eeEnabled && e2eeKey.trim() && isWebCryptoAvailable());
  const isInternetRoom =
    isHostedHttpsBrowser() ||
    Boolean(remotePcTarget?.host && /^(https|wss):\/\//i.test(remotePcTarget.host));

  const encryptForWire = useCallback(async (plaintext: string): Promise<string | null> => {
    if (!plaintext) return '';
    if (!e2eeEnabledRef.current || !e2eeKeyRef.current.trim()) {
      return plaintext;
    }
    if (!isWebCryptoAvailable()) {
      if (!e2eeInsecureWarnedRef.current) {
        e2eeInsecureWarnedRef.current = true;
        setStatusToast({
          message: 'E2EE requires HTTPS or native app — sync blocked to avoid plaintext',
          type: 'info',
        });
      }
      return null;
    }
    return encryptText(plaintext, e2eeKeyRef.current);
  }, []);

  const decryptHistoryList = useCallback(
    async (items: ClipItem[]): Promise<{ clips: ClipItem[]; hadUndecryptable: boolean }> => {
      const secret = e2eeKeyRef.current;
      let hadUndecryptable = false;
      const decrypted: ClipItem[] = [];
      const seen = new Set<string>();

      for (const item of items) {
        if (!item || typeof item.content !== 'string') continue;
        const res = await decryptText(item.content, secret);
        if (!res.ok) {
          hadUndecryptable = true;
          continue;
        }
        const clean = res.text.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        decrypted.push({ ...item, content: res.text });
      }
      return { clips: decrypted, hadUndecryptable };
    },
    []
  );

  const showToast = useCallback((message: string, type: 'info' | 'success' = 'info') => {
    setStatusToast({ message, type });
    setTimeout(() => {
      setStatusToast((prev) => (prev?.message === message ? null : prev));
    }, 2500);
  }, []);

  const handleToggleLiveType = useCallback(async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.setLiveTypeEnabled) return;
    const next = !liveTypeEnabledRef.current;
    const confirmed = Boolean(await electronAPI.setLiveTypeEnabled(next));
    liveTypeEnabledRef.current = confirmed;
    setLiveTypeEnabled(confirmed);
    liveTypeBaselineRef.current = (noteRef.current.content || '').replace(/\r\n/g, '\n');
    liveTypeNoteIdRef.current = noteRef.current.id || '';
    lastLiveTypedRevRef.current = noteRef.current.rev || 0;
    showToast(
      confirmed
        ? 'Live Type ON — click MS Word or any app and type on your phone'
        : 'Live Type OFF',
      confirmed ? 'success' : 'info'
    );
  }, [showToast]);

  const decryptFileOffers = useCallback(
    async (rawFiles: any[]): Promise<SharedFileOffer[]> => {
      const secret = e2eeKeyRef.current;
      const result: SharedFileOffer[] = [];
      for (const f of rawFiles) {
        if (!f || typeof f.id !== 'string' || typeof f.name !== 'string') continue;
        const isLocal = f.senderDeviceId === deviceId;
        if (isLocal) {
          const existingLocal = localOffersRef.current.find((l) => l.id === f.id);
          if (existingLocal) {
            result.push(existingLocal);
            continue;
          }
          if (!p2pManagerRef.current?.hasLocalFile(f.id)) {
            continue;
          }
        }
        const dec = await decryptText(String(f.name || ''), secret);
        const displayName = dec.ok ? sanitizeFilename(dec.text) : 'Encrypted file';
        result.push({
          id: f.id,
          name: displayName,
          size: Number.isFinite(Number(f.size)) ? Math.max(0, Number(f.size)) : 0,
          mime: typeof f.mime === 'string' ? f.mime : 'application/octet-stream',
          senderDeviceId: String(f.senderDeviceId || ''),
          senderDeviceName: String(f.senderDeviceName || 'Paired device'),
          createdAt: Number(f.createdAt) || Date.now(),
          encrypted: Boolean(f.encrypted || dec.wasEncrypted),
          noteId: typeof f.noteId === 'string' ? f.noteId : undefined,
          isLocal,
        });
      }
      return result;
    },
    [deviceId]
  );

  // Initialize & keep WebRTC P2P file streaming callbacks fresh
  useEffect(() => {
    const callbacks = {
      sendSignal: (targetDeviceId: string, transferId: string, signal: any) => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'rtc:signal',
              targetDeviceId,
              transferId,
              signal,
            })
          );
        }
      },
      sendRequest: (targetDeviceId: string, fileId: string, transferId: string) => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'file:request',
              targetDeviceId,
              fileId,
              transferId,
            })
          );
        }
      },
      getE2eeSecret: () => ({
        enabled: Boolean(e2eeEnabledRef.current && isWebCryptoAvailable()),
        key: e2eeKeyRef.current,
      }),
      onProgress: (progress: FileTransferProgress) => {
        setFileTransfers((prev) => ({
          ...prev,
          [progress.fileId]: progress,
        }));
      },
      onFileSaved: (record: SavedFileRecord) => {
        setSavedFiles((prev) => {
          const existing = prev[record.fileId];
          if (existing?.objectUrl && existing.objectUrl !== record.objectUrl) {
            try {
              URL.revokeObjectURL(existing.objectUrl);
            } catch {}
          }
          const next = { ...prev, [record.fileId]: record };
          savedFilesRef.current = next;
          persistSavedFiles(next);
          return next;
        });
      },
      onNotify: (message: string, tone: 'success' | 'info') => {
        showToast(message, tone);
      },
    };

    if (!p2pManagerRef.current) {
      p2pManagerRef.current = new P2pFileManager(callbacks);
    } else {
      p2pManagerRef.current.updateCallbacks(callbacks);
    }
  }, [showToast]);

  // Hydrate persisted native shared files (Electron disk paths / Android SAF URIs) on startup
  // so previously shared files can be re-downloaded directly whenever devices reconnect
  useEffect(() => {
    let active = true;
    listNativeSharedFiles().then(async (refs) => {
      if (!active || refs.length === 0) return;
      const existingBySource = new Map<string, SharedFileOffer>();
      for (const h of fileHistoryRef.current) {
        if (h.localSourceId) existingBySource.set(h.localSourceId, h);
        existingBySource.set(h.id, h);
      }
      const hydrated: SharedFileOffer[] = [];
      for (const ref of refs) {
        if (!ref.exists) continue;
        const prev = existingBySource.get(ref.sharedId);
        const fileId = prev?.id || `file-${ref.sharedId}`;
        p2pManagerRef.current?.registerNativeLocalFile(fileId, ref);
        hydrated.push({
          id: fileId,
          name: sanitizeFilename(ref.name),
          size: ref.size,
          mime: ref.mime || 'application/octet-stream',
          senderDeviceId: deviceId,
          senderDeviceName: deviceInfo.name,
          createdAt: prev?.createdAt || ref.createdAt || Date.now(),
          encrypted: Boolean(e2eeEnabledRef.current && e2eeKeyRef.current.trim() && isWebCryptoAvailable()),
          isLocal: true,
          noteId: prev?.noteId,
          localSourceId: ref.sharedId,
          localSourceKind: ref.kind,
        });
      }
      if (hydrated.length === 0) return;
      const existingIds = new Set(localOffersRef.current.map((o) => o.id));
      const freshLocals = hydrated.filter((h) => !existingIds.has(h.id));
      if (freshLocals.length > 0) {
        localOffersRef.current = [...localOffersRef.current, ...freshLocals].slice(0, 50);
        mergeFileHistory(freshLocals);
        setSharedFiles((prev) => {
          const prevIds = new Set(prev.map((p) => p.id));
          return [...prev, ...freshLocals.filter((f) => !prevIds.has(f.id))];
        });
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          for (const offer of freshLocals) {
            const wireName = await encryptForWire(offer.name);
            if (wireName === null || wsRef.current?.readyState !== WebSocket.OPEN) continue;
            wsRef.current.send(
              JSON.stringify({
                type: 'file:offer',
                file: {
                  id: offer.id,
                  name: wireName,
                  size: offer.size,
                  mime: offer.mime,
                  createdAt: offer.createdAt,
                  noteId: offer.noteId,
                  encrypted: offer.encrypted,
                },
              })
            );
          }
        }
      }
    });
    return () => {
      active = false;
    };
  }, [deviceId, deviceInfo.name, encryptForWire, mergeFileHistory]);

  // Destroy any active WebRTC connections & revoke in-memory preview URLs on unmount
  useEffect(() => {
    return () => {
      p2pManagerRef.current?.clearAll();
      for (const rec of Object.values(savedFilesRef.current)) {
        if (rec.objectUrl) {
          try {
            URL.revokeObjectURL(rec.objectUrl);
          } catch {}
        }
      }
    };
  }, []);

  // Re-decrypt visible file offer names immediately when user updates the E2EE key
  useEffect(() => {
    if (lastWireFilesRef.current.length === 0) return;
    let active = true;
    decryptFileOffers(lastWireFilesRef.current).then((decoded) => {
      if (active) setSharedFiles(decoded);
    });
    return () => {
      active = false;
    };
  }, [e2eeKey, decryptFileOffers]);

  // Clear active P2P offers and cancel transfers when switching rooms / remote host
  useEffect(() => {
    const scope = `${sessionId}|${remotePcTarget ? `${remotePcTarget.host}:${remotePcTarget.port}` : 'local'}`;
    if (roomScopeRef.current && roomScopeRef.current !== scope) {
      p2pManagerRef.current?.clearAll();
      localOffersRef.current = [];
      lastWireFilesRef.current = [];
      setSharedFiles([]);
      setFileTransfers({});
    }
    roomScopeRef.current = scope;
  }, [sessionId, remotePcTarget]);

  const handleAttachFiles = useCallback(
    async (fileList: FileList | File[]) => {
      if (!isWebRtcSupported()) {
        showToast('Direct P2P file sharing is unsupported in this browser', 'info');
        return;
      }
      const picked = Array.from(fileList || []).filter((f): f is File => Boolean(f));
      if (picked.length === 0) return;

      const currentNoteId = noteRef.current.id;
      const MAX_OFFERS = 50;
      const MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024;
      const toAdd = picked.slice(0, 12);
      const encrypted = Boolean(
        e2eeEnabledRef.current && e2eeKeyRef.current.trim() && isWebCryptoAvailable()
      );
      const addedOffers: SharedFileOffer[] = [];
      let skippedTooLarge = 0;

      for (const file of toAdd) {
        if (file.size > MAX_FILE_BYTES) {
          skippedTooLarge += 1;
          continue;
        }
        const safeName = sanitizeFilename(file.name);
        let id = `file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
          const bytes = new Uint8Array(6);
          window.crypto.getRandomValues(bytes);
          id =
            'file-' +
            Array.from(bytes)
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('');
        }

        const offer: SharedFileOffer = {
          id,
          name: safeName,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          senderDeviceId: deviceId,
          senderDeviceName: deviceInfo.name,
          createdAt: Date.now(),
          encrypted,
          isLocal: true,
          noteId: currentNoteId,
          localSourceKind: 'memory',
        };

        p2pManagerRef.current?.registerLocalFile(id, file);
        addedOffers.push(offer);

        const wireName = await encryptForWire(safeName);
        if (wireName === null) continue;
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'file:offer',
              file: {
                id: offer.id,
                name: wireName,
                size: offer.size,
                mime: offer.mime,
                createdAt: offer.createdAt,
                noteId: offer.noteId,
                encrypted: offer.encrypted,
              },
            })
          );
        }
      }

      if (addedOffers.length > 0) {
        localOffersRef.current = [...addedOffers, ...localOffersRef.current].slice(0, MAX_OFFERS);
        mergeFileHistory(addedOffers);
        setSharedFiles((prev) => {
          const addedIds = new Set(addedOffers.map((o) => o.id));
          return [...addedOffers, ...prev.filter((f) => !addedIds.has(f.id))].slice(0, MAX_OFFERS);
        });
        const newIds = addedOffers.map((o) => o.id);
        setNote((prev) => ({
          ...prev,
          fileIds: Array.from(new Set([...(prev.fileIds || []), ...newIds])),
        }));

        const wsOpen = Boolean(wsRef.current && wsRef.current.readyState === WebSocket.OPEN);
        if (!wsOpen) {
          showToast('File attached — will stream once connected', 'info');
        } else if (addedOffers.length === 1) {
          showToast(`Attached ${addedOffers[0].name} — ready to stream`, 'success');
        } else {
          showToast(`Attached ${addedOffers.length} files — ready to stream`, 'success');
        }
      } else if (skippedTooLarge > 0) {
        showToast('File exceeds 10 GB transfer limit', 'info');
      }
    },
    [deviceId, deviceInfo.name, encryptForWire, mergeFileHistory, showToast]
  );

  // Native persistent file picker (Electron disk path / Android SAF URI) so shared files survive restarts
  const handlePickNativeFiles = useCallback(async () => {
    if (!isWebRtcSupported()) {
      showToast('Direct P2P file sharing is unsupported in this browser', 'info');
      return;
    }
    const picked = await pickNativeShareFiles();
    if (picked.length === 0) return;

    const currentNoteId = noteRef.current.id;
    const encrypted = Boolean(
      e2eeEnabledRef.current && e2eeKeyRef.current.trim() && isWebCryptoAvailable()
    );
    const addedOffers: SharedFileOffer[] = [];

    for (const ref of picked) {
      const fileId = `file-${ref.sharedId}`;
      const safeName = sanitizeFilename(ref.name);
      const offer: SharedFileOffer = {
        id: fileId,
        name: safeName,
        size: ref.size,
        mime: ref.mime || 'application/octet-stream',
        senderDeviceId: deviceId,
        senderDeviceName: deviceInfo.name,
        createdAt: ref.createdAt || Date.now(),
        encrypted,
        isLocal: true,
        noteId: currentNoteId,
        localSourceId: ref.sharedId,
        localSourceKind: ref.kind,
      };
      p2pManagerRef.current?.registerNativeLocalFile(fileId, ref);
      addedOffers.push(offer);

      const wireName = await encryptForWire(safeName);
      if (wireName === null) continue;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'file:offer',
            file: {
              id: offer.id,
              name: wireName,
              size: offer.size,
              mime: offer.mime,
              createdAt: offer.createdAt,
              noteId: offer.noteId,
              encrypted: offer.encrypted,
            },
          })
        );
      }
    }

    if (addedOffers.length > 0) {
      localOffersRef.current = [...addedOffers, ...localOffersRef.current].slice(0, 50);
      mergeFileHistory(addedOffers);
      setSharedFiles((prev) => {
        const addedIds = new Set(addedOffers.map((o) => o.id));
        return [...addedOffers, ...prev.filter((f) => !addedIds.has(f.id))].slice(0, 50);
      });
      const newIds = addedOffers.map((o) => o.id);
      const nextFileIds = Array.from(new Set([...(noteRef.current.fileIds || []), ...newIds]));
      setNote((prev) => ({
        ...prev,
        fileIds: nextFileIds,
      }));
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        const wireContent = await encryptForWire(noteRef.current.content || '');
        if (wireContent !== null) {
          wsRef.current.send(
            JSON.stringify({
              type: 'text:update',
              sessionId,
              noteId: currentNoteId,
              fileIds: nextFileIds,
              content: wireContent,
              rev: (noteRef.current.rev || 0) + 1,
              deviceId,
              deviceName: deviceInfo.name,
              updatedAt: Date.now(),
            })
          );
        }
      }
      showToast(
        addedOffers.length === 1
          ? `Attached ${addedOffers[0].name}`
          : `Attached ${addedOffers.length} files`,
        'success'
      );
    }
  }, [deviceId, deviceInfo.name, encryptForWire, mergeFileHistory, sessionId, showToast]);

  const handleRemoveFile = useCallback((fileId: string) => {
    const existing = fileHistoryRef.current.find((f) => f.id === fileId);
    if (existing?.localSourceId && (existing.localSourceKind === 'electron' || existing.localSourceKind === 'android')) {
      void removeNativeSharedFile(existing.localSourceId, existing.localSourceKind);
    }
    p2pManagerRef.current?.unregisterLocalFile(fileId);
    localOffersRef.current = localOffersRef.current.filter((f) => f.id !== fileId);
    lastWireFilesRef.current = lastWireFilesRef.current.filter((f) => f?.id !== fileId);
    setSharedFiles((prev) => prev.filter((f) => f.id !== fileId));
    setFileHistory((prev) => {
      const next = prev.filter((f) => f.id !== fileId);
      fileHistoryRef.current = next;
      persistFileHistory(next);
      return next;
    });
    setNote((prev) =>
      prev.fileIds?.includes(fileId)
        ? { ...prev, fileIds: prev.fileIds.filter((id) => id !== fileId) }
        : prev
    );
    setFileTransfers((prev) => {
      if (!(fileId in prev)) return prev;
      const next = { ...prev };
      delete next[fileId];
      return next;
    });
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'file:remove', fileId }));
    }
  }, []);

  const closeFilePreview = useCallback(() => {
    setPreviewState((prev) => {
      if (prev?.localObjectUrl) {
        try {
          URL.revokeObjectURL(prev.localObjectUrl);
        } catch {}
      }
      return null;
    });
  }, []);

  const clearStaleSavedRecord = useCallback((fileId: string) => {
    setSavedFiles((prev) => {
      if (!(fileId in prev)) return prev;
      const old = prev[fileId];
      if (old?.objectUrl) {
        try {
          URL.revokeObjectURL(old.objectUrl);
        } catch {}
      }
      const next = { ...prev };
      delete next[fileId];
      savedFilesRef.current = next;
      persistSavedFiles(next);
      return next;
    });
    setFileTransfers((prev) => {
      if (prev[fileId]?.status !== 'done') return prev;
      const next = { ...prev };
      delete next[fileId];
      return next;
    });
  }, []);

  const handleOpenOnDevice = useCallback(
    async (file: SharedFileOffer, record: SavedFileRecord) => {
      const res = await openNativeSavedFile(record);
      if (res.ok) {
        if (res.revealedOnly) {
          showToast('Shown in folder for safety', 'info');
        }
        return;
      }
      if (res.missing) {
        clearStaleSavedRecord(file.id);
        closeFilePreview();
        showToast('File moved or deleted — tap Download to save again', 'info');
        return;
      }
      showToast(res.reason || `Saved in ${record.locationLabel}`, 'info');
    },
    [clearStaleSavedRecord, closeFilePreview, showToast]
  );

  const handleRevealInFolder = useCallback(
    async (record: SavedFileRecord) => {
      const res = await revealNativeSavedFile(record);
      if (!res.ok) {
        if (res.missing) {
          clearStaleSavedRecord(record.fileId);
          closeFilePreview();
          showToast('File moved or deleted — tap Download to save again', 'info');
        } else {
          showToast(res.reason || 'Could not open folder', 'info');
        }
      }
    },
    [clearStaleSavedRecord, closeFilePreview, showToast]
  );

  const handleOpenFile = useCallback(
    async (offer: SharedFileOffer) => {
      if (offer.isLocal) {
        const nativeRef = p2pManagerRef.current?.getNativeLocalFile(offer.id);
        if (nativeRef) {
          const res = await openNativeSharedFile(nativeRef.sharedId, nativeRef.kind);
          if (res.ok) {
            if (res.revealedOnly) showToast('Shown in folder for safety', 'info');
            return;
          }
          if (res.missing) {
            showToast('File was moved or deleted on this device', 'info');
            return;
          }
        }
        const localFile = p2pManagerRef.current?.getLocalFile(offer.id);
        if (!localFile) {
          showToast('File is no longer loaded in this session', 'info');
          return;
        }
        const kind = inferPreviewKind(localFile.type || offer.mime, offer.name);
        let localObjectUrl: string | undefined;
        if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'text') {
          const safeMime = getSafePreviewMime(localFile.type || offer.mime, offer.name);
          const typedBlob =
            localFile.type === safeMime
              ? localFile
              : new Blob([localFile], { type: safeMime });
          localObjectUrl = URL.createObjectURL(typedBlob);
        }
        setPreviewState((prev) => {
          if (prev?.localObjectUrl) {
            try {
              URL.revokeObjectURL(prev.localObjectUrl);
            } catch {}
          }
          return { file: offer, localObjectUrl };
        });
        return;
      }

      const record = savedFilesRef.current[offer.id];
      const kind = inferPreviewKind(record?.mime || offer.mime, record?.name || offer.name);
      const hasInlinePreview = Boolean(
        record?.objectUrl &&
          (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'text')
      );

      // Prefer instant in-app viewer when previewable media is in RAM
      if (hasInlinePreview) {
        setPreviewState({ file: offer });
        return;
      }

      // Otherwise on Android/Electron, launch straight in device's native viewer
      if (record && hasNativeFileOpenSupport(record)) {
        const res = await openNativeSavedFile(record);
        if (res.ok) {
          if (res.revealedOnly) {
            showToast('Shown in folder for safety', 'info');
          }
          return;
        }
        if (res.missing) {
          clearStaleSavedRecord(offer.id);
          showToast('File moved or deleted — tap Download to save again', 'info');
          return;
        }
      }

      // Fallback to details modal (shows saved location + optional Save copy, never re-downloads automatically)
      setPreviewState({ file: offer });
    },
    [clearStaleSavedRecord, showToast]
  );

  const handleDownloadFile = useCallback(
    (offer: SharedFileOffer, forceRedownload = false) => {
      if (!forceRedownload && !offer.isLocal && savedFilesRef.current[offer.id]) {
        void handleOpenFile(offer);
        return;
      }
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        showToast('Connect to room first to download', 'info');
        return;
      }
      p2pManagerRef.current?.requestDownload(
        offer.id,
        offer.name,
        offer.size,
        offer.senderDeviceId,
        offer.mime
      );
    },
    [handleOpenFile, showToast]
  );

  const handleCancelTransfer = useCallback((transferId: string) => {
    p2pManagerRef.current?.cancelTransfer(transferId);
  }, []);

  // Persist note changes safely
  useEffect(() => {
    safeStorageSet('clipsync_note', JSON.stringify(note));
  }, [note]);

  // Persist history changes safely
  useEffect(() => {
    safeStorageSet('clipsync_history', JSON.stringify(history));
  }, [history]);

  // Check if running in native Electron & subscribe to LAN events
  useEffect(() => {
    const electronAPI = (window as any).electronAPI;
    if (electronAPI && electronAPI.isElectron) {
      setIsElectron(true);

      electronAPI.getLocalInfo().then((info: any) => {
        if (typeof info?.hostToken === 'string' && info.hostToken) {
          electronHostTokenRef.current = info.hostToken;
        }
        if (info?.allIps && Array.isArray(info.allIps)) {
          setAllIps(info.allIps);
        }
        const hasRemoteTarget = Boolean(
          remotePcTargetRef.current || localStorage.getItem('clipsync_remote_target')
        );
        if (hasRemoteTarget) return;

        if (info?.ip && info.ip !== '127.0.0.1') {
          setLanIp(info.ip);
          safeStorageSet('clipsync_lan_ip', info.ip);
        }
        if (info?.port) {
          setLanPort(info.port);
          safeStorageSet('clipsync_lan_port', String(info.port));
        }
        if (info?.pin) {
          pinRef.current = info.pin;
          setPin(info.pin);
          safeStorageSet('clipsync_pin', info.pin);
        }
      }).catch(console.error);

      // Listen for dynamic port failover from Electron host
      const unsubPort = electronAPI.onPortUpdated?.((newPort: number) => {
        if (remotePcTargetRef.current) return;
        setLanPort(newPort);
        safeStorageSet('clipsync_lan_port', String(newPort));
      });

      // Listen for PIN changes
      const unsubPin = electronAPI.onPinUpdated?.((newPin: string) => {
        if (remotePcTargetRef.current) return;
        pinRef.current = newPin;
        setPin(newPin);
        safeStorageSet('clipsync_pin', newPin);
      });

      // Listen for phone / client handshake connection
      const unsubConnected = electronAPI.onClientConnected?.((client: any) => {
        playSyncChime(soundEnabled);
        showToast(`Phone Connected: ${client.deviceName || 'Mobile Phone'}`, 'success');
        triggerHaptic();
      });

      const unsubCount = electronAPI.onClientCount?.((count: number) => {
        if (typeof count === 'number') {
          // Keep count synced
        }
      });

      const unsubMsg = electronAPI.onLanMessage(async (data: any) => {
        // Ignore local host messages while Electron is connected as a client to another PC
        if (remotePcTargetRef.current) return;

        if (data.type === 'text:update') {
          // Echo suppression: ignore if from our own device
          if (data.senderDeviceId && data.senderDeviceId === deviceId) return;

          const res = await decryptText(String(data.content || ''), e2eeKeyRef.current);
          if (!res.ok) {
            if (!decryptWarnedRef.current) {
              decryptWarnedRef.current = true;
              showToast('Encrypted update — check E2EE key in Setup', 'info');
            }
            return;
          }

          dispatchLiveTypeDelta(res.text, data.rev, typeof data.noteId === 'string' ? data.noteId : undefined);
          setNote((prev) => {
            if (data.rev && prev.rev && data.rev < prev.rev) {
              return prev; // reject stale packet
            }
            return {
              ...prev,
              content: res.text,
              rev: data.rev || (prev.rev || 0) + 1,
              updatedAt: Date.now(),
              updatedBy: data.deviceName || 'Android',
            };
          });
          playSyncChime(soundEnabled);
          triggerHaptic();
        } else if (data.type === 'history:update') {
          if (Array.isArray(data.history)) {
            const { clips } = await decryptHistoryList(data.history);
            setHistory(clips);
          }
        } else if (data.type === 'ping:notify') {
          playPingChime(soundEnabled);
          setBuzzNotification('Connected phone buzzed!');
          setTimeout(() => setBuzzNotification(null), 3000);
        }
      });

      return () => {
        if (unsubMsg) unsubMsg();
        if (unsubConnected) unsubConnected();
        if (unsubCount) unsubCount();
        if (unsubPort) unsubPort();
        if (unsubPin) unsubPin();
      };
    }
  }, [soundEnabled, showToast, deviceId, decryptHistoryList]);

  // Android App Lifecycle: Reconnect immediately when resuming from screen lock or background Doze mode
  useEffect(() => {
    const handleResume = () => {
      if (document.visibilityState === 'visible') {
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          console.log('[ClipSync] App resumed from background, re-establishing LAN socket...');
          setWsRetryTrigger((prev) => prev + 1);
        }
      }
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);
    return () => {
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
    };
  }, []);

  // Connect to WebSocket with dynamic LAN target host resolution & heartbeat
  useEffect(() => {
    let isMounted = true;
    let heartbeatInterval: NodeJS.Timeout | null = null;
    let handshakeTimeout: NodeJS.Timeout | null = null;

    function clearHandshakeTimer() {
      if (handshakeTimeout) {
        clearTimeout(handshakeTimeout);
        handshakeTimeout = null;
      }
    }

    function connectWs() {
      const params = new URLSearchParams(window.location.search);
      const paramHost = params.get('host');
      const paramPort = params.get('port');
      const storedIp = localStorage.getItem('clipsync_lan_ip');
      const storedPort = localStorage.getItem('clipsync_lan_port');

      const targetHost = paramHost || storedIp || lanIp;
      const targetPort = paramPort ? parseInt(paramPort, 10) : (storedPort ? parseInt(storedPort, 10) : lanPort);

      const isCapacitor = typeof window !== 'undefined' && Boolean((window as any).Capacitor);
      const isMobileLocal = (isCapacitor || isMobile) && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

      // If mobile on localhost with no valid remote PC IP (and not hosting locally), ask user to pair
      if (!androidHostRef.current && isMobileLocal && (!storedIp || storedIp === 'localhost' || storedIp === '127.0.0.1')) {
        setNeedsPairing(true);
        setIsConnected(false);
        setConnectionFeedback({
          phase: 'needs-pairing',
          label: 'Scan PC QR to connect',
          updatedAt: Date.now(),
        });
        return;
      }
      setNeedsPairing(false);

      const isJoiningRemotePc = Boolean(remotePcTarget && remotePcTarget.host);
      const displayTargetHost = isJoiningRemotePc && remotePcTarget ? remotePcTarget.host : targetHost;
      let wsUrl = '';
      if (androidHostRef.current) {
        // Android Host Mode connects to its own embedded local WebSocket server on loopback
        wsUrl = `ws://127.0.0.1:${androidHostRef.current.port || 8432}`;
      } else if (isJoiningRemotePc && remotePcTarget) {
        // Windows-to-Windows (or remote relay) Client Mode
        wsUrl = buildWebSocketUrl(remotePcTarget.host, remotePcTarget.port);
      } else if (isElectron) {
        // Desktop Electron Host Mode connects to its own embedded server on loopback
        wsUrl = `ws://127.0.0.1:${targetPort || 8432}`;
      } else if (window.location.hostname && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
        // Running inside browser connected to PC IP or HTTPS hosted server
        const isExplicitSecureRemote =
          /^(https|wss):\/\//i.test(targetHost) &&
          !targetHost.startsWith(window.location.origin);
        if (isExplicitSecureRemote) {
          wsUrl = buildWebSocketUrl(targetHost, targetPort || 443);
        } else {
          const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          wsUrl = `${protocol}//${window.location.host}`;
        }
      } else {
        // Explicit LAN Host & Port or remote wss:// URL (e.g. Android phone connecting to PC)
        wsUrl = buildWebSocketUrl(targetHost || '127.0.0.1', targetPort);
      }

      const isSecureWs = /^wss:\/\//i.test(wsUrl);

      const isPrivateLanWsUrl = (rawWsUrl: string): boolean => {
        try {
          const parsed = new URL(rawWsUrl);
          const h = parsed.hostname.toLowerCase();
          if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
            return true;
          }
          if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
          if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
          if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
          const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
          if (m172) {
            const second = parseInt(m172[1], 10);
            if (second >= 16 && second <= 31) return true;
          }
          return false;
        } catch {
          return false;
        }
      };

      // Allow zero-server ws:// strictly on private local Wi-Fi / hotspot IPs;
      // require encrypted wss:// for any public internet host.
      if (/^ws:\/\//i.test(wsUrl) && !isPrivateLanWsUrl(wsUrl)) {
        setNeedsPairing(false);
        setIsConnected(false);
        setConnectionFeedback({
          phase: 'blocked-cleartext',
          label: 'Encrypted https:// required',
          detail:
            'Unencrypted ws:// is only allowed on local Wi-Fi. Use https:// for internet connections.',
          targetHost: displayTargetHost,
          room: sessionId,
          isSecure: false,
          updatedAt: Date.now(),
        });
        return;
      }

      let receivedSync = false;
      clearHandshakeTimer();
      setConnectionFeedback({
        phase: 'connecting',
        label: isSecureWs ? 'Connecting over internet...' : 'Connecting on local Wi-Fi...',
        targetHost: displayTargetHost,
        room: sessionId,
        isSecure: isSecureWs,
        updatedAt: Date.now(),
      });

      handshakeTimeout = setTimeout(() => {
        if (!receivedSync && isMounted && !suppressReconnectRef.current) {
          setConnectionFeedback({
            phase: 'error',
            label: 'Timed out reaching server',
            detail: isSecureWs
              ? 'Check your internet connection or verify the server URL.'
              : `Check that both devices are on the same Wi-Fi and PC firewall allows port ${targetPort || 8432}.`,
            targetHost: displayTargetHost,
            room: sessionId,
            isSecure: isSecureWs,
            updatedAt: Date.now(),
          });
        }
      }, 10_000);

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = async () => {
          if (!isMounted) return;
          setIsConnected(true);
          setNeedsPairing(false);
          setPinErrorMessage(null);
          lastPongRef.current = Date.now();

          // Ensure Electron host auth token is loaded before sending local loopback join
          if (
            isElectron &&
            !isJoiningRemotePc &&
            !electronHostTokenRef.current &&
            (window as any).electronAPI?.getLocalInfo
          ) {
            try {
              const info = await (window as any).electronAPI.getLocalInfo();
              if (typeof info?.hostToken === 'string' && info.hostToken) {
                electronHostTokenRef.current = info.hostToken;
              }
            } catch {}
          }

          // Load latest local note & history and encrypt before handshake when E2EE is active
          let localHistoryToMerge: ClipItem[] = [];
          let localNoteToMerge: NoteState | undefined = undefined;
          try {
            const rawHist = localStorage.getItem('clipsync_history');
            if (rawHist) {
              const parsedHist: ClipItem[] = JSON.parse(rawHist);
              if (Array.isArray(parsedHist)) {
                const encryptedClips = await Promise.all(
                  parsedHist.map(async (clip) => {
                    const wire = await encryptForWire(clip.content || '');
                    return wire === null ? null : { ...clip, content: wire };
                  })
                );
                localHistoryToMerge = encryptedClips.filter((c): c is ClipItem => c !== null);
              }
            }
            const rawNote = localStorage.getItem('clipsync_note');
            if (rawNote) {
              const parsedNote: NoteState = JSON.parse(rawNote);
              if (parsedNote && typeof parsedNote.content === 'string') {
                const wire = await encryptForWire(parsedNote.content);
                if (wire !== null) {
                  localNoteToMerge = {
                    ...parsedNote,
                    content: wire,
                  };
                }
              }
            }
          } catch {
            // ignore
          }

          if (ws.readyState !== WebSocket.OPEN) return;

          ws.send(
            JSON.stringify({
              type: 'join',
              sessionId,
              pin: pinRef.current,
              hostToken: androidHostRef.current
                ? androidHostRef.current.hostToken
                : isElectron && !isJoiningRemotePc
                  ? electronHostTokenRef.current
                  : undefined,
              deviceId,
              deviceName: deviceInfo.name,
              deviceType: currentPlatform === 'android' ? 'mobile' : 'desktop',
              // When joining another PC remotely, authenticate strictly as a remote client
              isDesktop: currentPlatform === 'windows' && !isJoiningRemotePc,
              note: localNoteToMerge,
              history: localHistoryToMerge,
            })
          );

          // Re-announce any local files still held open in this tab after a reconnect
          if (localOffersRef.current.length > 0 && p2pManagerRef.current) {
            for (const offer of localOffersRef.current) {
              if (!p2pManagerRef.current.hasLocalFile(offer.id)) continue;
              const wireName = await encryptForWire(offer.name);
              if (wireName === null) continue;
              if (ws.readyState !== WebSocket.OPEN) break;
              ws.send(
                JSON.stringify({
                  type: 'file:offer',
                  file: {
                    id: offer.id,
                    name: wireName,
                    size: offer.size,
                    mime: offer.mime,
                    createdAt: offer.createdAt,
                    noteId: offer.noteId,
                    encrypted: Boolean(
                      e2eeEnabledRef.current && e2eeKeyRef.current.trim() && isWebCryptoAvailable()
                    ),
                  },
                })
              );
            }
          }

          // 10-Second Keep-Alive Heartbeat for half-open socket detection
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          heartbeatInterval = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
              if (Date.now() - lastPongRef.current > 25000) {
                console.warn('[ClipSync] Heartbeat pong timed out, reconnecting...');
                ws.close();
              }
            }
          }, 10000);
        };

        ws.onmessage = async (event) => {
          try {
            const msg = JSON.parse(event.data);

            // Heartbeat Pong
            if (msg.type === 'pong') {
              lastPongRef.current = Date.now();
              return;
            }

            // PIN Security Authentication Error / Rate-Limit Lockout / Host Kick
            if (msg.type === 'auth:error') {
              clearHandshakeTimer();
              suppressReconnectRef.current = true;
              setPinErrorMessage(msg.message || 'Incorrect PIN');
              setIsConnected(false);
              setConnectionFeedback({
                phase: 'auth-error',
                label: msg.locked ? 'Locked temporarily' : 'Incorrect PIN',
                detail: msg.message || 'Check the 4-digit PIN on your PC.',
                targetHost: displayTargetHost,
                room: sessionId,
                isSecure: isSecureWs,
                updatedAt: Date.now(),
              });
              if (msg.kicked) {
                showToast('Disconnected by host', 'info');
              }
              setIsPinModalOpen(true);
              return;
            }

            if (msg.type === 'sync') {
              receivedSync = true;
              clearHandshakeTimer();
              suppressReconnectRef.current = false;
              if (msg.pin) {
                pinRef.current = msg.pin;
                setPin(msg.pin);
                safeStorageSet('clipsync_pin', msg.pin);
              }
              let missingKey = false;
              if (msg.note && typeof msg.note.content === 'string') {
                const decNote = await decryptText(msg.note.content, e2eeKeyRef.current);
                if (decNote.ok) {
                  setNote({ ...msg.note, content: decNote.text });
                  lastSavedContentRef.current = decNote.text;
                  if (decNote.wasEncrypted && !e2eeEnabledRef.current) {
                    setE2eeEnabled(true);
                    safeStorageSet('clipsync_e2ee_enabled', 'true');
                  }
                } else {
                  missingKey = true;
                }
              }
              if (msg.history && Array.isArray(msg.history)) {
                const { clips, hadUndecryptable } = await decryptHistoryList(msg.history);
                if (hadUndecryptable) missingKey = true;
                if (!hadUndecryptable || clips.length > 0 || msg.history.length === 0) {
                  setHistory(clips);
                  safeStorageSet('clipsync_history', JSON.stringify(clips));
                }
              }
              let remoteOnly: ConnectedDevice[] = [];
              if (msg.clients && Array.isArray(msg.clients)) {
                remoteOnly = msg.clients.filter((c: any) => c.deviceId !== deviceId);
                setConnectedDevices(remoteOnly);
              }
              if (Array.isArray(msg.files)) {
                lastWireFilesRef.current = msg.files;
                const decoded = await decryptFileOffers(msg.files);
                const decodedIds = new Set(decoded.map((f) => f.id));
                const pendingLocals = localOffersRef.current.filter(
                  (l) => !decodedIds.has(l.id) && p2pManagerRef.current?.hasLocalFile(l.id)
                );
                const combined = [...pendingLocals, ...decoded];
                setSharedFiles(combined);
                mergeFileHistory(combined);
              }
              if (remoteOnly.length > 0) {
                setConnectionFeedback({
                  phase: 'connected',
                  label: `Synced with ${remoteOnly[0]?.deviceName || 'PC'}`,
                  detail:
                    remoteOnly.length > 1
                      ? `${remoteOnly.length} devices connected`
                      : 'Live sync & P2P files ready',
                  targetHost: displayTargetHost,
                  room: sessionId,
                  isSecure: isSecureWs,
                  peerCount: remoteOnly.length,
                  updatedAt: Date.now(),
                });
              } else {
                setConnectionFeedback({
                  phase: 'waiting-for-peer',
                  label: currentPlatform === 'android' ? 'Waiting for PC...' : 'Room ready',
                  detail:
                    sessionId !== 'DEFAULT'
                      ? `Connected to room ${sessionId}, but no other device is online yet. Keep your PC open or check the Room ID.`
                      : 'Connected to room. Waiting for paired device.',
                  targetHost: displayTargetHost,
                  room: sessionId,
                  isSecure: isSecureWs,
                  peerCount: 0,
                  updatedAt: Date.now(),
                });
              }
              if (missingKey) {
                showToast('Encrypted session — scan QR or enter E2EE key in Settings', 'info');
              } else if (currentPlatform === 'android' || isJoiningRemotePc) {
                if (remoteOnly.length > 0) {
                  showToast(isJoiningRemotePc ? 'Synced with remote PC' : 'Synced with PC', 'success');
                } else if (currentPlatform === 'android' || !msg.roomCreated) {
                  showToast(
                    sessionId !== 'DEFAULT'
                      ? `Waiting for PC in room ${sessionId}`
                      : 'Waiting for paired device...',
                    'info'
                  );
                }
              }
            } else if (msg.type === 'pin:updated') {
              if (msg.pin) {
                pinRef.current = msg.pin;
                setPin(msg.pin);
                safeStorageSet('clipsync_pin', msg.pin);
                showToast(`Pairing PIN updated: ${msg.pin}`, 'info');
              }
            } else if (msg.type === 'text:update') {
              // Echo suppression: ignore if from our own device
              if (msg.senderDeviceId && msg.senderDeviceId === deviceId) return;

              const dec = await decryptText(String(msg.content || ''), e2eeKeyRef.current);
              if (!dec.ok) {
                if (!decryptWarnedRef.current) {
                  decryptWarnedRef.current = true;
                  showToast('Encrypted note — enter E2EE key in Setup', 'info');
                }
                return;
              }

              // Stale packet rejection: ignore if incoming revision is older than local
              setNote((prev) => {
                if (msg.rev && prev.rev && msg.rev < prev.rev) {
                  return prev;
                }
                return {
                  ...prev,
                  id: typeof msg.noteId === 'string' && msg.noteId.trim() ? msg.noteId : prev.id,
                  fileIds: Array.isArray(msg.fileIds) ? msg.fileIds : prev.fileIds,
                  content: dec.text,
                  rev: msg.rev || (prev.rev || 0) + 1,
                  updatedAt: msg.updatedAt || Date.now(),
                  updatedBy: msg.updatedBy || 'Remote Device',
                };
              });

              dispatchLiveTypeDelta(dec.text, msg.rev, typeof msg.noteId === 'string' ? msg.noteId : undefined);
              lastSavedContentRef.current = dec.text;
              setRemoteTypingDevice(msg.updatedBy || 'Remote Device');
              if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
              typingTimerRef.current = setTimeout(() => setRemoteTypingDevice(null), 1200);

              playSyncChime(soundEnabled);
              triggerHaptic();
            } else if (msg.type === 'style:update') {
              setNote((prev) => ({
                ...prev,
                color: msg.color || prev.color,
                fontSize: msg.fontSize || prev.fontSize,
                updatedAt: msg.updatedAt || Date.now(),
              }));
            } else if (msg.type === 'history:update') {
              if (Array.isArray(msg.history)) {
                const { clips, hadUndecryptable } = await decryptHistoryList(msg.history);
                if (!hadUndecryptable || clips.length > 0 || msg.history.length === 0) {
                  setHistory(clips);
                }
              }
            } else if (msg.type === 'history:add') {
              if (msg.clip && typeof msg.clip.content === 'string') {
                const dec = await decryptText(msg.clip.content, e2eeKeyRef.current);
                if (dec.ok) {
                  const cleanClip: ClipItem = { ...msg.clip, content: dec.text };
                  setHistory((prev) =>
                    [cleanClip, ...prev.filter((c) => c.id !== cleanClip.id && c.content.trim() !== dec.text.trim())].slice(0, 50)
                  );
                }
              }
            } else if (msg.type === 'presence') {
              if (msg.clients && Array.isArray(msg.clients)) {
                const remoteOnly = msg.clients.filter((c: any) => c.deviceId !== deviceId);
                setConnectedDevices(remoteOnly);
                if (remoteOnly.length > 0) {
                  setConnectionFeedback({
                    phase: 'connected',
                    label: `Synced with ${remoteOnly[0]?.deviceName || 'PC'}`,
                    detail:
                      remoteOnly.length > 1
                        ? `${remoteOnly.length} devices connected`
                        : 'Live sync & P2P files ready',
                    targetHost: displayTargetHost,
                    room: sessionId,
                    isSecure: isSecureWs,
                    peerCount: remoteOnly.length,
                    updatedAt: Date.now(),
                  });
                } else {
                  setConnectionFeedback({
                    phase: 'waiting-for-peer',
                    label: currentPlatform === 'android' ? 'Waiting for PC...' : 'Room ready',
                    detail:
                      sessionId !== 'DEFAULT'
                        ? `Connected to room ${sessionId}, waiting for another device.`
                        : 'Connected to room. Waiting for paired device.',
                    targetHost: displayTargetHost,
                    room: sessionId,
                    isSecure: isSecureWs,
                    peerCount: 0,
                    updatedAt: Date.now(),
                  });
                }
              }
              if (msg.event === 'joined' && msg.deviceName && msg.deviceName !== deviceInfo.name) {
                playSyncChime(soundEnabled);
                showToast(`${msg.deviceName} connected`, 'success');
                triggerHaptic();
              }
            } else if (msg.type === 'file:sync') {
              if (Array.isArray(msg.files)) {
                lastWireFilesRef.current = msg.files;
                const decoded = await decryptFileOffers(msg.files);
                setSharedFiles(decoded);
                mergeFileHistory(decoded);
              }
            } else if (msg.type === 'file:request') {
              if (
                typeof msg.fileId === 'string' &&
                typeof msg.transferId === 'string' &&
                typeof msg.fromDeviceId === 'string'
              ) {
                p2pManagerRef.current?.handleIncomingRequest(
                  msg.fileId,
                  msg.transferId,
                  msg.fromDeviceId
                );
              }
            } else if (msg.type === 'rtc:signal') {
              if (
                typeof msg.transferId === 'string' &&
                typeof msg.fromDeviceId === 'string' &&
                msg.signal &&
                typeof msg.signal === 'object'
              ) {
                p2pManagerRef.current?.handleIncomingSignal(
                  msg.transferId,
                  msg.fromDeviceId,
                  msg.signal
                );
              }
            } else if (msg.type === 'ping:notify') {
              playPingChime(soundEnabled);
              triggerHaptic();
              setBuzzNotification('Remote device buzzed!');
              setTimeout(() => setBuzzNotification(null), 3000);
            }
          } catch (err) {
            console.error('Error handling WS message:', err);
          }
        };

        ws.onclose = () => {
          if (!isMounted) return;
          clearHandshakeTimer();
          setIsConnected(false);
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          // Do not auto-retry if blocked by wrong PIN / lockout / host kick
          if (suppressReconnectRef.current) return;
          if (!receivedSync) {
            setConnectionFeedback({
              phase: 'error',
              label: 'Could not reach server',
              detail: isSecureWs
                ? 'Unable to reach internet relay — retrying automatically...'
                : 'Could not reach PC on local Wi-Fi — retrying...',
              targetHost: displayTargetHost,
              room: sessionId,
              isSecure: isSecureWs,
              updatedAt: Date.now(),
            });
          }
          reconnectTimeoutRef.current = setTimeout(() => {
            connectWs();
          }, 3000);
        };

        ws.onerror = () => {
          ws.close();
        };
      } catch (e) {
        clearHandshakeTimer();
        console.error('WS Connection initialization error:', e);
        setConnectionFeedback({
          phase: 'error',
          label: 'Invalid server address',
          detail: 'Check the server address in Settings or re-scan the QR code.',
          targetHost: displayTargetHost,
          room: sessionId,
          isSecure: isSecureWs,
          updatedAt: Date.now(),
        });
      }
    }

    connectWs();

    return () => {
      isMounted = false;
      clearHandshakeTimer();
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      if (wsRef.current) wsRef.current.close();
    };
  }, [sessionId, deviceId, deviceInfo.name, currentPlatform, soundEnabled, wsRetryTrigger, lanIp, lanPort, isMobile, remotePcTarget, isElectron, encryptForWire, decryptHistoryList, decryptFileOffers, showToast]);

  // Live Instant Typing Sync with monotonic revision bump & optional AES-256-GCM E2EE
  const handleTextChange = (newContent: string) => {
    liveTypeBaselineRef.current = newContent.replace(/\r\n/g, '\n');
    const nextRev = (note.rev || 0) + 1;
    const now = Date.now();

    setNote((prev) => ({
      ...prev,
      content: newContent,
      rev: nextRev,
      updatedAt: now,
      updatedBy: deviceInfo.name,
    }));

    // Instant keystroke broadcast (50ms debounce for ultra-responsive live sync)
    if (textDebounceRef.current) clearTimeout(textDebounceRef.current);
    textDebounceRef.current = setTimeout(async () => {
      const wireContent = await encryptForWire(newContent);
      if (wireContent === null) return;
      const payload = {
        type: 'text:update',
        sessionId,
        noteId: noteRef.current.id,
        fileIds: noteRef.current.fileIds || [],
        content: wireContent,
        rev: nextRev,
        deviceId,
        deviceName: deviceInfo.name,
        updatedAt: now,
      };

      if (!remotePcTargetRef.current && (window as any).electronAPI?.broadcast) {
        (window as any).electronAPI.broadcast(payload);
      }

      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(payload));
      }
    }, 50);
  };

  const appendExtractedOcrText = (extracted: string) => {
    const clean = (extracted || '').trim();
    if (!clean) {
      showToast('No readable text found in image', 'info');
      return;
    }
    const cur = noteRef.current.content || '';
    const nextContent = cur ? `${cur}${cur.endsWith('\n') ? '' : '\n'}${clean}` : clean;
    handleTextChange(nextContent);
    showToast('Extracted text into note', 'success');
  };

  const handleDesktopOcr = async () => {
    const electronAPI = (window as any).electronAPI;
    if (!electronAPI?.pickImageAndOcr || isScanningOcr) return;
    setIsScanningOcr(true);
    try {
      const res = await electronAPI.pickImageAndOcr();
      if (res?.canceled) return;
      if (!res?.ok) {
        showToast(res?.error || 'Could not extract text', 'info');
        return;
      }
      appendExtractedOcrText(String(res.text || ''));
    } catch {
      showToast('OCR failed', 'info');
    } finally {
      setIsScanningOcr(false);
    }
  };

  const handleColorChange = (newColor: StickyColor) => {
    setNote((prev) => ({ ...prev, color: newColor }));
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'style:update',
          sessionId,
          color: newColor,
        })
      );
    }
  };

  const handleFontSizeChange = (newSize: 'sm' | 'base' | 'lg') => {
    setNote((prev) => ({ ...prev, fontSize: newSize }));
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'style:update',
          sessionId,
          fontSize: newSize,
        })
      );
    }
  };

  // Explicit Save to History (encrypts wire clip when E2EE is active, preserves per-note fileIds)
  const handleSaveToHistory = (content: string, overrideFileIds?: string[], overrideNoteId?: string) => {
    const trimmed = content.trim();
    const attachedIds = Array.isArray(overrideFileIds) ? overrideFileIds : (noteRef.current.fileIds || []);
    const activeNoteId = overrideNoteId || noteRef.current.id;
    if (!trimmed && attachedIds.length === 0) return;
    const displayContent = trimmed || `[${attachedIds.length} attached ${attachedIds.length === 1 ? 'file' : 'files'}]`;
    lastSavedContentRef.current = displayContent;

    const newClip: ClipItem = {
      id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      content: displayContent,
      timestamp: Date.now(),
      device: deviceInfo.name,
      deviceType: currentPlatform === 'android' ? 'mobile' : 'desktop',
      noteId: activeNoteId,
      fileIds: attachedIds.length > 0 ? attachedIds : undefined,
    };

    setHistory((prev) => [newClip, ...prev.filter((c) => c.content !== displayContent || c.noteId !== activeNoteId)].slice(0, 50));

    encryptForWire(displayContent).then((wireContent) => {
      if (wireContent === null) return;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'history:add',
            sessionId,
            clip: { ...newClip, content: wireContent },
          })
        );
      }
    });
    showToast('Saved to history', 'success');
  };

  const handleRestoreClip = (clipOrContent: ClipItem | string) => {
    const isClipObj = typeof clipOrContent !== 'string';
    const content = isClipObj ? clipOrContent.content : clipOrContent;
    const restoredNoteId = isClipObj && clipOrContent.noteId ? clipOrContent.noteId : `note-${Date.now()}`;
    const restoredFileIds = isClipObj && Array.isArray(clipOrContent.fileIds) ? clipOrContent.fileIds : [];
    const nextRev = (noteRef.current.rev || 0) + 1;
    const restoredTime = isClipObj && clipOrContent.timestamp ? clipOrContent.timestamp : Date.now();

    setNote((prev) => ({
      ...prev,
      id: restoredNoteId,
      content,
      fileIds: restoredFileIds,
      rev: nextRev,
      updatedAt: restoredTime,
      updatedBy: isClipObj && clipOrContent.device ? clipOrContent.device : deviceInfo.name,
    }));
    lastSavedContentRef.current = content;
    liveTypeBaselineRef.current = content.replace(/\r\n/g, '\n');
    liveTypeNoteIdRef.current = restoredNoteId;

    encryptForWire(content).then((wireContent) => {
      if (wireContent === null) return;
      const payload = {
        type: 'text:update',
        sessionId,
        noteId: restoredNoteId,
        fileIds: restoredFileIds,
        content: wireContent,
        rev: nextRev,
        deviceId,
        deviceName: deviceInfo.name,
        updatedAt: restoredTime,
      };
      if (!remotePcTargetRef.current && (window as any).electronAPI?.broadcast) {
        (window as any).electronAPI.broadcast(payload);
      }
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(payload));
      }
    });
    showToast('Note restored', 'success');
  };

  const handleDeleteClip = (clipId: string) => {
    const targetClip = history.find((c) => c.id === clipId);
    const clipContent = targetClip?.content;

    setHistory((prev) => {
      const updated = prev.filter((c) => c.id !== clipId && (!clipContent || c.content !== clipContent));
      safeStorageSet('clipsync_history', JSON.stringify(updated));
      return updated;
    });

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      // Never leak plaintext content to server when E2EE is active (tombstone uses clipId)
      const shouldSendContent = !e2eeEnabledRef.current || isEncryptedPayload(clipContent);
      wsRef.current.send(
        JSON.stringify({
          type: 'clip:delete',
          sessionId,
          clipId,
          ...(shouldSendContent && clipContent ? { clipContent } : {}),
        })
      );
    }
  };

  const handleClearHistory = () => {
    setHistory([]);
    safeStorageSet('clipsync_history', JSON.stringify([]));
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'history:update',
          sessionId,
          history: [],
        })
      );
    }
    showToast('History cleared on all connected devices', 'info');
  };

  const handleBuzzDevices = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'ping:buzz',
          sessionId,
          deviceName: deviceInfo.name,
        })
      );
      showToast('Buzzed connected devices!', 'info');
      triggerHaptic();
    }
  };

  const handleNewNote = () => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    const trimmedCurrent = note.content.trim();
    const currentFileIds = note.fileIds || [];
    if (trimmedCurrent || currentFileIds.length > 0) {
      handleSaveToHistory(trimmedCurrent, currentFileIds, note.id);
    }

    const freshNote: NoteState = {
      id: `note-${Date.now()}`,
      content: '',
      fileIds: [],
      color: 'yellow',
      fontSize: 'base',
      updatedAt: Date.now(),
      updatedBy: deviceInfo.name,
      rev: (note.rev || 0) + 1,
    };
    setNote(freshNote);
    lastSavedContentRef.current = '';
    liveTypeBaselineRef.current = '';
    liveTypeNoteIdRef.current = freshNote.id;

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'text:update',
          sessionId,
          noteId: freshNote.id,
          fileIds: [],
          content: '',
          rev: freshNote.rev,
          deviceId,
          deviceName: deviceInfo.name,
        })
      );
    }
    showToast('New note', 'info');
  };

  // PIN Management
  const handlePinSubmit = (enteredPin: string) => {
    const clean = enteredPin.trim();
    suppressReconnectRef.current = false;
    pinRef.current = clean;
    setPin(clean);
    safeStorageSet('clipsync_pin', clean);
    setIsPinModalOpen(false);
    setPinErrorMessage(null);
    setWsRetryTrigger((prev) => prev + 1);
    showToast('Pairing with PIN...', 'info');
  };

  const handleRegeneratePin = async () => {
    if (androidHostRef.current && (window as any).NoteJotterLan?.regenerateHostPin) {
      const newPin = String((window as any).NoteJotterLan.regenerateHostPin() || '').trim();
      if (newPin) {
        pinRef.current = newPin;
        setPin(newPin);
        safeStorageSet('clipsync_pin', newPin);
        setAndroidHostInfo((prev) => (prev ? { ...prev, pin: newPin } : prev));
        showToast(`New PIN: ${newPin}`, 'success');
      }
    } else if (!remotePcTarget && (window as any).electronAPI?.regeneratePin) {
      const newPin = await (window as any).electronAPI.regeneratePin();
      if (newPin) {
        pinRef.current = newPin;
        setPin(newPin);
        safeStorageSet('clipsync_pin', newPin);
        showToast(`New PIN: ${newPin}`, 'success');
      }
    } else {
      const newPin = generateSecurePinBrowser();
      pinRef.current = newPin;
      setPin(newPin);
      safeStorageSet('clipsync_pin', newPin);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'pin:update', sessionId, pin: newPin }));
      }
      showToast(`New PIN: ${newPin}`, 'success');
    }
  };

  const handleOpenAndroidHost = useCallback(() => {
    const bridge = (window as any).NoteJotterLan;
    if (!bridge || typeof bridge.startHost !== 'function') return;
    if (androidHostRef.current) {
      setIsLanModalOpen(true);
      return;
    }
    try {
      const res = JSON.parse(bridge.startHost() || '{}');
      if (!res?.ok) {
        showToast(res?.reason || 'Could not start Android host', 'info');
        return;
      }
      const nextHost = {
        ip: String(res.ip || '127.0.0.1'),
        port: Number(res.port || 8432),
        pin: String(res.pin || pinRef.current),
        hostToken: String(res.hostToken || ''),
      };
      androidHostRef.current = nextHost;
      setAndroidHostInfo(nextHost);
      setRemotePcTarget(null);
      localStorage.removeItem('clipsync_remote_target');
      setSessionId('DEFAULT');
      safeStorageSet('clipsync_room', 'DEFAULT');
      setLanIp(nextHost.ip);
      setLanPort(nextHost.port);
      pinRef.current = nextHost.pin;
      setPin(nextHost.pin);
      suppressReconnectRef.current = false;
      setWsRetryTrigger((n) => n + 1);
      setIsLanModalOpen(true);
      showToast(`Hosting on ${nextHost.ip}:${nextHost.port}`, 'success');
    } catch {
      showToast('Could not start Android host', 'info');
    }
  }, [showToast]);

  const handleStopAndroidHost = useCallback(() => {
    const bridge = (window as any).NoteJotterLan;
    try { bridge?.stopHost?.(); } catch {}
    androidHostRef.current = null;
    setAndroidHostInfo(null);
    setIsLanModalOpen(false);
    setConnectedDevices([]);
    setWsRetryTrigger((n) => n + 1);
    showToast('Stopped Android Host', 'info');
  }, [showToast]);

  // E2EE Management
  const handleToggleE2ee = () => {
    if (!isWebCryptoAvailable()) {
      showToast('E2EE requires HTTPS or native app', 'info');
      return;
    }
    const next = !e2eeEnabled;
    if (next && !e2eeKey.trim()) {
      try {
        const fresh = generateE2eeKey();
        setE2eeKey(fresh);
        safeStorageSet('clipsync_e2ee_key', fresh);
      } catch {
        return;
      }
    }
    setE2eeEnabled(next);
    safeStorageSet('clipsync_e2ee_enabled', String(next));
    showToast(next ? 'End-to-end encryption ON' : 'End-to-end encryption OFF', 'info');
  };

  const handleRegenerateE2eeKey = () => {
    if (!isWebCryptoAvailable()) return;
    try {
      const fresh = generateE2eeKey();
      setE2eeKey(fresh);
      safeStorageSet('clipsync_e2ee_key', fresh);
      setE2eeEnabled(true);
      safeStorageSet('clipsync_e2ee_enabled', 'true');
      showToast('New E2EE key — re-scan QR on paired devices', 'success');
    } catch {}
  };

  // Revoke / Disconnect a specific remote device (Host only)
  const handleKickDevice = async (targetDeviceId: string, deviceName?: string) => {
    if (!remotePcTarget && (window as any).electronAPI?.kickDevice) {
      await (window as any).electronAPI.kickDevice(targetDeviceId);
    } else if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'device:kick', targetDeviceId }));
    }
    setConnectedDevices((prev) => prev.filter((d) => d.deviceId !== targetDeviceId));
    showToast(`Disconnected ${deviceName || 'device'}`, 'info');
  };

  // Create a fresh isolated private room (rotates room ID, PIN, and E2EE key)
  const handleRegenerateRoom = () => {
    const freshRoom = generateSecureRoomId();
    const freshPin = generateSecurePinBrowser();
    const keepElectronInternetRelay = Boolean(
      isElectron && remotePcTargetRef.current?.host && /^(https|wss):\/\//i.test(remotePcTargetRef.current.host)
    );
    suppressReconnectRef.current = false;
    if (!keepElectronInternetRelay) {
      setRemotePcTarget(null);
      try {
        localStorage.removeItem('clipsync_remote_target');
      } catch {}
    }
    if (isHostedHttpsBrowser()) {
      const hostedPort = window.location.port ? parseInt(window.location.port, 10) : 443;
      setLanIp(window.location.hostname);
      safeStorageSet('clipsync_lan_ip', window.location.hostname);
      setLanPort(hostedPort);
      safeStorageSet('clipsync_lan_port', String(hostedPort));
    }
    setSessionId(freshRoom);
    safeStorageSet('clipsync_room', freshRoom);
    pinRef.current = freshPin;
    setPin(freshPin);
    safeStorageSet('clipsync_pin', freshPin);
    if (isWebCryptoAvailable()) {
      try {
        const freshKey = generateE2eeKey();
        setE2eeKey(freshKey);
        safeStorageSet('clipsync_e2ee_key', freshKey);
        setE2eeEnabled(true);
        safeStorageSet('clipsync_e2ee_enabled', 'true');
      } catch {}
    }
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete('room');
        window.history.replaceState({}, document.title, url.pathname + url.search);
      } catch {}
    }
    setConnectedDevices([]);
    setWsRetryTrigger((prev) => prev + 1);
    showToast(`New room: ${freshRoom}`, 'success');
  };

  // Start hosting a private encrypted room over the internet (1-click inside Windows desktop app)
  const handleStartInternetHost = (rawRelayUrl: string) => {
    const candidate = (rawRelayUrl || cloudRelayUrl || DEFAULT_CLOUD_RELAY_URL).trim();
    if (!candidate) return;
    let origin = '';
    let port = 443;
    try {
      const withScheme = /^(https?|wss?):\/\//i.test(candidate) ? candidate : `https://${candidate}`;
      const normalized = withScheme.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'https:') {
        showToast('Internet relay must use https://', 'info');
        return;
      }
      origin = parsed.origin;
      port = parsed.port ? parseInt(parsed.port, 10) : 443;
    } catch {
      showToast('Enter a valid https:// relay URL', 'info');
      return;
    }

    const freshRoom = generateSecureRoomId();
    const freshPin = generateSecurePinBrowser();
    const nextTarget = { host: origin, port };

    suppressReconnectRef.current = false;
    setCloudRelayUrl(origin);
    safeStorageSet('clipsync_relay_url', origin);
    remotePcTargetRef.current = nextTarget;
    setRemotePcTarget(nextTarget);
    safeStorageSet('clipsync_remote_target', JSON.stringify(nextTarget));
    setSessionId(freshRoom);
    safeStorageSet('clipsync_room', freshRoom);
    pinRef.current = freshPin;
    setPin(freshPin);
    safeStorageSet('clipsync_pin', freshPin);

    if (isWebCryptoAvailable()) {
      try {
        const freshKey = generateE2eeKey();
        setE2eeKey(freshKey);
        safeStorageSet('clipsync_e2ee_key', freshKey);
        setE2eeEnabled(true);
        safeStorageSet('clipsync_e2ee_enabled', 'true');
      } catch {}
    }

    setConnectedDevices([]);
    setWsRetryTrigger((prev) => prev + 1);
    showToast(`Internet room ${freshRoom} ready`, 'success');
  };

  // Windows ↔ Windows / Hosted Invite Link: Join another PC or remote HTTPS room
  const handleJoinRemotePc = (
    targetAddress: string,
    targetPin: string,
    targetKey?: string,
    targetRoom?: string
  ) => {
    const cleanAddr = targetAddress.trim();
    if (!cleanAddr) return;
    let host = cleanAddr;
    let port = 8432;
    let resolvedPin = (targetPin || '').trim();
    let resolvedKey = typeof targetKey === 'string' ? targetKey.trim() : '';
    let resolvedRoom = typeof targetRoom === 'string' ? sanitizeRoomId(targetRoom) : '';

    if (/^(https?|wss?):\/\//i.test(cleanAddr)) {
      try {
        const httpLike = cleanAddr.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
        const u = new URL(httpLike);
        const isSecure = u.protocol === 'https:';
        host = `${u.protocol}//${u.host}`;
        port = u.port ? parseInt(u.port, 10) : isSecure ? 443 : 80;

        const urlRoom = sanitizeRoomId(u.searchParams.get('room') || '');
        const urlPin = (u.searchParams.get('pin') || '').trim();
        const urlKey = extractKeyFromUrl(cleanAddr);
        if (!resolvedRoom && urlRoom) resolvedRoom = urlRoom;
        if (!resolvedPin && urlPin) resolvedPin = urlPin;
        if (!resolvedKey && urlKey) resolvedKey = urlKey;
      } catch {}
    } else if (cleanAddr.includes(':')) {
      const [h, p] = cleanAddr.split(':');
      host = h.trim();
      const parsedPort = parseInt(p.trim(), 10);
      if (!isNaN(parsedPort)) port = parsedPort;
    }

    const nextTarget = { host, port };
    suppressReconnectRef.current = false;
    setRemotePcTarget(nextTarget);
    safeStorageSet('clipsync_remote_target', JSON.stringify(nextTarget));

    if (resolvedRoom) {
      setSessionId(resolvedRoom);
      safeStorageSet('clipsync_room', resolvedRoom);
    }
    if (resolvedPin) {
      pinRef.current = resolvedPin;
      setPin(resolvedPin);
      safeStorageSet('clipsync_pin', resolvedPin);
    }
    if (resolvedKey) {
      setE2eeKey(resolvedKey);
      safeStorageSet('clipsync_e2ee_key', resolvedKey);
      if (isWebCryptoAvailable()) {
        setE2eeEnabled(true);
        safeStorageSet('clipsync_e2ee_enabled', 'true');
      }
    }
    setWsRetryTrigger((prev) => prev + 1);
    showToast(`Joining ${resolvedRoom ? `room ${resolvedRoom}` : host}...`, 'info');
  };

  // Return Windows PC (or hosted browser) from Client Mode back to its own Host Mode
  const handleReturnToLocalHost = async () => {
    suppressReconnectRef.current = false;
    remotePcTargetRef.current = null;
    setRemotePcTarget(null);
    try {
      localStorage.removeItem('clipsync_remote_target');
    } catch {}
    if ((window as any).electronAPI?.getLocalInfo) {
      setSessionId('DEFAULT');
      safeStorageSet('clipsync_room', 'DEFAULT');
      try {
        const info = await (window as any).electronAPI.getLocalInfo();
        if (info?.pin) {
          pinRef.current = info.pin;
          setPin(info.pin);
          safeStorageSet('clipsync_pin', info.pin);
        }
        if (info?.port) {
          setLanPort(info.port);
          safeStorageSet('clipsync_lan_port', String(info.port));
        }
      } catch {}
    } else if (isHostedHttpsBrowser()) {
      const hostedPort = window.location.port ? parseInt(window.location.port, 10) : 443;
      setLanIp(window.location.hostname);
      safeStorageSet('clipsync_lan_ip', window.location.hostname);
      setLanPort(hostedPort);
      safeStorageSet('clipsync_lan_port', String(hostedPort));
      if (sessionId === 'DEFAULT') {
        const freshRoom = generateSecureRoomId();
        setSessionId(freshRoom);
        safeStorageSet('clipsync_room', freshRoom);
      }
    }
    setWsRetryTrigger((prev) => prev + 1);
    showToast('Switched back to Host', 'success');
  };

  // Parse QR / Manual Connect String (extracts IP/HTTPS origin, port, room, PIN, and #k= E2EE key)
  const handleQrScanSuccess = (scannedText: string) => {
    try {
      const trimmed = scannedText.trim();
      if (/^(https?|wss?):\/\//i.test(trimmed)) {
        const httpLike = trimmed.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
        const url = new URL(httpLike);
        const isHttps = url.protocol === 'https:';
        const explicitHost = (url.searchParams.get('host') || '').trim();
        const explicitPort = (url.searchParams.get('port') || '').trim();

        const host = isHttps
          ? /^https?:\/\//i.test(explicitHost)
            ? explicitHost
            : url.origin
          : explicitHost || url.hostname;

        const portStr = isHttps
          ? url.port || (explicitPort && explicitPort !== '8432' ? explicitPort : '443')
          : explicitPort || url.port || '8432';

        const room = sanitizeRoomId(url.searchParams.get('room') || '');
        const scannedPin = (url.searchParams.get('pin') || '').trim();
        const scannedKey = extractKeyFromUrl(trimmed);

        if (isElectron) {
          handleJoinRemotePc(trimmed, scannedPin, scannedKey || undefined, room || undefined);
          return;
        }

        if (host) {
          setLanIp(host);
          safeStorageSet('clipsync_lan_ip', host);
        }
        const parsedPort = parseInt(portStr, 10);
        if (!isNaN(parsedPort)) {
          setLanPort(parsedPort);
          safeStorageSet('clipsync_lan_port', parsedPort.toString());
        }
        if (room) {
          setSessionId(room);
          safeStorageSet('clipsync_room', room);
        } else {
          setSessionId('DEFAULT');
          safeStorageSet('clipsync_room', 'DEFAULT');
        }
        if (scannedPin) {
          pinRef.current = scannedPin;
          setPin(scannedPin);
          safeStorageSet('clipsync_pin', scannedPin);
        }
        if (scannedKey) {
          setE2eeKey(scannedKey);
          safeStorageSet('clipsync_e2ee_key', scannedKey);
          if (isWebCryptoAvailable()) {
            setE2eeEnabled(true);
            safeStorageSet('clipsync_e2ee_enabled', 'true');
          }
        }
      } else if (trimmed.includes(':')) {
        const [ip, portStr] = trimmed.split(':');
        if (ip) {
          setLanIp(ip.trim());
          safeStorageSet('clipsync_lan_ip', ip.trim());
        }
        if (portStr) {
          const p = parseInt(portStr.trim(), 10);
          if (!isNaN(p)) {
            setLanPort(p);
            safeStorageSet('clipsync_lan_port', p.toString());
          }
        }
      } else {
        setLanIp(trimmed);
        safeStorageSet('clipsync_lan_ip', trimmed);
      }

      suppressReconnectRef.current = false;
      setNeedsPairing(false);
      setWsRetryTrigger((prev) => prev + 1);
      showToast('Connecting securely...', 'success');
    } catch (e) {
      console.error(e);
      showToast('Pairing info saved', 'success');
    }
  };

  // Resolve authoritative Electron app version when running as desktop .exe
  useEffect(() => {
    if (IS_PLAY_STORE_BUILD) return;
    const api = (window as any).electronAPI;
    if (api?.getAppVersion) {
      api
        .getAppVersion()
        .then((v: unknown) => {
          if (typeof v === 'string' && v.trim()) {
            setAppVersion(v.trim().replace(/^v/i, ''));
          }
        })
        .catch(() => {});
    }
  }, []);

  // Silent startup update check (Windows PC & direct GitHub APK only; stays silent when offline)
  useEffect(() => {
    if (IS_PLAY_STORE_BUILD) return;
    const isCapacitorEnv =
      typeof window !== 'undefined' &&
      Boolean((window as any).Capacitor?.isNativePlatform?.() || (window as any).Capacitor);
    if (!isElectron && !isCapacitorEnv) return;
    if (!getConfiguredGitHubRepo()) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await checkForGitHubUpdate(currentPlatform, undefined, appVersion);
      if (cancelled) return;
      if (result.status === 'update-available' && !result.release.isSkipped) {
        setAvailableUpdate(result.release);
        setIsUpdateModalOpen(true);
      }
    }, 3200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [currentPlatform, isElectron, appVersion]);

  // Manual "Check for Updates" — always surfaces newer releases even if previously skipped
  const handleCheckForUpdates = useCallback(
    async (repoOverride?: string): Promise<UpdateCheckResult> => {
      if (IS_PLAY_STORE_BUILD) return { status: 'disabled' };
      const result = await checkForGitHubUpdate(currentPlatform, repoOverride, appVersion);
      if (result.status === 'update-available') {
        setAvailableUpdate(result.release);
        setIsUpdateModalOpen(true);
      }
      return result;
    },
    [currentPlatform, appVersion]
  );

  const handleSkipUpdate = useCallback(
    (version: string) => {
      setSkippedVersion(version);
      setSkippedVersionState(version);
      setIsUpdateModalOpen(false);
      showToast(`Skipped v${version} — check Setup anytime`, 'info');
    },
    [showToast]
  );

  const handleInstallUpdate = useCallback(
    (release: UpdateReleaseInfo) => {
      clearSkippedVersion();
      setSkippedVersionState('');
      if (isElectron && (window as any).electronAPI?.openExternal) {
        (window as any).electronAPI.openExternal(release.downloadUrl);
      }
      showToast(`Downloading v${release.latestVersion}...`, 'success');
    },
    [isElectron, showToast]
  );

  // Compute unified file history (live online offers + remembered offline files)
  const onlineFileIds = new Set(sharedFiles.map((f) => f.id));
  const mergedFilesMap = new Map<string, SharedFileOffer>();
  for (const h of fileHistory) {
    const isLocalFile = Boolean(h.isLocal || h.senderDeviceId === deviceId);
    const hasLocalBacking = isLocalFile && Boolean(p2pManagerRef.current?.hasLocalFile(h.id));
    mergedFilesMap.set(h.id, {
      ...h,
      isLocal: isLocalFile,
      isOffline: isLocalFile ? !hasLocalBacking : !onlineFileIds.has(h.id),
    });
  }
  for (const live of sharedFiles) {
    const existing = mergedFilesMap.get(live.id);
    mergedFilesMap.set(live.id, {
      ...(existing || {}),
      ...live,
      noteId: live.noteId || existing?.noteId,
      isOffline: false,
    });
  }
  const allKnownFiles = Array.from(mergedFilesMap.values()).sort(
    (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
  );

  // Per-note attachments: only show files belonging to the current note
  const activeNoteFileIdSet = new Set(note.fileIds || []);
  const activeNoteFiles = allKnownFiles.filter(
    (f) => activeNoteFileIdSet.has(f.id) || (f.noteId && f.noteId === note.id)
  );
  const nativeSharePickerHandler = hasNativeSharePicker() ? handlePickNativeFiles : undefined;

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col font-sans select-none bg-[#1c1815] text-neutral-100">
      {/* Succinct SwiftUI Pairing Pill */}
      {needsPairing && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-40">
          <button
            onClick={() => setIsScannerOpen(true)}
            className="px-3 py-1 bg-[#1c1c1e]/90 hover:bg-[#2c2c2e] text-neutral-100 text-[11px] font-medium rounded-full shadow-lg flex items-center gap-1.5 backdrop-blur-xl active:scale-95 transition-all cursor-pointer"
          >
            <QrCode className="w-3 h-3 text-neutral-300" />
            <span>Scan PC</span>
          </button>
        </div>
      )}

      {/* Succinct SwiftUI Offline / Connecting / Blocked Pill */}
      {!isConnected && !needsPairing && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-40">
          <button
            onClick={() => setIsTroubleshootOpen(true)}
            className="px-2.5 py-0.5 bg-[#1c1c1e]/85 hover:bg-[#2c2c2e] text-neutral-200 text-[11px] font-medium rounded-full shadow-md flex items-center gap-1.5 backdrop-blur-xl active:scale-95 transition-all cursor-pointer"
            title="Settings"
          >
            {connectionFeedback.phase === 'connecting' ? (
              <>
                <Loader2 className="w-3 h-3 text-emerald-400 animate-spin" />
                <span>Connecting...</span>
              </>
            ) : (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" />
                <span>
                  {connectionFeedback.phase === 'blocked-cleartext'
                    ? 'Local Wi-Fi blocked'
                    : 'Offline'}
                </span>
              </>
            )}
          </button>
        </div>
      )}

      {/* Subtle Waiting-for-PC Pill on Android / remote join when room has 0 peers */}
      {isConnected &&
        !needsPairing &&
        connectedDevices.length === 0 &&
        (currentPlatform === 'android' || Boolean(remotePcTarget && !isElectron)) &&
        !statusToast && (
          <div className="fixed top-12 left-1/2 -translate-x-1/2 z-40">
            <button
              onClick={() => setIsTroubleshootOpen(true)}
              className="px-2.5 py-0.5 bg-[#1c1c1e]/85 hover:bg-[#2c2c2e] text-neutral-200 text-[11px] font-medium rounded-full shadow-md flex items-center gap-1.5 backdrop-blur-xl active:scale-95 transition-all cursor-pointer"
              title="Settings"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span>
                Waiting for PC{sessionId !== 'DEFAULT' ? ` · ${sessionId}` : ''}
              </span>
            </button>
          </div>
        )}

      {/* Compact SwiftUI Toast */}
      {statusToast && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-50 pointer-events-none animate-in fade-in slide-in-from-top-1">
          <div className="px-3 py-1 bg-[#1c1c1e]/90 text-neutral-100 text-[11px] font-medium rounded-full shadow-lg flex items-center gap-1.5 backdrop-blur-xl">
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            <span>{statusToast.message}</span>
          </div>
        </div>
      )}

      {/* Compact SwiftUI Buzz Pill */}
      {buzzNotification && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-50 pointer-events-none">
          <div className="px-3 py-1 bg-[#1c1c1e]/90 text-neutral-100 text-[11px] font-medium rounded-full shadow-lg flex items-center gap-1.5 backdrop-blur-xl">
            <Bell className="w-3 h-3 text-neutral-300" />
            <span>{buzzNotification}</span>
          </div>
        </div>
      )}

      {/* Desktop App (Windows Notepad / Legal Pad) */}
      {currentPlatform === 'windows' ? (
        <WindowsApp
          note={note}
          sessionId={sessionId}
          connectedDevices={connectedDevices}
          history={history}
          lanIp={lanIp}
          lanPort={lanPort}
          pin={pin}
          isInternetRoom={isInternetRoom}
          onTextChange={handleTextChange}
          onColorChange={handleColorChange}
          onFontSizeChange={handleFontSizeChange}
          onSaveToHistory={handleSaveToHistory}
          onRestoreClip={handleRestoreClip}
          onDeleteClip={handleDeleteClip}
          onClearHistory={handleClearHistory}
          onBuzzDevices={handleBuzzDevices}
          onOpenLanModal={() => setIsLanModalOpen(true)}
          onOpenTroubleshoot={() => setIsTroubleshootOpen(true)}
          onNewNote={handleNewNote}
          remoteTypingDevice={remoteTypingDevice}
          sharedFiles={activeNoteFiles}
          allFiles={allKnownFiles}
          fileTransfers={fileTransfers}
          savedFiles={savedFiles}
          onAttachFiles={handleAttachFiles}
          onPickNativeFiles={nativeSharePickerHandler}
          onDownloadFile={(file) => handleDownloadFile(file, false)}
          onOpenFile={handleOpenFile}
          onRemoveFile={handleRemoveFile}
          onCancelTransfer={handleCancelTransfer}
          theme={activeTheme}
          liveTypeEnabled={liveTypeEnabled}
          onToggleLiveType={isElectron ? handleToggleLiveType : undefined}
          onScanText={isElectron ? handleDesktopOcr : undefined}
          isScanningText={isScanningOcr}
        />
      ) : (
        /* Android App (Mobile Notepad / Legal Pad) */
        <AndroidApp
          note={note}
          sessionId={sessionId}
          connectedDevices={connectedDevices}
          history={history}
          pin={pin}
          onTextChange={handleTextChange}
          onColorChange={handleColorChange}
          onSaveToHistory={handleSaveToHistory}
          onRestoreClip={handleRestoreClip}
          onDeleteClip={handleDeleteClip}
          onClearHistory={handleClearHistory}
          onBuzzDevices={handleBuzzDevices}
          onOpenScanner={() => setIsScannerOpen(true)}
          onOpenAndroidHost={hasNativeAndroidHost ? handleOpenAndroidHost : undefined}
          isAndroidHosting={Boolean(androidHostInfo)}
          onOpenPinModal={() => setIsPinModalOpen(true)}
          onOpenTroubleshoot={() => setIsTroubleshootOpen(true)}
          onNewNote={handleNewNote}
          onOpenPermissions={() => setIsPermissionsOpen(true)}
          remoteTypingDevice={remoteTypingDevice}
          sharedFiles={activeNoteFiles}
          allFiles={allKnownFiles}
          fileTransfers={fileTransfers}
          savedFiles={savedFiles}
          onAttachFiles={handleAttachFiles}
          onPickNativeFiles={nativeSharePickerHandler}
          onDownloadFile={(file) => handleDownloadFile(file, false)}
          onOpenFile={handleOpenFile}
          onRemoveFile={handleRemoveFile}
          onCancelTransfer={handleCancelTransfer}
          theme={activeTheme}
          onOpenOcrScanner={() => setIsOcrScannerOpen(true)}
        />
      )}

      {/* Desktop: Displays pairing QR code (#k= E2EE key), PIN, E2EE controls, Internet Room mode, connected devices, and Join PC tab */}
      <LanDirectModal
        isOpen={isLanModalOpen}
        onClose={() => setIsLanModalOpen(false)}
        lanIp={lanIp}
        lanPort={lanPort}
        pin={pin}
        sessionId={sessionId}
        isElectron={isElectron}
        isConnected={isConnected}
        cloudRelayUrl={cloudRelayUrl}
        onStartInternetHost={handleStartInternetHost}
        allIps={allIps}
        onSelectIp={(ip) => {
          setLanIp(ip);
          safeStorageSet('clipsync_lan_ip', ip);
          setWsRetryTrigger((prev) => prev + 1);
          showToast(`PC IP switched to ${ip}`, 'info');
        }}
        onRegeneratePin={handleRegeneratePin}
        onRegenerateRoom={isInternetRoom ? handleRegenerateRoom : undefined}
        isHostedWeb={isHostedHttpsBrowser()}
        onOpenTroubleshoot={() => setIsTroubleshootOpen(true)}
        connectedClients={connectedDevices.length}
        connectedDeviceList={connectedDevices}
        onKickDevice={handleKickDevice}
        e2eeEnabled={isE2eeActive}
        e2eeKey={e2eeKey}
        onToggleE2ee={handleToggleE2ee}
        onRegenerateE2eeKey={handleRegenerateE2eeKey}
        remotePcTarget={remotePcTarget}
        onJoinRemotePc={handleJoinRemotePc}
        onReturnToLocalHost={handleReturnToLocalHost}
        isAndroidHost={Boolean(androidHostInfo)}
        onStopAndroidHost={androidHostInfo ? handleStopAndroidHost : undefined}
      />

      {/* Android: Camera scanner with live scan & connection feedback */}
      <QrScannerModal
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        onScanSuccess={handleQrScanSuccess}
        onManualConnect={handleQrScanSuccess}
        connectionFeedback={connectionFeedback}
        onOpenTroubleshoot={() => setIsTroubleshootOpen(true)}
        onRetryConnect={() => setWsRetryTrigger((prev) => prev + 1)}
        soundEnabled={soundEnabled}
      />

      {/* In-App File Viewer Modal (Photos, Videos, Audio, Text + Open in Device App) */}
      <FilePreviewModal
        isOpen={Boolean(previewState)}
        file={previewState?.file || null}
        savedRecord={previewState?.file ? savedFiles[previewState.file.id] : null}
        previewUrl={previewState?.localObjectUrl || null}
        onClose={closeFilePreview}
        onOpenOnDevice={handleOpenOnDevice}
        onRevealInFolder={handleRevealInFolder}
        onRedownload={(file) => handleDownloadFile(file, true)}
      />

      {/* Security Pairing PIN Modal */}
      <PinModal
        isOpen={isPinModalOpen}
        onClose={() => setIsPinModalOpen(false)}
        onSubmitPin={handlePinSubmit}
        errorMessage={pinErrorMessage}
        targetDeviceName="Windows PC"
      />

      {/* Settings & Network Diagnostics Modal (includes Download Save Location) */}
      <TroubleshootModal
        isOpen={isTroubleshootOpen}
        onClose={() => setIsTroubleshootOpen(false)}
        lanIp={remotePcTarget ? remotePcTarget.host : lanIp}
        lanPort={remotePcTarget ? remotePcTarget.port : lanPort}
        pin={pin}
        sessionId={sessionId}
        e2eeKey={e2eeKey}
        e2eeEnabled={isE2eeActive}
        onUpdateTarget={(newIp, newPort, newPin, newKey, newRoom) => {
          suppressReconnectRef.current = false;
          const cleanRoom = typeof newRoom === 'string' ? sanitizeRoomId(newRoom) : '';
          if (currentPlatform === 'windows' && isElectron && newIp !== lanIp && newIp !== '127.0.0.1') {
            const hasScheme = /^(https?|wss?):\/\//i.test(newIp);
            handleJoinRemotePc(
              hasScheme ? newIp : `${newIp}:${newPort}`,
              newPin,
              newKey,
              cleanRoom || undefined
            );
            return;
          }
          setLanIp(newIp);
          safeStorageSet('clipsync_lan_ip', newIp);
          setLanPort(newPort);
          safeStorageSet('clipsync_lan_port', String(newPort));
          const resolvedRoom = cleanRoom || 'DEFAULT';
          setSessionId(resolvedRoom);
          safeStorageSet('clipsync_room', resolvedRoom);
          if (newPin) {
            pinRef.current = newPin;
            setPin(newPin);
            safeStorageSet('clipsync_pin', newPin);
          }
          if (typeof newKey === 'string') {
            const cleanKey = newKey.trim();
            setE2eeKey(cleanKey);
            safeStorageSet('clipsync_e2ee_key', cleanKey);
            const enable = Boolean(cleanKey && isWebCryptoAvailable());
            setE2eeEnabled(enable);
            safeStorageSet('clipsync_e2ee_enabled', String(enable));
          }
          setNeedsPairing(false);
          setWsRetryTrigger((prev) => prev + 1);
          showToast('Settings updated', 'success');
        }}
        onOpenPrivacy={() => setIsPrivacyOpen(true)}
        appVersion={appVersion}
        skippedVersion={skippedVersion}
        onCheckForUpdates={IS_PLAY_STORE_BUILD ? undefined : handleCheckForUpdates}
        themeStyle={themeStyle}
        themeColor={themeColor}
        onChangeTheme={handleChangeTheme}
      />

      {/* Android: Permissions Checklist Modal */}
      <PermissionsModal
        isOpen={isPermissionsOpen}
        onClose={() => setIsPermissionsOpen(false)}
        onOpenPrivacy={() => setIsPrivacyOpen(true)}
      />

      {/* In-App Privacy Policy Modal */}
      <PrivacyPolicyModal
        isOpen={isPrivacyOpen}
        onClose={() => setIsPrivacyOpen(false)}
      />

      {/* Android: Full-screen Camera Text Scanner (Offline ML Kit OCR) */}
      <OcrScannerModal
        isOpen={isOcrScannerOpen}
        onClose={() => setIsOcrScannerOpen(false)}
        onTextExtracted={appendExtractedOcrText}
      />

      {/* GitHub Releases Update Alert Modal (Windows PC & direct GitHub APK only) */}
      {!IS_PLAY_STORE_BUILD && (
        <UpdateModal
          isOpen={isUpdateModalOpen}
          release={availableUpdate}
          platform={currentPlatform}
          isElectron={isElectron}
          onClose={() => setIsUpdateModalOpen(false)}
          onSkipVersion={handleSkipUpdate}
          onDownloadStart={handleInstallUpdate}
        />
      )}
    </div>
  );
}
