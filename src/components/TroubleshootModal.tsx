import React, { useState, useEffect } from 'react';
import {
  ArrowLeft,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Lock,
  Eye,
  EyeOff,
  ArrowDownToLine,
  FolderOpen,
  Palette,
  RotateCcw,
  Wifi,
} from 'lucide-react';
import {
  THEME_COLORS,
  THEME_STYLES,
  ThemeColorId,
  ThemeStyleId,
} from '../utils/themes';
import { SaveLocationInfo } from '../types';
import {
  getEffectiveSaveLocation,
  pickNativeSaveFolder,
  resetNativeSaveLocation,
  setAndroidSavePreset,
} from '../utils/p2pFiles';
import {
  IS_PLAY_STORE_BUILD,
  UpdateCheckResult,
  getConfiguredGitHubRepo,
  setConfiguredGitHubRepo,
  parseGitHubRepo,
} from '../utils/updater';
import { extractKeyFromUrl } from '../utils/crypto';

interface TroubleshootModalProps {
  isOpen: boolean;
  onClose: () => void;
  lanIp: string;
  lanPort: number;
  pin: string;
  sessionId?: string;
  e2eeKey?: string;
  e2eeEnabled?: boolean;
  onUpdateTarget?: (ip: string, port: number, pin: string, e2eeKey?: string, room?: string) => void;
  onOpenPrivacy?: () => void;
  appVersion?: string;
  skippedVersion?: string;
  onCheckForUpdates?: (repoOverride?: string) => Promise<UpdateCheckResult>;
  themeStyle?: ThemeStyleId;
  themeColor?: ThemeColorId;
  onChangeTheme?: (style: ThemeStyleId, color: ThemeColorId) => void;
}

function sanitizeRoom(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
}

