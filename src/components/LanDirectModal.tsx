import React, { useState, useEffect } from 'react';
import QRCode from 'qrcode';
import {
  Copy,
  Check,
  RefreshCw,
  ArrowRight,
  Lock,
  LockOpen,
  Smartphone,
  Monitor,
  Tablet,
  Eye,
  EyeOff,
  UserMinus,
  RotateCcw,
  Link2,
  Globe,
  Wifi,
  Loader2,
} from 'lucide-react';
import { ConnectedDevice } from '../types';
import { getShortKeyFingerprint } from '../utils/crypto';

interface LanDirectModalProps {
  isOpen: boolean;
  onClose: () => void;
  lanIp: string;
  lanPort: number;
  pin?: string;
  sessionId?: string;
  allIps?: Array<{ name: string; ip: string }>;
  onSelectIp?: (ip: string) => void;
  onUpdateLanTarget?: (target: string) => void;
  onRegeneratePin?: () => void;
  onRegenerateRoom?: () => void;
  isHostedWeb?: boolean;
  onOpenTroubleshoot?: () => void;
  isElectron: boolean;
  connectedClients: number;
  connectedDeviceList?: ConnectedDevice[];
  onKickDevice?: (deviceId: string, deviceName?: string) => void;
  e2eeEnabled?: boolean;
  e2eeKey?: string;
  onToggleE2ee?: () => void;
  onRegenerateE2eeKey?: () => void;
  remotePcTarget?: { host: string; port: number } | null;
  onJoinRemotePc?: (
    targetAddress: string,
    targetPin: string,
    targetKey?: string,
    targetRoom?: string
  ) => void;
  onReturnToLocalHost?: () => void;
  cloudRelayUrl?: string;
  onStartInternetHost?: (relayUrl: string) => void;
  isConnected?: boolean;
  isAndroidHost?: boolean;
  onStopAndroidHost?: () => void;
}