function tryParseInviteLink(raw: string): {
  host: string;
  port?: string;
  room?: string;
  pin?: string;
  key?: string;
} | null {
  const trimmed = raw.trim();
  if (!/^(https?|wss?):\/\//i.test(trimmed)) return null;
  if (!trimmed.includes('?') && !trimmed.includes('#')) return null;
  try {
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
    const port = isHttps
      ? url.port || (explicitPort && explicitPort !== '8432' ? explicitPort : '443')
      : explicitPort || url.port || '8432';
    const room = sanitizeRoom(url.searchParams.get('room') || '') || undefined;
    const pin = (url.searchParams.get('pin') || '').replace(/\D/g, '').slice(0, 4) || undefined;
    const key = extractKeyFromUrl(trimmed) || undefined;
    if (!room && !pin && !key && !explicitHost && !explicitPort) return null;
    return { host, port, room, pin, key };
  } catch {
    return null;
  }
}

function buildHealthCheckUrl(rawHost: string, rawPort: string): string | null {
  const trimmed = rawHost.trim();
  if (!trimmed) return null;

  try {
    if (/^(https?|wss?):\/\//i.test(trimmed)) {
      const httpLike = trimmed.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
      const parsed = new URL(httpLike);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return `${parsed.origin}/api/health`;
    }

    const parsedPort = parseInt(rawPort.trim(), 10) || 8432;
    const protocol = parsedPort === 443 ? 'https' : 'http';
    const parsed = new URL(`${protocol}://${trimmed}:${parsedPort}/api/health`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const TroubleshootModal: React.FC<TroubleshootModalProps> = ({
  isOpen,
  onClose,
  lanIp,
  lanPort,
  pin,
  sessionId = 'DEFAULT',
  e2eeKey = '',
  e2eeEnabled = false,
  onUpdateTarget,
  onOpenPrivacy,
  appVersion = '1.0.0',
  skippedVersion = '',
  onCheckForUpdates,
  themeStyle = 'notepad',
  themeColor = 'default',
  onChangeTheme,
}) => {
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  const [editIp, setEditIp] = useState(lanIp);
  const [editPort, setEditPort] = useState(String(lanPort));
  const [editRoom, setEditRoom] = useState(sessionId !== 'DEFAULT' ? sessionId : '');
  const [editPin, setEditPin] = useState(pin);
  const [editKey, setEditKey] = useState(e2eeKey);
  const [showKey, setShowKey] = useState(false);

  // Manual GitHub update checker state (disabled on Play Store builds)
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<{ text: string; tone: 'muted' | 'ok' | 'warn' } | null>(
    null
  );
  const [showRepoInput, setShowRepoInput] = useState(false);
  const [repoInput, setRepoInput] = useState('');
  const [saveLocation, setSaveLocation] = useState<SaveLocationInfo>({
    mode: 'browser',
    label: 'Downloads',
    isCustom: false,
    canChange: false,
  });
  const [pickingFolder, setPickingFolder] = useState(false);
  const [scanningLan, setScanningLan] = useState(false);
  const [discoveredPcs, setDiscoveredPcs] = useState<Array<{ ip: string; port: number; name: string }>>([]);
  const [lanScanDone, setLanScanDone] = useState(false);
  const isElectronApp =
    typeof window !== 'undefined' && Boolean((window as any).electronAPI?.isElectron);
  const [showDesktopConn, setShowDesktopConn] = useState(!isElectronApp);
  const hasNativeLanDiscovery =
    typeof window !== 'undefined' && typeof (window as any).NoteJotterLan?.discoverHosts === 'function';

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    getEffectiveSaveLocation().then((info) => {
      if (active) setSaveLocation(info);
    });
    const onNativeFolderChanged = () => {
      setPickingFolder(false);
      getEffectiveSaveLocation().then((info) => {
        if (active) setSaveLocation(info);
      });
    };
    window.addEventListener('notejotter:save-location-changed', onNativeFolderChanged);
    return () => {
      active = false;
      window.removeEventListener('notejotter:save-location-changed', onNativeFolderChanged);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      setEditIp(lanIp);
      setEditPort(String(lanPort));
      setEditRoom(sessionId && sessionId !== 'DEFAULT' ? sessionId : '');
      setEditPin(pin);
      setEditKey(e2eeKey);
      setShowKey(false);
      setTestStatus('idle');
      setUpdateMsg(null);
      setCheckingUpdate(false);
      setScanningLan(false);
      setDiscoveredPcs([]);
      setLanScanDone(false);
      setShowDesktopConn(!isElectronApp);
      if (!IS_PLAY_STORE_BUILD) {
        const existingRepo = getConfiguredGitHubRepo();
        setRepoInput(existingRepo);
        setShowRepoInput(false);
      }
    }
  }, [isOpen, lanIp, lanPort, pin, sessionId, e2eeKey]);

  if (!isOpen) return null;

  const isUrlMode = /^(https?|wss?):\/\//i.test(editIp.trim());
  const showRoomField = isUrlMode || Boolean(editRoom.trim());
  const isFullPageMobile =
    typeof window !== 'undefined' &&
    !(window as any).electronAPI?.isElectron &&
    (Boolean((window as any).Capacitor) || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));

  const handleAddressChange = (val: string) => {
    const parsed = tryParseInviteLink(val);
    if (parsed) {
      setEditIp(parsed.host);
      if (parsed.port) setEditPort(parsed.port);
      setEditRoom(parsed.room || '');
      if (parsed.pin) setEditPin(parsed.pin);
      if (parsed.key) setEditKey(parsed.key);
      return;
    }
    setEditIp(val);
  };

  const runLanDiscovery = () => {
    const bridge = (window as any).NoteJotterLan;
    if (!bridge || typeof bridge.discoverHosts !== 'function') return;
    setScanningLan(true);
    setLanScanDone(false);
    setTimeout(() => {
      try {
        const raw = bridge.discoverHosts(900);
        const parsed = JSON.parse(raw || '[]');
        if (Array.isArray(parsed)) {
          setDiscoveredPcs(
            parsed.filter(
              (h: any) => h && typeof h.ip === 'string' && typeof h.port === 'number'
            )
          );
        } else {
          setDiscoveredPcs([]);
        }
      } catch {
        setDiscoveredPcs([]);
      } finally {
        setScanningLan(false);
        setLanScanDone(true);
      }
    }, 20);
  };

  const runNetworkDiagnostic = async () => {
    const healthUrl = buildHealthCheckUrl(editIp, editPort);
    if (!healthUrl) {
      setTestStatus('failed');
      return;
    }

    setTestStatus('testing');
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(healthUrl, {
        mode: 'cors',
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      setTestStatus(res.ok ? 'success' : 'failed');
    } catch {
      setTestStatus('failed');
    }
  };

  const saveSettingsNow = () => {
    if (onUpdateTarget) {
      const parsed = tryParseInviteLink(editIp);
      const cleanIp = parsed ? parsed.host : editIp.trim();
      const defaultPort = /^(https|wss):\/\//i.test(cleanIp) ? 443 : 8432;
      const cleanPort = parseInt((parsed?.port || editPort).trim(), 10) || defaultPort;
      const cleanPin = (parsed?.pin || editPin).trim();
      const cleanKey = (parsed?.key !== undefined ? parsed.key : editKey).trim();
      const cleanRoom = sanitizeRoom(parsed?.room !== undefined ? parsed.room : editRoom);
      onUpdateTarget(cleanIp, cleanPort, cleanPin, cleanKey, cleanRoom);
      onClose();
    }
  };

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    saveSettingsNow();
  };

  const handleManualUpdateCheck = async () => {
    if (IS_PLAY_STORE_BUILD || !onCheckForUpdates) return;

    let repoToCheck = getConfiguredGitHubRepo();
    if (showRepoInput && repoInput.trim()) {
      const parsed = parseGitHubRepo(repoInput.trim());
      if (!parsed) {
        setUpdateMsg({ text: 'Enter owner/repo or GitHub URL', tone: 'warn' });
        return;
      }
      setConfiguredGitHubRepo(parsed);
      setRepoInput(parsed);
      repoToCheck = parsed;
      setShowRepoInput(false);
    }

    if (!repoToCheck) {
      setShowRepoInput(true);
      setUpdateMsg({ text: 'Paste your GitHub repo link', tone: 'muted' });
      return;
    }

    setCheckingUpdate(true);
    setUpdateMsg(null);
    const result = await onCheckForUpdates(repoToCheck);
    setCheckingUpdate(false);

    if (result.status === 'update-available') {
      onClose();
    } else if (result.status === 'up-to-date') {
      setUpdateMsg({ text: `Up to date (v${result.currentVersion})`, tone: 'ok' });
    } else if (result.status === 'offline') {
      setUpdateMsg({ text: 'Offline — check when connected', tone: 'muted' });
    } else if (result.status === 'unconfigured') {
      setShowRepoInput(true);
      setUpdateMsg({ text: 'Paste your GitHub repo link', tone: 'muted' });
    } else if (result.status === 'error') {
      setUpdateMsg({ text: result.message, tone: 'warn' });
    }
  };

  return (
    <div
      className={
        isFullPageMobile
          ? 'fixed inset-0 z-50 bg-[#121214] text-neutral-100 flex flex-col select-none animate-in fade-in duration-150'
          : 'fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in'
      }
      onClick={isFullPageMobile ? undefined : onClose}
    >
      {isFullPageMobile && (
        <header className="shrink-0 px-4 py-3 border-b border-white/[0.08] bg-[#18181b]/95 backdrop-blur-xl flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            aria-label="Back"
            className="w-9 h-9 rounded-full bg-white/[0.07] hover:bg-white/15 active:scale-95 flex items-center justify-center text-neutral-100 transition-all cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-white tracking-tight">Settings</span>
            {e2eeEnabled && <Lock className="w-3.5 h-3.5 text-emerald-400" />}
          </div>
          <button
            type="button"
            onClick={saveSettingsNow}
            className="px-3.5 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-xs font-semibold text-white transition-all cursor-pointer"
          >
            Save
          </button>
        </header>
      )}

      <div
        className={
          isFullPageMobile
            ? 'flex-1 overflow-y-auto px-4 py-4'
            : 'w-full max-w-[min(340px,calc(100vw-24px))] max-h-[90vh] overflow-y-auto bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl p-4 text-neutral-100 space-y-3 select-none'
        }
        onClick={(e) => e.stopPropagation()}
      >
        <div className={isFullPageMobile ? 'w-full max-w-md mx-auto space-y-4 pb-8' : 'space-y-3'}>
          {!isFullPageMobile && (
            <div className="flex items-center justify-between">
              <span className="w-10" aria-hidden="true" />
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-neutral-200 tracking-tight">
                  Settings
                </span>
                {e2eeEnabled && <Lock className="w-3 h-3 text-emerald-400" />}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="text-[11px] font-medium text-neutral-400 hover:text-white transition-colors cursor-pointer w-10 text-right"
              >
                Done
              </button>
            </div>
          )}

          {isElectronApp && !showDesktopConn ? (
            <button
              type="button"
              onClick={() => setShowDesktopConn(true)}
              className="w-full px-3 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] text-[11px] font-medium text-neutral-300 flex items-center justify-between transition-all cursor-pointer"
            >
              <span>Advanced / Remote Connection</span>
              <span className="font-mono text-[10px] text-neutral-400">{editIp || 'LAN'}</span>
            </button>
          ) : (
          <form
            onSubmit={handleSaveSettings}
            className={
              isFullPageMobile
                ? 'bg-[#1c1c1e] border border-white/[0.07] rounded-2xl p-4 space-y-3'
                : 'space-y-2'
            }
          >
            {isFullPageMobile && (
              <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                Connection
              </p>
            )}
          <div className="grid grid-cols-3 gap-1.5">
            <input
              type="text"
              value={editIp}
              onChange={(e) => handleAddressChange(e.target.value)}
              placeholder="IP, https://, or link"
              autoComplete="off"
              spellCheck={false}
              className="col-span-2 px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[11px] text-white outline-none placeholder:text-neutral-500"
            />
            <input
              type="text"
              value={editPort}
              onChange={(e) => setEditPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
              placeholder={isUrlMode ? '443' : '8432'}
              disabled={isUrlMode}
              className="col-span-1 px-2 py-1.5 bg-white/[0.07] disabled:opacity-40 rounded-xl font-mono text-[11px] text-white text-center outline-none placeholder:text-neutral-500"
            />
          </div>

          {hasNativeLanDiscovery && (
            <div className="space-y-1">
              <button
                type="button"
                onClick={runLanDiscovery}
                disabled={scanningLan}
                className="w-full py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-50 active:scale-[0.98] text-emerald-300 rounded-xl text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-all"
              >
                <Wifi className={`w-3 h-3 ${scanningLan ? 'animate-pulse' : ''}`} />
                <span>{scanningLan ? 'Scanning Wi-Fi...' : 'Find PC on Wi-Fi'}</span>
              </button>
              {discoveredPcs.length > 0 && (
                <div className="space-y-1">
                  {discoveredPcs.map((pc) => (
                    <button
                      key={`${pc.ip}:${pc.port}`}
                      type="button"
                      onClick={() => {
                        setEditIp(pc.ip);
                        setEditPort(String(pc.port));
                        setEditRoom('');
                        setTestStatus('idle');
                      }}
                      className="w-full px-2.5 py-1.5 bg-white/[0.07] hover:bg-white/15 rounded-xl text-left flex items-center justify-between gap-2 cursor-pointer transition-all"
                    >
                      <span className="text-[11px] font-medium text-neutral-100 truncate">
                        {pc.name}
                      </span>
                      <span className="font-mono text-[10px] text-emerald-300 shrink-0">
                        {pc.ip}:{pc.port}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {lanScanDone && discoveredPcs.length === 0 && (
                <p className="text-[10px] text-neutral-400 text-center">
                  No PC found on this Wi-Fi — open NoteJotter on PC
                </p>
              )}
            </div>
          )}

          {showRoomField && (
            <input
              type="text"
              value={editRoom}
              onChange={(e) => setEditRoom(sanitizeRoom(e.target.value))}
              placeholder="Room ID (for hosted https://)"
              autoComplete="off"
              spellCheck={false}
              className="w-full px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[11px] text-white tracking-wider uppercase outline-none placeholder:text-neutral-500 placeholder:normal-case placeholder:tracking-normal"
            />
          )}

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={editPin}
              onChange={(e) => setEditPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="PIN"
              autoComplete="off"
              className="w-20 px-2 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[11px] text-amber-300 font-bold tracking-widest text-center outline-none placeholder:text-neutral-500"
            />
            <button
              type="button"
              onClick={runNetworkDiagnostic}
              disabled={testStatus === 'testing' || !editIp.trim()}
              className="flex-1 py-1.5 bg-white/[0.07] hover:bg-white/15 disabled:opacity-40 active:scale-[0.98] text-neutral-200 rounded-xl text-xs font-medium flex items-center justify-center gap-1 cursor-pointer transition-all"
            >
              <RefreshCw className={`w-3 h-3 ${testStatus === 'testing' ? 'animate-spin' : ''}`} />
              <span>Ping</span>
            </button>
          </div>

          {/* Optional E2EE Key Row */}
          <div className="space-y-1">
            <div className="flex items-center justify-between px-0.5">
              <span className="flex items-center gap-1 text-[10px] text-neutral-400">
                <Lock className="w-2.5 h-2.5 text-emerald-400" />
                <span>E2EE Key</span>
              </span>
              {editKey && (
                <button
                  type="button"
                  onClick={() => setEditKey('')}
                  className="text-[10px] text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
            <div className="flex items-center bg-white/[0.07] rounded-xl px-2.5 py-1.5 gap-1.5">
              <input
                type={showKey ? 'text' : 'password'}
                value={editKey}
                onChange={(e) => setEditKey(e.target.value)}
                placeholder="Optional key or passphrase"
                autoComplete="off"
                spellCheck={false}
                className="flex-1 min-w-0 bg-transparent font-mono text-[11px] text-white outline-none placeholder:text-neutral-500"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                title={showKey ? 'Hide key' : 'Show key'}
                className="text-neutral-400 hover:text-white transition-colors cursor-pointer shrink-0"
              >
                {showKey ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {testStatus === 'success' && (
            <div className="flex items-center justify-center gap-1 text-[11px] text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>Reachable</span>
            </div>
          )}
          {testStatus === 'failed' && (
            <div className="flex items-center justify-center gap-1 text-[10px] text-red-400">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Blocked by Firewall or Wi-Fi</span>
            </div>
          )}

          {!isFullPageMobile && (
            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => (isElectronApp ? setShowDesktopConn(false) : onClose())}
                className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 transition-all cursor-pointer"
              >
                {isElectronApp ? 'Hide' : 'Close'}
              </button>
              <button
                type="submit"
                className="py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-xs font-semibold text-white transition-all cursor-pointer"
              >
                Save
              </button>
            </div>
          )}
        </form>
          )}

        {/* Minimalist Appearance (Theme Style + Color Tint) */}
        {onChangeTheme && (
          <div
            className={
              isFullPageMobile
                ? 'bg-[#1c1c1e] border border-white/[0.07] rounded-2xl p-4 space-y-3'
                : 'pt-2 border-t border-white/[0.08] space-y-2'
            }
          >
            <div className="flex items-center justify-between px-0.5 text-[10px] text-neutral-400">
              <span className="inline-flex items-center gap-1 font-medium">
                <Palette className="w-3 h-3 text-emerald-400" />
                <span>Appearance</span>
              </span>
              <span className="text-[10px] text-neutral-500">
                {THEME_STYLES.find((s) => s.id === themeStyle)?.label}
              </span>
            </div>

            {/* 5 Mainstream Notepad Styles */}
            <div className="grid grid-cols-5 gap-1.5">
              {THEME_STYLES.map((st) => {
                const active = st.id === themeStyle;
                return (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => onChangeTheme(st.id, themeColor)}
                    title={st.label}
                    className={`flex flex-col items-center gap-1 p-1 rounded-xl border transition-all cursor-pointer active:scale-95 ${
                      active
                        ? 'border-emerald-400 bg-white/10'
                        : 'border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.08]'
                    }`}
                  >
                    <span
                      className="w-full h-6 rounded-lg overflow-hidden border border-black/20 flex flex-col"
                      style={{ backgroundColor: st.previewBg }}
                    >
                      <span
                        className="w-full h-2 block"
                        style={{ backgroundColor: st.previewHeader }}
                      />
                    </span>
                    <span className="text-[9px] font-medium text-neutral-300 truncate w-full text-center leading-tight">
                      {st.label.split(' ')[0]}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 6 Minimalist Color Tints for the Active Theme */}
            <div className="flex items-center justify-between gap-1.5 pt-0.5">
              {THEME_COLORS.map((col) => {
                const active = col.id === themeColor;
                return (
                  <button
                    key={col.id}
                    type="button"
                    onClick={() => onChangeTheme(themeStyle, col.id)}
                    title={col.label}
                    aria-label={`Color ${col.label}`}
                    className={`flex-1 h-6 rounded-full flex items-center justify-center transition-all cursor-pointer active:scale-95 ${
                      active ? 'ring-2 ring-white ring-offset-2 ring-offset-[#1c1c1e]' : 'opacity-80 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: col.swatch }}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* Download Save Location (Default: Downloads on mobile & desktop) */}
        <div
          className={
            isFullPageMobile
              ? 'bg-[#1c1c1e] border border-white/[0.07] rounded-2xl p-4 space-y-2.5'
              : 'pt-2 border-t border-white/[0.08] space-y-1.5'
          }
        >
          <div className="flex items-center justify-between px-0.5 text-[10px] text-neutral-400">
            <span className="inline-flex items-center gap-1">
              <FolderOpen className="w-2.5 h-2.5 text-emerald-400" />
              <span>Save files to</span>
            </span>
            {saveLocation.canChange && (saveLocation.isCustom || saveLocation.mode === 'subfolder') && (
              <button
                type="button"
                onClick={async () => {
                  const reset = await resetNativeSaveLocation();
                  if (reset) setSaveLocation(reset);
                }}
                className="inline-flex items-center gap-0.5 text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                <span>Default</span>
              </button>
            )}
          </div>

          {saveLocation.presets && saveLocation.canChange ? (
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-1 p-0.5 bg-white/[0.06] rounded-xl">
                {saveLocation.presets.map((preset) => {
                  const isActive =
                    (preset.id === 'downloads' && saveLocation.mode === 'default') ||
                    (preset.id === 'downloads_notejotter' && saveLocation.mode === 'subfolder');
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={async () => {
                        const updated = await setAndroidSavePreset(preset.id);
                        if (updated) setSaveLocation(updated);
                      }}
                      className={`py-1 px-1.5 rounded-lg text-[10px] font-medium truncate transition-all cursor-pointer ${
                        isActive
                          ? 'bg-white/18 text-white shadow-sm'
                          : 'text-neutral-400 hover:text-neutral-200'
                      }`}
                    >
                      {preset.id === 'downloads' ? 'Downloads' : 'NoteJotter'}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center justify-between gap-1.5 bg-white/[0.07] rounded-xl px-2.5 py-1.5">
                <span
                  className="text-[10px] font-mono text-neutral-200 truncate min-w-0 flex-1"
                  title={saveLocation.label}
                >
                  {saveLocation.label}
                </span>
                <button
                  type="button"
                  disabled={pickingFolder}
                  onClick={async () => {
                    setPickingFolder(true);
                    const updated = await pickNativeSaveFolder();
                    if (updated) {
                      setSaveLocation(updated);
                      setPickingFolder(false);
                    } else {
                      setTimeout(() => setPickingFolder(false), 1500);
                    }
                  }}
                  className="px-2 py-0.5 rounded-md bg-white/12 hover:bg-white/22 active:scale-95 text-[10px] font-medium text-white shrink-0 transition-all cursor-pointer"
                >
                  {pickingFolder ? 'Opening...' : 'Choose'}
                </button>
              </div>
            </div>
          ) : saveLocation.canChange ? (
            <div className="flex items-center justify-between gap-1.5 bg-white/[0.07] rounded-xl px-2.5 py-1.5">
              <span
                className="text-[10px] font-mono text-neutral-200 truncate min-w-0 flex-1"
                title={saveLocation.fullPath || saveLocation.label}
              >
                {saveLocation.label}
              </span>
              <button
                type="button"
                disabled={pickingFolder}
                onClick={async () => {
                  setPickingFolder(true);
                  const updated = await pickNativeSaveFolder();
                  if (updated) setSaveLocation(updated);
                  setPickingFolder(false);
                }}
                className="px-2 py-0.5 rounded-md bg-white/12 hover:bg-white/22 active:scale-95 text-[10px] font-medium text-white shrink-0 transition-all cursor-pointer"
              >
                {pickingFolder ? '...' : 'Change'}
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-1.5 bg-white/[0.05] rounded-xl px-2.5 py-1.5">
              <span className="text-[10px] font-mono text-neutral-300 truncate">
                Downloads
              </span>
              <span className="text-[9px] text-neutral-500 shrink-0">Browser default</span>
            </div>
          )}
        </div>

        {/* Manual Update Checker (Windows PC & direct GitHub APK only — stripped on Play Store AAB) */}
        {!IS_PLAY_STORE_BUILD && onCheckForUpdates && (
          <div
            className={
              isFullPageMobile
                ? 'bg-[#1c1c1e] border border-white/[0.07] rounded-2xl p-4 space-y-2.5'
                : 'pt-2 border-t border-white/[0.08] space-y-1.5'
            }
          >
            <div className="flex items-center justify-between px-0.5 text-[10px] text-neutral-400">
              <span>Version v{appVersion}</span>
              {skippedVersion ? (
                <span className="text-amber-300/80">Skipped v{skippedVersion}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowRepoInput((v) => !v)}
                  className="hover:text-neutral-200 transition-colors cursor-pointer"
                >
                  {showRepoInput ? 'Hide repo' : 'Source'}
                </button>
              )}
            </div>

            {showRepoInput && (
              <input
                type="text"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                placeholder="owner/repo or GitHub URL"
                autoComplete="off"
                spellCheck={false}
                className="w-full px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[10px] text-white outline-none placeholder:text-neutral-500"
              />
            )}

            <button
              type="button"
              onClick={handleManualUpdateCheck}
              disabled={checkingUpdate}
              className="w-full py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 disabled:opacity-40 active:scale-[0.98] text-[11px] font-medium text-neutral-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              {checkingUpdate ? (
                <RefreshCw className="w-3 h-3 animate-spin" />
              ) : (
                <ArrowDownToLine className="w-3 h-3 text-emerald-400" />
              )}
              <span>{checkingUpdate ? 'Checking...' : 'Check for Updates'}</span>
            </button>

            {updateMsg && (
              <p
                className={`text-[10px] text-center leading-snug ${
                  updateMsg.tone === 'ok'
                    ? 'text-emerald-400'
                    : updateMsg.tone === 'warn'
                    ? 'text-amber-300/90'
                    : 'text-neutral-400'
                }`}
              >
                {updateMsg.text}
              </p>
            )}
          </div>
        )}

        {/* Footer Version (Play Store) & Privacy Policy Link */}
        <div className="flex items-center justify-center gap-2 pt-0.5 text-[10px] text-neutral-400">
          {IS_PLAY_STORE_BUILD && <span>v{appVersion}</span>}
          {IS_PLAY_STORE_BUILD && onOpenPrivacy && <span>·</span>}
          {onOpenPrivacy && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenPrivacy();
              }}
              className="hover:text-neutral-200 transition-colors cursor-pointer"
            >
              Privacy Policy
            </button>
          )}
        </div>
        </div>
      </div>
    </div>
  );
};