export const LanDirectModal: React.FC<LanDirectModalProps> = ({
  isOpen,
  onClose,
  lanIp,
  lanPort,
  pin = '4819',
  sessionId = 'DEFAULT',
  allIps,
  onSelectIp,
  onUpdateLanTarget,
  onRegeneratePin,
  onRegenerateRoom,
  isHostedWeb = false,
  onOpenTroubleshoot,
  isElectron,
  connectedClients,
  connectedDeviceList = [],
  onKickDevice,
  e2eeEnabled = false,
  e2eeKey = '',
  onToggleE2ee,
  onRegenerateE2eeKey,
  remotePcTarget = null,
  onJoinRemotePc,
  onReturnToLocalHost,
  cloudRelayUrl = '',
  onStartInternetHost,
  isConnected = false,
  isAndroidHost = false,
  onStopAndroidHost,
}) => {
  const remoteIsHttps = Boolean(
    remotePcTarget?.host && /^(https|wss):\/\//i.test(remotePcTarget.host)
  );
  const initialTab: 'host' | 'internet' | 'join' = isElectron
    ? remoteIsHttps
      ? 'internet'
      : remotePcTarget
        ? 'join'
        : 'host'
    : remotePcTarget && !remoteIsHttps
      ? 'join'
      : 'host';

  const [activeTab, setActiveTab] = useState<'host' | 'internet' | 'join'>(initialTab);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copiedField, setCopiedField] = useState<'ip' | 'pin' | 'key' | 'room' | 'link' | null>(null);
  const [targetInput, setTargetInput] = useState('');
  const [relayInput, setRelayInput] = useState(cloudRelayUrl);
  const [editingRelay, setEditingRelay] = useState(false);
  const [tunnelState, setTunnelState] = useState<{
    active: boolean;
    starting: boolean;
    url: string;
    provider: string;
    statusText?: string;
    downloadPercent?: number;
    error: string;
  }>({ active: false, starting: false, url: '', provider: '', statusText: '', downloadPercent: 0, error: '' });

  useEffect(() => {
    const api = typeof window !== 'undefined' ? (window as any).electronAPI : null;
    if (!api?.isElectron || typeof api.getTunnelStatus !== 'function') return;
    let mounted = true;
    api.getTunnelStatus().then((st: any) => {
      if (mounted && st) setTunnelState(st);
    }).catch(() => {});
    const unsub = api.onTunnelStatus?.((st: any) => {
      if (mounted && st) setTunnelState(st);
    });
    return () => {
      mounted = false;
      if (unsub) unsub();
    };
  }, [isOpen]);

  // Join PC form state
  const [joinAddress, setJoinAddress] = useState('');
  const [joinRoom, setJoinRoom] = useState('');
  const [joinPin, setJoinPin] = useState('');
  const [joinKey, setJoinKey] = useState('');
  const [showJoinKey, setShowJoinKey] = useState(false);

  useEffect(() => {
    if (isOpen) {
      const nextIsHttps = Boolean(
        remotePcTarget?.host && /^(https|wss):\/\//i.test(remotePcTarget.host)
      );
      setActiveTab(
        isElectron
          ? nextIsHttps
            ? 'internet'
            : remotePcTarget
              ? 'join'
              : 'host'
          : remotePcTarget && !nextIsHttps
            ? 'join'
            : 'host'
      );
      if (remotePcTarget) {
        const hasScheme = /^(https?|wss?):\/\//i.test(remotePcTarget.host);
        setJoinAddress(
          hasScheme ? remotePcTarget.host : `${remotePcTarget.host}:${remotePcTarget.port}`
        );
      } else {
        setJoinAddress('');
      }
      setRelayInput(cloudRelayUrl);
      setEditingRelay(false);
      setJoinRoom('');
      setJoinPin('');
      setJoinKey('');
      setShowJoinKey(false);
    }
  }, [isOpen, remotePcTarget, isElectron, cloudRelayUrl]);

  // Resolve active HTTPS origin whether running in a hosted browser OR in Windows .exe connected to an HTTPS room
  let remoteHttpsOrigin = '';
  let remoteHttpsHost = '';
  if (remoteIsHttps && remotePcTarget) {
    try {
      const parsed = new URL(remotePcTarget.host.replace(/^wss:\/\//i, 'https://'));
      remoteHttpsOrigin = parsed.origin;
      remoteHttpsHost = parsed.host;
    } catch {
      remoteHttpsOrigin = remotePcTarget.host.replace(/^wss:\/\//i, 'https://').replace(/\/+$/, '');
      remoteHttpsHost = remoteHttpsOrigin.replace(/^https?:\/\//i, '');
    }
  }

  const browserIsHttps =
    !isElectron && !isAndroidHost && typeof window !== 'undefined' && window.location.protocol === 'https:';
  const hasActiveDirectTunnel = Boolean(isElectron && tunnelState.active && tunnelState.url);
  const useTunnelForQr = activeTab === 'internet' && hasActiveDirectTunnel;
  const useHttps =
    activeTab === 'internet'
      ? Boolean(useTunnelForQr || remoteHttpsOrigin)
      : remoteIsHttps
        ? !isElectron
        : browserIsHttps;

  const hostToUse =
    lanIp && lanIp !== '127.0.0.1' && lanIp !== 'localhost'
      ? lanIp.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
      : typeof window !== 'undefined' && window.location.hostname !== 'localhost'
        ? window.location.hostname
        : '127.0.0.1';
  const portToUse = useHttps
    ? typeof window !== 'undefined' && browserIsHttps && window.location.port
      ? parseInt(window.location.port, 10)
      : 443
    : lanPort || 8432;

  const effectiveOrigin = useTunnelForQr
    ? tunnelState.url
    : remoteHttpsOrigin || (typeof window !== 'undefined' ? window.location.origin : `https://${hostToUse}`);

  const displayAddress = useHttps
    ? useTunnelForQr
      ? tunnelState.url.replace(/^https?:\/\//i, '')
      : remoteHttpsHost || (typeof window !== 'undefined' ? window.location.host : hostToUse)
    : `${hostToUse}:${portToUse}`;

  const qrOrigin = useHttps
    ? effectiveOrigin
    : `http://${hostToUse}:${portToUse}`;

  const keyFragment =
    e2eeEnabled && e2eeKey.trim() ? `#k=${encodeURIComponent(e2eeKey.trim())}` : '';

  const qrAddress = useHttps
    ? `${qrOrigin}/?room=${encodeURIComponent(sessionId)}&pin=${encodeURIComponent(pin)}${keyFragment}`
    : `${qrOrigin}/?room=${encodeURIComponent(sessionId)}&host=${encodeURIComponent(
        hostToUse
      )}&port=${portToUse}&pin=${encodeURIComponent(pin)}${keyFragment}`;

  const showingActiveQr =
    (activeTab === 'host' && (!isElectron || !remotePcTarget)) ||
    (activeTab === 'internet' && (remoteIsHttps || hasActiveDirectTunnel));

  useEffect(() => {
    if (isOpen && showingActiveQr && qrAddress) {
      QRCode.toDataURL(qrAddress, {
        width: 280,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0a0a0a',
          light: '#ffffff',
        },
      })
        .then((url) => setQrDataUrl(url))
        .catch(() => setQrDataUrl(''));
    }
  }, [isOpen, showingActiveQr, qrAddress]);

  if (!isOpen) return null;

  const handleCopyText = async (
    value: string,
    field: 'ip' | 'pin' | 'key' | 'room' | 'link'
  ) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1500);
    } catch {}
  };

  const handleLegacyConnect = (e: React.FormEvent) => {
    e.preventDefault();
    if (onUpdateLanTarget && targetInput.trim()) {
      onUpdateLanTarget(targetInput.trim());
      onClose();
    }
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onJoinRemotePc || !joinAddress.trim()) return;
    onJoinRemotePc(
      joinAddress.trim(),
      joinPin.trim(),
      joinKey.trim() || undefined,
      joinRoom.trim() || undefined
    );
    onClose();
  };

  const showRoomInputInJoin =
    /^(https|wss):\/\//i.test(joinAddress.trim()) && !/[?&]room=/i.test(joinAddress);

  const renderDeviceIcon = (deviceType: ConnectedDevice['deviceType']) => {
    if (deviceType === 'desktop') return <Monitor className="w-3 h-3 text-neutral-400 shrink-0" />;
    if (deviceType === 'tablet') return <Tablet className="w-3 h-3 text-neutral-400 shrink-0" />;
    return <Smartphone className="w-3 h-3 text-neutral-400 shrink-0" />;
  };

  const remoteDisplay = remotePcTarget
    ? /^(https?|wss?):\/\//i.test(remotePcTarget.host)
      ? remotePcTarget.host
      : `${remotePcTarget.host}:${remotePcTarget.port}`
    : '';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[260px] max-h-[90vh] flex flex-col overflow-hidden bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl text-neutral-100 select-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Top Tabs */}
        <div className="shrink-0 px-3.5 pt-3.5 pb-2">
        {/* Minimalist SwiftUI Segmented Switch: Wi-Fi | Internet | Join (Desktop) or Host | Join PC (Web) */}
        {isElectron && onStartInternetHost && onJoinRemotePc ? (
          <div className="grid grid-cols-3 p-0.5 bg-white/[0.07] rounded-xl gap-0.5">
            <button
              type="button"
              onClick={() => setActiveTab('host')}
              className={`py-1 rounded-[10px] text-[10px] font-semibold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                activeTab === 'host'
                  ? 'bg-white/15 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Wifi className="w-2.5 h-2.5" />
              <span>Wi-Fi</span>
              {!remotePcTarget && <span className="w-1 h-1 rounded-full bg-emerald-400" />}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('internet')}
              className={`py-1 rounded-[10px] text-[10px] font-semibold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                activeTab === 'internet'
                  ? 'bg-white/15 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Globe className="w-2.5 h-2.5" />
              <span>Internet</span>
              {remoteIsHttps && <span className="w-1 h-1 rounded-full bg-sky-400" />}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('join')}
              className={`py-1 rounded-[10px] text-[10px] font-semibold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                activeTab === 'join'
                  ? 'bg-white/15 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <span>Join</span>
              {remotePcTarget && !remoteIsHttps && (
                <span className="w-1 h-1 rounded-full bg-emerald-400" />
              )}
            </button>
          </div>
        ) : onJoinRemotePc ? (
          <div className="grid grid-cols-2 p-0.5 bg-white/[0.07] rounded-xl">
            <button
              type="button"
              onClick={() => setActiveTab('host')}
              className={`py-1 rounded-[10px] text-[11px] font-semibold transition-all cursor-pointer ${
                activeTab === 'host'
                  ? 'bg-white/15 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Host
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('join')}
              className={`py-1 rounded-[10px] text-[11px] font-semibold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                activeTab === 'join'
                  ? 'bg-white/15 text-white shadow-sm'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <span>Join PC</span>
              {remotePcTarget && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
            </button>
          </div>
        ) : null}
        </div>

        {/* Scrollable Middle Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-3.5 pb-2.5 space-y-2.5">
        {/* Minimalist Center Title */}
        <div className="flex items-center justify-center gap-1.5">
          <span
            className={`w-2 h-2 rounded-full ${
              connectedClients > 0
                ? 'bg-emerald-400 animate-pulse'
                : useHttps && !isConnected
                  ? 'bg-red-400 animate-pulse'
                  : 'bg-amber-400'
            }`}
          />
          <span className="text-xs font-semibold text-neutral-200 tracking-tight">
            {activeTab === 'join'
              ? remotePcTarget
                ? 'Joined Remote PC'
                : 'Pair With PC'
              : activeTab === 'internet'
                ? remoteIsHttps
                  ? connectedClients > 0
                    ? `Internet · ${connectedClients} Synced`
                    : isConnected
                      ? 'Internet Room Ready'
                      : 'Connecting Relay...'
                  : 'Internet Sync'
                : connectedClients > 0
                  ? `${connectedClients} Synced`
                  : useHttps
                    ? 'Internet Sync'
                    : 'Local Wi-Fi Sync'}
          </span>
          {e2eeEnabled && (
            <span title="End-to-End Encrypted (AES-256-GCM)" className="text-emerald-400">
              <Lock className="w-3 h-3" />
            </span>
          )}
        </div>

        {activeTab === 'internet' && isElectron && !remoteIsHttps && !hasActiveDirectTunnel ? (
          /* One-click Direct PC Internet Tunnel (stays on your PC — no cloud hosting) */
          <div className="space-y-2.5 pt-1">
            <div className="rounded-xl bg-white/[0.05] p-3 text-center space-y-1.5">
              <Globe className="w-6 h-6 text-sky-300 mx-auto" />
              <p className="text-[11px] font-medium text-neutral-100 leading-snug">
                Cloudflare Direct Link
              </p>
              <p className="text-[10px] text-neutral-400 leading-snug">
                Creates an encrypted Cloudflare tunnel straight to your PC for mobile data &amp; remote Wi-Fi — zero account, nothing hosted on a server.
              </p>
            </div>

            {tunnelState.starting && (tunnelState.downloadPercent || 0) > 0 && (
              <div className="w-full h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full bg-emerald-400 rounded-full transition-all duration-150"
                  style={{ width: `${Math.max(4, tunnelState.downloadPercent || 0)}%` }}
                />
              </div>
            )}

            {tunnelState.error && (
              <p className="text-[10px] text-amber-300 text-center leading-snug px-1">
                {tunnelState.error}
              </p>
            )}

            <button
              type="button"
              disabled={tunnelState.starting}
              onClick={async () => {
                // Auto-enable AES-256-GCM E2EE so notes & files over the internet tunnel are always end-to-end encrypted
                if (!e2eeEnabled && onToggleE2ee) {
                  onToggleE2ee();
                }
                const api = (window as any).electronAPI;
                if (api?.startTunnel) {
                  await api.startTunnel();
                }
              }}
              className="w-full py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 active:scale-[0.98] text-xs font-semibold text-white flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              {tunnelState.starting ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>{tunnelState.statusText || 'Starting Link...'}</span>
                </>
              ) : (
                <>
                  <Globe className="w-3.5 h-3.5" />
                  <span>Start Internet Link</span>
                </>
              )}
            </button>

            {/* Optional custom relay URL for power users */}
            <div className="pt-1 border-t border-white/[0.06] space-y-1.5">
              <button
                type="button"
                onClick={() => setEditingRelay((v) => !v)}
                className="w-full text-[10px] text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer"
              >
                {editingRelay ? 'Hide custom relay' : 'Use custom relay URL instead'}
              </button>
              {editingRelay && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (onStartInternetHost && relayInput.trim()) {
                      onStartInternetHost(relayInput.trim());
                    }
                  }}
                  className="flex items-center gap-1.5"
                >
                  <input
                    type="url"
                    value={relayInput}
                    onChange={(e) => setRelayInput(e.target.value)}
                    placeholder="https://your-relay-url"
                    required
                    spellCheck={false}
                    className="flex-1 min-w-0 px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[10px] text-white outline-none placeholder:text-neutral-500"
                  />
                  <button
                    type="submit"
                    disabled={!relayInput.trim()}
                    className="p-1.5 rounded-xl bg-white/15 hover:bg-white/25 disabled:opacity-40 text-white cursor-pointer shrink-0"
                  >
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </form>
              )}
            </div>
          </div>
        ) : activeTab === 'host' && isElectron && remotePcTarget ? (
          /* Prevent showing a stale local LAN QR while Windows .exe is currently attached to a remote/internet room */
          <div className="space-y-2.5 pt-1">
            <div className="rounded-xl bg-white/[0.05] p-3 text-center space-y-1.5">
              <Wifi className="w-6 h-6 text-amber-300 mx-auto" />
              <p className="text-[11px] font-medium text-neutral-100">
                Currently in {remoteIsHttps ? 'Internet' : 'Remote'} mode
              </p>
              <p className="text-[10px] text-neutral-400 leading-snug">
                {remoteIsHttps
                  ? 'Use the Internet tab to scan the active QR code over mobile data, or switch back to offline local Wi-Fi hosting below.'
                  : 'Switch back to host your own offline local Wi-Fi room.'}
              </p>
            </div>
            {remoteIsHttps && (
              <button
                type="button"
                onClick={() => setActiveTab('internet')}
                className="w-full py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-medium text-white flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <Globe className="w-3.5 h-3.5 text-sky-300" />
                <span>Show Active Internet QR</span>
              </button>
            )}
            {onReturnToLocalHost && (
              <button
                type="button"
                onClick={() => {
                  onReturnToLocalHost();
                  setActiveTab('host');
                }}
                className="w-full py-1.5 rounded-xl bg-white/[0.08] hover:bg-white/15 text-[11px] font-medium text-amber-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Switch to Local Wi-Fi Host</span>
              </button>
            )}
          </div>
        ) : activeTab === 'host' || activeTab === 'internet' ? (
          <>
            {/* Compact QR Square (240px source for crisp scanning of E2EE invite links) */}
            <div className="relative flex items-center justify-center p-2 bg-white rounded-xl mx-auto w-36 h-36">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="Pairing QR code" className="w-full h-full object-contain" />
              ) : (
                <Loader2 className="w-4 h-4 animate-spin text-neutral-400" />
              )}
            </div>

            {useHttps && (
              <p className="text-[10px] text-center text-sky-300/90 leading-tight">
                Works over mobile data &amp; different Wi-Fi networks
              </p>
            )}

            {/* Unique Room ID Row (shown for hosted web sessions, Electron Internet mode, or custom rooms) */}
            {(isHostedWeb || useHttps || sessionId !== 'DEFAULT') && (
              <div className="flex items-center justify-between px-3 py-1.5 bg-white/[0.07] rounded-xl">
                <span className="text-[11px] text-neutral-400 font-medium">Room</span>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-[11px] font-semibold tracking-wider text-neutral-100 truncate">
                    {sessionId}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyText(sessionId, 'room')}
                    title="Copy room ID"
                    className="text-neutral-400 hover:text-white transition-colors cursor-pointer shrink-0"
                  >
                    {copiedField === 'room' ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                  </button>
                  {onRegenerateRoom && (
                    <button
                      type="button"
                      onClick={onRegenerateRoom}
                      title="New private room"
                      className="text-neutral-400 hover:text-white transition-colors cursor-pointer shrink-0"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Compact SwiftUI-style PIN Row */}
            <div className="flex items-center justify-between px-3 py-1.5 bg-white/[0.07] rounded-xl">
              <span className="text-[11px] text-neutral-400 font-medium">PIN</span>
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-bold tracking-[0.2em] text-amber-300">
                  {pin}
                </span>
                <button
                  type="button"
                  onClick={() => handleCopyText(pin, 'pin')}
                  title="Copy PIN"
                  className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                >
                  {copiedField === 'pin' ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                </button>
                {onRegeneratePin && (
                  <button
                    type="button"
                    onClick={onRegeneratePin}
                    title="New PIN"
                    className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            {/* End-to-End Encryption Row */}
            {(onToggleE2ee || e2eeKey) && (
              <div className="px-2.5 py-1.5 bg-white/[0.07] rounded-xl space-y-1">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {e2eeEnabled ? (
                      <Lock className="w-3 h-3 text-emerald-400 shrink-0" />
                    ) : (
                      <LockOpen className="w-3 h-3 text-neutral-400 shrink-0" />
                    )}
                    <span className="text-[11px] text-neutral-300 font-medium truncate">
                      E2EE
                    </span>
                  </div>
                  {onToggleE2ee && (
                    <button
                      type="button"
                      onClick={onToggleE2ee}
                      className={`px-2 py-0.5 rounded-lg text-[10px] font-semibold tracking-wide transition-colors cursor-pointer ${
                        e2eeEnabled
                          ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                          : 'bg-white/10 text-neutral-400 hover:bg-white/15 hover:text-neutral-200'
                      }`}
                    >
                      {e2eeEnabled ? 'ON' : 'OFF'}
                    </button>
                  )}
                </div>

                {e2eeEnabled && e2eeKey && (
                  <div className="flex items-center justify-between pt-0.5">
                    <span className="font-mono text-[10px] text-neutral-400 truncate">
                      {getShortKeyFingerprint(e2eeKey)}
                    </span>
                    <div className="flex items-center gap-2 shrink-0 ml-1.5">
                      <button
                        type="button"
                        onClick={() => handleCopyText(e2eeKey, 'key')}
                        title="Copy encryption key"
                        className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                      >
                        {copiedField === 'key' ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                      {onRegenerateE2eeKey && (
                        <button
                          type="button"
                          onClick={onRegenerateE2eeKey}
                          title="Rotate encryption key"
                          className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Adapter Selector (Only if multiple exist) */}
            {allIps && allIps.length > 1 && onSelectIp && (
              <select
                value={hostToUse}
                onChange={(e) => onSelectIp(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white/[0.07] rounded-xl text-[11px] font-mono text-neutral-200 outline-none cursor-pointer"
              >
                {allIps.map((adapter) => (
                  <option key={adapter.ip} value={adapter.ip} className="bg-neutral-900">
                    {adapter.name ? `${adapter.name}: ` : ''}
                    {adapter.ip}
                  </option>
                ))}
              </select>
            )}

            {/* Compact IP / Host Row (+ Copy Invite Link on HTTPS) */}
            <div className="flex items-center justify-between px-3 py-1.5 bg-white/[0.07] rounded-xl">
              <span className="text-[11px] font-mono text-neutral-300 truncate select-all">
                {displayAddress}
              </span>
              <div className="flex items-center gap-2 shrink-0 ml-1.5">
                {useHttps && (
                  <button
                    type="button"
                    onClick={() => handleCopyText(qrAddress, 'link')}
                    className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                    title="Copy full pairing invite link"
                  >
                    {copiedField === 'link' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Link2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleCopyText(displayAddress, 'ip')}
                  className="text-neutral-400 hover:text-white transition-colors cursor-pointer"
                  title={useHttps ? 'Copy host' : 'Copy IP'}
                >
                  {copiedField === 'ip' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Connected Devices List with Host Kick */}
            {connectedDeviceList.length > 0 && (
              <div className="bg-white/[0.05] rounded-xl p-2 space-y-1">
                <div className="text-[10px] font-medium text-neutral-400 px-0.5">
                  Devices
                </div>
                <div className="space-y-1 max-h-24 overflow-y-auto">
                  {connectedDeviceList.map((dev) => (
                    <div
                      key={dev.deviceId}
                      className="flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg bg-white/[0.05]"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {renderDeviceIcon(dev.deviceType)}
                        <span className="text-[11px] text-neutral-200 truncate">
                          {dev.deviceName || 'Device'}
                        </span>
                      </div>
                      {onKickDevice && !remotePcTarget && (
                        <button
                          type="button"
                          onClick={() => onKickDevice(dev.deviceId, dev.deviceName)}
                          title={`Disconnect ${dev.deviceName || 'device'}`}
                          className="px-1.5 py-0.5 rounded-md bg-red-500/15 hover:bg-red-500/30 text-red-300 text-[10px] font-medium flex items-center gap-0.5 shrink-0 transition-colors cursor-pointer"
                        >
                          <UserMinus className="w-2.5 h-2.5" />
                          <span>Kick</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Stop Android Phone-to-Phone Host button */}
            {isAndroidHost && onStopAndroidHost && (
              <button
                type="button"
                onClick={onStopAndroidHost}
                className="w-full py-1.5 px-2.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-[11px] font-medium text-red-300 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Stop Hosting</span>
              </button>
            )}

            {/* Stop Direct PC Internet Tunnel button when active */}
            {useTunnelForQr && (
              <button
                type="button"
                onClick={async () => {
                  const api = (window as any).electronAPI;
                  if (api?.stopTunnel) {
                    await api.stopTunnel();
                  }
                }}
                className="w-full py-1.5 px-2.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-[11px] font-medium text-red-300 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Stop Internet Link</span>
              </button>
            )}

            {/* Return to Local Host banner if currently viewing Host tab while joined to remote PC */}
            {remotePcTarget && onReturnToLocalHost && (
              <button
                type="button"
                onClick={() => {
                  onReturnToLocalHost();
                  onClose();
                }}
                className="w-full py-1.5 px-2.5 rounded-xl bg-white/[0.08] hover:bg-white/15 text-[11px] font-medium text-amber-300 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Return to Local Host</span>
              </button>
            )}

            {/* Manual IP Input (legacy prop fallback) */}
            {onUpdateLanTarget && (
              <form onSubmit={handleLegacyConnect} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={targetInput}
                  onChange={(e) => setTargetInput(e.target.value)}
                  placeholder="PC IP..."
                  className="flex-1 min-w-0 px-2.5 py-1 bg-white/[0.07] text-[11px] text-white rounded-xl font-mono outline-none placeholder:text-neutral-500"
                />
                <button
                  type="submit"
                  disabled={!targetInput.trim()}
                  className="p-1.5 bg-white/15 hover:bg-white/25 disabled:opacity-30 text-white rounded-xl transition-all cursor-pointer shrink-0"
                >
                  <ArrowRight className="w-3 h-3" />
                </button>
              </form>
            )}
          </>
        ) : (
          /* Join PC Tab (Windows ↔ Windows or Remote Tunnel) */
          <div className="space-y-2">
            {remotePcTarget && (
              <div className="px-2.5 py-2 bg-emerald-500/10 rounded-xl space-y-1.5">
                <div className="text-[10px] text-emerald-300/90 font-medium">
                  Active Target
                </div>
                <div className="font-mono text-[11px] text-neutral-100 truncate">
                  {remoteDisplay}
                </div>
                {onReturnToLocalHost && (
                  <button
                    type="button"
                    onClick={() => {
                      onReturnToLocalHost();
                      onClose();
                    }}
                    className="w-full py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-medium text-neutral-100 flex items-center justify-center gap-1 transition-all cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Return to Host</span>
                  </button>
                )}
              </div>
            )}

            <form onSubmit={handleJoinSubmit} className="space-y-2">
              <div className="space-y-1">
                <label className="block text-[10px] text-neutral-400 px-0.5">
                  PC IP, https:// URL, or Invite Link
                </label>
                <input
                  type="text"
                  value={joinAddress}
                  onChange={(e) => setJoinAddress(e.target.value)}
                  placeholder="192.168.1.10:8432 or link"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full px-2.5 py-1.5 bg-white/[0.07] focus:bg-white/[0.11] rounded-xl font-mono text-[11px] text-white outline-none placeholder:text-neutral-500 transition-colors"
                />
              </div>

              {showRoomInputInJoin && (
                <div className="space-y-1">
                  <label className="block text-[10px] text-neutral-400 px-0.5">
                    Room ID (optional)
                  </label>
                  <input
                    type="text"
                    maxLength={24}
                    value={joinRoom}
                    onChange={(e) =>
                      setJoinRoom(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, ''))
                    }
                    placeholder="e.g. K7M9P2X4"
                    autoComplete="off"
                    spellCheck={false}
                    className="w-full px-2.5 py-1.5 bg-white/[0.07] focus:bg-white/[0.11] rounded-xl font-mono text-[11px] text-white tracking-wider outline-none placeholder:text-neutral-500 transition-colors"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label className="block text-[10px] text-neutral-400 px-0.5">
                  4-digit PIN
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={4}
                  value={joinPin}
                  onChange={(e) => setJoinPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  autoComplete="off"
                  className="w-full px-2.5 py-1.5 bg-white/[0.07] focus:bg-white/[0.11] rounded-xl font-mono text-xs font-bold tracking-[0.25em] text-amber-300 text-center outline-none placeholder:text-neutral-500 placeholder:tracking-widest transition-colors"
                />
              </div>

              <div className="space-y-1">
                <label className="flex items-center gap-1 text-[10px] text-neutral-400 px-0.5">
                  <Lock className="w-2.5 h-2.5 text-emerald-400" />
                  <span>E2EE Key (optional)</span>
                </label>
                <div className="flex items-center bg-white/[0.07] focus-within:bg-white/[0.11] rounded-xl px-2.5 py-1.5 gap-1.5 transition-colors">
                  <input
                    type={showJoinKey ? 'text' : 'password'}
                    value={joinKey}
                    onChange={(e) => setJoinKey(e.target.value)}
                    placeholder="Paste key or passphrase"
                    autoComplete="off"
                    spellCheck={false}
                    className="flex-1 min-w-0 bg-transparent font-mono text-[11px] text-white outline-none placeholder:text-neutral-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowJoinKey((v) => !v)}
                    title={showJoinKey ? 'Hide key' : 'Show key'}
                    className="text-neutral-400 hover:text-white transition-colors cursor-pointer shrink-0"
                  >
                    {showJoinKey ? (
                      <EyeOff className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={!joinAddress.trim()}
                className="w-full py-1.5 rounded-xl bg-white/15 hover:bg-white/25 disabled:opacity-35 active:scale-[0.98] text-xs font-semibold text-white flex items-center justify-center gap-1.5 transition-all cursor-pointer"
              >
                <span>Connect</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        )}
        </div>

        {/* Fixed Bottom SwiftUI Action Buttons: Setup + Close (always visible without scrolling) */}
        <div className="shrink-0 px-3.5 py-2.5 border-t border-white/[0.08] bg-[#1c1c1e]/95">
          <div className={`grid gap-2 ${onOpenTroubleshoot ? 'grid-cols-2' : 'grid-cols-1'}`}>
            {onOpenTroubleshoot && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenTroubleshoot();
                }}
                className="py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-300 transition-all cursor-pointer"
              >
                Setup
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 transition-all cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
