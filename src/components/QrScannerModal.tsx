import React, { useEffect, useRef, useState } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Flashlight,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Wifi,
} from 'lucide-react';
import { ConnectionFeedback } from '../types';
import { playSyncChime, triggerHaptic } from '../utils/device';
import { extractKeyFromUrl } from '../utils/crypto';

interface QrScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onScanSuccess: (scannedData: string) => void;
  onManualConnect: (ipOrRoom: string) => void;
  connectionFeedback?: ConnectionFeedback;
  onOpenTroubleshoot?: () => void;
  onRetryConnect?: () => void;
  soundEnabled?: boolean;
}

interface ParsedScanSummary {
  raw: string;
  mode: 'internet' | 'lan';
  hostLabel: string;
  room?: string;
  hasPin: boolean;
  hasE2ee: boolean;
}

function parseScannedTarget(rawText: string): ParsedScanSummary | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;

  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    try {
      const httpLike = trimmed
        .replace(/^wss:\/\//i, 'https://')
        .replace(/^ws:\/\//i, 'http://');
      const u = new URL(httpLike);
      if (!u.hostname) return null;
      const isSecure = u.protocol === 'https:';
      const room = (u.searchParams.get('room') || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 24);
      const hasPin = /^\d{4}$/.test((u.searchParams.get('pin') || '').trim());
      const hasE2ee = Boolean(extractKeyFromUrl(trimmed));
      const explicitHost = (u.searchParams.get('host') || '').trim();
      const hostLabel = isSecure
        ? u.host
        : explicitHost
          ? `${explicitHost}:${u.searchParams.get('port') || u.port || '8432'}`
          : `${u.hostname}:${u.port || '8432'}`;
      return {
        raw: trimmed,
        mode: isSecure ? 'internet' : 'lan',
        hostLabel,
        room: room && room !== 'DEFAULT' ? room : undefined,
        hasPin,
        hasE2ee,
      };
    } catch {
      return null;
    }
  }

  // Allow direct LAN IPv4 or hostname with optional :port (e.g. 192.168.1.42:8432)
  if (/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(trimmed) && trimmed.includes('.')) {
    return {
      raw: trimmed,
      mode: 'lan',
      hostLabel: trimmed.includes(':') ? trimmed : `${trimmed}:8432`,
      hasPin: false,
      hasE2ee: false,
    };
  }

  return null;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  isOpen,
  onClose,
  onScanSuccess,
  onManualConnect,
  connectionFeedback,
  onOpenTroubleshoot,
  onRetryConnect,
  soundEnabled = true,
}) => {
  const [cameraState, setCameraState] = useState<'starting' | 'scanning' | 'error'>('starting');
  const [scannerError, setScannerError] = useState<string | null>(null);
  const [invalidQrNotice, setInvalidQrNotice] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState('');
  const [scannerTab, setScannerTab] = useState<'scan' | 'manual'>('scan');
  const [scanSummary, setScanSummary] = useState<ParsedScanSummary | null>(null);
  const [scanStartedAt, setScanStartedAt] = useState<number>(0);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [scanSessionKey, setScanSessionKey] = useState<number>(0);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const onScanSuccessRef = useRef(onScanSuccess);
  const onCloseRef = useRef(onClose);
  const soundEnabledRef = useRef(soundEnabled);
  const invalidTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerId = 'qr-camera-reader';

  useEffect(() => {
    onScanSuccessRef.current = onScanSuccess;
    onCloseRef.current = onClose;
    soundEnabledRef.current = soundEnabled;
  }, [onScanSuccess, onClose, soundEnabled]);

  // Reset modal state whenever opened or closed
  useEffect(() => {
    if (isOpen) {
      setScanSummary(null);
      setScanStartedAt(0);
      setElapsedSec(0);
      setInvalidQrNotice(null);
      setManualInput('');
      setTorchOn(false);
      setTorchSupported(false);
    } else {
      if (invalidTimerRef.current) clearTimeout(invalidTimerRef.current);
      if (autoCloseTimerRef.current) clearTimeout(autoCloseTimerRef.current);
    }
  }, [isOpen]);

  // Live elapsed timer while connecting after a QR scan or manual paste
  useEffect(() => {
    if (!isOpen || !scanSummary) return;
    const interval = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - scanStartedAt) / 1000)));
    }, 500);
    return () => clearInterval(interval);
  }, [isOpen, scanSummary, scanStartedAt]);

  // Auto-close cleanly after confirming live peer sync on a fresh scan
  useEffect(() => {
    if (!isOpen || !scanSummary || !connectionFeedback) return;
    if (connectionFeedback.updatedAt < scanStartedAt) return;

    if (connectionFeedback.phase === 'connected') {
      playSyncChime(soundEnabledRef.current);
      triggerHaptic();
      autoCloseTimerRef.current = setTimeout(() => {
        onCloseRef.current();
      }, 900);
      return () => {
        if (autoCloseTimerRef.current) clearTimeout(autoCloseTimerRef.current);
      };
    }
  }, [isOpen, scanSummary, scanStartedAt, connectionFeedback]);

  // Camera lifecycle — runs ONLY while modal is open and waiting to scan (never restarts on parent re-renders)
  useEffect(() => {
    if (!isOpen || scanSummary) return;

    let isMounted = true;
    let handledScan = false;
    setCameraState('starting');
    setScannerError(null);
    setTorchSupported(false);
    setTorchOn(false);

    const timer = setTimeout(async () => {
      if (!isMounted) return;
      try {
        const scanner = new Html5Qrcode(containerId, {
          formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
          verbose: false,
        });
        scannerRef.current = scanner;

        await scanner.start(
          { facingMode: 'environment' },
          {
            fps: 15,
            qrbox: (viewfinderWidth: number, viewfinderHeight: number) => {
              const edge = Math.min(viewfinderWidth, viewfinderHeight);
              const size = Math.max(150, Math.min(240, Math.floor(edge * 0.8)));
              return { width: size, height: size };
            },
            aspectRatio: 1.0,
          },
          (decodedText) => {
            if (!isMounted || handledScan) return;
            const parsed = parseScannedTarget(decodedText);
            if (!parsed) {
              setInvalidQrNotice('Not a NoteJotter QR — keep aiming');
              if (invalidTimerRef.current) clearTimeout(invalidTimerRef.current);
              invalidTimerRef.current = setTimeout(() => {
                setInvalidQrNotice(null);
              }, 2200);
              return;
            }

            handledScan = true;
            triggerHaptic();
            playSyncChime(soundEnabledRef.current);
            const now = Date.now();
            setInvalidQrNotice(null);
            setScanStartedAt(now);
            setElapsedSec(0);
            setScanSummary(parsed);

            scanner
              .stop()
              .catch(() => {})
              .finally(() => {
                try {
                  scanner.clear();
                } catch {}
                if (scannerRef.current === scanner) {
                  scannerRef.current = null;
                }
                onScanSuccessRef.current(parsed.raw);
              });
          },
          () => {}
        );

        if (!isMounted) return;
        setCameraState('scanning');

        // Detect camera flashlight (torch) support via both html5-qrcode and direct MediaStreamTrack
        try {
          const caps = (scanner as any).getRunningTrackCameraCapabilities?.();
          const hasHtml5Torch = Boolean(caps?.torchFeature?.()?.isSupported?.());
          const videoEl = document.querySelector(`#${containerId} video`) as HTMLVideoElement | null;
          const stream = videoEl?.srcObject as MediaStream | null;
          const track = stream?.getVideoTracks?.()[0];
          const trackCaps = (track as any)?.getCapabilities?.();
          const hasTrackTorch = Boolean(trackCaps && 'torch' in trackCaps && trackCaps.torch);
          if (hasHtml5Torch || hasTrackTorch) {
            setTorchSupported(true);
          }
        } catch {}
      } catch (err: any) {
        if (!isMounted) return;
        const msg = String(err?.message || err || '').toLowerCase();
        setCameraState('error');
        if (msg.includes('permission') || msg.includes('notallowed') || msg.includes('denied')) {
          setScannerError('Camera permission denied');
        } else if (msg.includes('notfound') || msg.includes('no camera')) {
          setScannerError('No rear camera detected');
        } else {
          setScannerError('Camera unavailable');
        }
      }
    }, 150);

    return () => {
      isMounted = false;
      clearTimeout(timer);
      const activeScanner = scannerRef.current;
      scannerRef.current = null;
      if (activeScanner) {
        if (activeScanner.isScanning) {
          activeScanner
            .stop()
            .catch(() => {})
            .finally(() => {
              try {
                activeScanner.clear();
              } catch {}
            });
        } else {
          try {
            activeScanner.clear();
          } catch {}
        }
      }
    };
  }, [isOpen, scanSummary, scanSessionKey]);

  if (!isOpen) return null;

  const applyTorchState = async (enable: boolean): Promise<boolean> => {
    const scanner = scannerRef.current as any;

    // 1. Direct MediaStreamTrack.applyConstraints (most reliable on Android Chromium WebView)
    try {
      const videoEl = document.querySelector(`#${containerId} video`) as HTMLVideoElement | null;
      const stream = videoEl?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks?.()[0];
      if (track && typeof track.applyConstraints === 'function') {
        await track.applyConstraints({ advanced: [{ torch: enable } as any] });
        return true;
      }
    } catch {}

    // 2. html5-qrcode applyVideoConstraints fallback
    try {
      if (scanner && typeof scanner.applyVideoConstraints === 'function') {
        await scanner.applyVideoConstraints({ advanced: [{ torch: enable }] });
        return true;
      }
    } catch {}

    // 3. html5-qrcode torchFeature fallback
    try {
      const torch = scanner?.getRunningTrackCameraCapabilities?.()?.torchFeature?.();
      if (torch?.apply) {
        await torch.apply(enable);
        return true;
      }
    } catch {}

    return false;
  };

  const handleToggleTorch = async () => {
    const next = !torchOn;
    const ok = await applyTorchState(next);
    if (ok) {
      triggerHaptic();
      setTorchOn(next);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualInput.trim();
    if (!trimmed) return;
    const parsed = parseScannedTarget(trimmed);
    const now = Date.now();
    triggerHaptic();
    if (parsed) {
      setScanStartedAt(now);
      setElapsedSec(0);
      setScanSummary(parsed);
      onManualConnect(parsed.raw);
    } else {
      setInvalidQrNotice('Enter a valid https:// invite link or IP');
      if (invalidTimerRef.current) clearTimeout(invalidTimerRef.current);
      invalidTimerRef.current = setTimeout(() => setInvalidQrNotice(null), 2500);
    }
  };

  const handleScanAgain = () => {
    if (autoCloseTimerRef.current) clearTimeout(autoCloseTimerRef.current);
    setScanSummary(null);
    setScanStartedAt(0);
    setElapsedSec(0);
    setInvalidQrNotice(null);
    setScanSessionKey((k) => k + 1);
  };

  // Determine the live pairing status after a scan or manual submit
  const freshFeedback =
    scanSummary && connectionFeedback && connectionFeedback.updatedAt >= scanStartedAt
      ? connectionFeedback
      : null;
  const activePhase = freshFeedback?.phase || 'connecting';

  return (
    <div className="fixed inset-0 z-50 bg-black text-neutral-100 select-none flex flex-col animate-in fade-in duration-150">
      {/* Full-Bleed Live Camera Background */}
      {!scanSummary && cameraState !== 'error' && (
        <div className="absolute inset-0 overflow-hidden bg-black nj-qr-viewport">
          <div id={containerId} className="w-full h-full" />
        </div>
      )}

      {/* Floating Top Bar */}
      <div className="relative z-20 flex items-center justify-between px-4 pt-4 pb-3 bg-gradient-to-b from-black/75 via-black/35 to-transparent">
        <button
          type="button"
          onClick={onClose}
          aria-label="Back"
          className="w-9 h-9 rounded-full bg-black/40 hover:bg-black/60 active:scale-95 backdrop-blur-md flex items-center justify-center text-white transition-all cursor-pointer"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <span className="text-sm font-semibold text-white tracking-tight">
          {scanSummary ? 'Connecting' : 'Scan Pairing QR'}
        </span>
        <span className="w-9" aria-hidden="true" />
      </div>

      {!scanSummary ? (
        <>
          {/* Center Stage: Single Clean Viewfinder or Manual Paste */}
          <div className="relative z-10 flex-1 flex flex-col items-center justify-center px-6">
            {scannerTab === 'manual' ? (
              <div className="w-full max-w-sm rounded-3xl bg-[#1c1c1e]/92 backdrop-blur-xl border border-white/10 p-5 space-y-4 shadow-2xl">
                <div className="space-y-1 text-center">
                  <p className="text-sm font-semibold text-white">Paste Invite Link or PC IP</p>
                  <p className="text-xs text-neutral-400">
                    Copy the invite link from NoteJotter on your PC or enter its local IP address.
                  </p>
                </div>
                <form onSubmit={handleManualSubmit} className="space-y-3">
                  <input
                    type="text"
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    placeholder="192.168.1.10 or https://..."
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                    className="w-full px-3.5 py-3 bg-white/[0.08] text-xs text-white rounded-2xl font-mono outline-none focus:bg-white/[0.12] placeholder:text-neutral-500 transition-colors"
                  />
                  {invalidQrNotice && (
                    <p className="text-xs text-amber-300 text-center">{invalidQrNotice}</p>
                  )}
                  <button
                    type="submit"
                    disabled={!manualInput.trim()}
                    className="w-full py-2.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-35 active:scale-[0.98] text-xs font-semibold text-white flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                  >
                    <span>Connect</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </form>
              </div>
            ) : cameraState === 'error' ? (
              <div className="w-full max-w-xs rounded-3xl bg-[#1c1c1e]/92 backdrop-blur-xl border border-white/10 p-5 text-center space-y-3 shadow-2xl">
                <AlertTriangle className="w-7 h-7 text-amber-300 mx-auto" />
                <p className="text-sm font-medium text-amber-200">{scannerError}</p>
                <p className="text-xs text-neutral-400 leading-relaxed">
                  Enable camera access in Android settings, or switch to Paste Link below.
                </p>
                <button
                  type="button"
                  onClick={handleScanAgain}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Camera</span>
                </button>
              </div>
            ) : (
              <>
                {/* Single Crisp Smart-Scanner Frame with Vignette */}
                <div className="relative w-60 h-60 sm:w-64 sm:h-64 rounded-3xl shadow-[0_0_0_9999px_rgba(0,0,0,0.52)] pointer-events-none">
                  <span className="absolute -top-0.5 -left-0.5 w-8 h-8 border-t-[3px] border-l-[3px] border-white rounded-tl-2xl" />
                  <span className="absolute -top-0.5 -right-0.5 w-8 h-8 border-t-[3px] border-r-[3px] border-white rounded-tr-2xl" />
                  <span className="absolute -bottom-0.5 -left-0.5 w-8 h-8 border-b-[3px] border-l-[3px] border-white rounded-bl-2xl" />
                  <span className="absolute -bottom-0.5 -right-0.5 w-8 h-8 border-b-[3px] border-r-[3px] border-white rounded-br-2xl" />
                  {cameraState === 'scanning' && (
                    <div className="absolute inset-x-4 top-1/2 -translate-y-1/2 h-0.5 bg-emerald-400/80 shadow-[0_0_12px_rgba(52,211,153,0.95)] animate-pulse rounded-full" />
                  )}
                  {cameraState === 'starting' && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-neutral-200">
                      <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
                      <span className="text-xs font-medium">Starting camera...</span>
                    </div>
                  )}
                </div>

                {/* Caption & Flashlight below frame (Smart Scanner style) */}
                <p
                  className={`mt-6 text-xs text-center max-w-[240px] leading-snug ${
                    invalidQrNotice
                      ? 'text-amber-300 font-medium'
                      : 'text-white/90 drop-shadow'
                  }`}
                >
                  {invalidQrNotice || 'Align the PC QR code within the frame to scan'}
                </p>

                {(torchSupported || cameraState === 'scanning') && (
                  <button
                    type="button"
                    onClick={handleToggleTorch}
                    title={torchOn ? 'Turn off flashlight' : 'Turn on flashlight'}
                    aria-label="Toggle flashlight"
                    className={`mt-6 w-11 h-11 rounded-full flex items-center justify-center backdrop-blur-md transition-all active:scale-95 cursor-pointer ${
                      torchOn
                        ? 'bg-amber-400/25 text-amber-200 ring-1 ring-amber-300/50'
                        : 'bg-black/40 text-white/90 hover:bg-black/60'
                    }`}
                  >
                    <Flashlight className="w-5 h-5" />
                  </button>
                )}
              </>
            )}
          </div>

          {/* Bottom Mode Bar (Scan QR | Paste Link) */}
          <div className="relative z-20 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-6 pt-5 pb-7 flex items-center justify-center gap-10">
            <button
              type="button"
              onClick={() => setScannerTab('scan')}
              className="flex flex-col items-center gap-1.5 cursor-pointer"
            >
              <span
                className={`text-xs font-semibold tracking-tight transition-colors ${
                  scannerTab === 'scan' ? 'text-emerald-400' : 'text-white/70 hover:text-white'
                }`}
              >
                Scan QR
              </span>
              <span
                className={`w-1.5 h-1.5 rounded-full transition-opacity ${
                  scannerTab === 'scan' ? 'bg-emerald-400 opacity-100' : 'opacity-0'
                }`}
              />
            </button>

            <button
              type="button"
              onClick={() => setScannerTab('manual')}
              className="flex flex-col items-center gap-1.5 cursor-pointer"
            >
              <span
                className={`text-xs font-semibold tracking-tight transition-colors ${
                  scannerTab === 'manual' ? 'text-emerald-400' : 'text-white/70 hover:text-white'
                }`}
              >
                Paste Link
              </span>
              <span
                className={`w-1.5 h-1.5 rounded-full transition-opacity ${
                  scannerTab === 'manual' ? 'bg-emerald-400 opacity-100' : 'opacity-0'
                }`}
              />
            </button>
          </div>
        </>
      ) : (
        /* LIVE POST-SCAN PAIRING STEPPER */
        <div className="relative z-20 flex-1 flex items-center justify-center p-5">
          <div className="w-full max-w-sm bg-[#1c1c1e]/95 backdrop-blur-xl border border-white/10 rounded-3xl p-5 space-y-3 shadow-2xl">
            {/* Step 1: Confirmed QR details */}
            <div className="rounded-xl bg-white/[0.06] p-2.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>QR code scanned</span>
                {scanSummary.hasE2ee && (
                  <span className="ml-auto inline-flex items-center gap-0.5 text-[9px] text-emerald-300/90 bg-emerald-500/15 px-1.5 py-0.5 rounded-full">
                    <Lock className="w-2.5 h-2.5" />
                    E2EE
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-neutral-300 font-mono truncate pl-5">
                {scanSummary.mode === 'internet' ? (
                  <Globe className="w-3 h-3 text-sky-300 shrink-0" />
                ) : (
                  <Wifi className="w-3 h-3 text-amber-300 shrink-0" />
                )}
                <span className="truncate">{scanSummary.hostLabel}</span>
              </div>
              {scanSummary.room && (
                <div className="text-[10px] text-neutral-400 pl-5">
                  Room <span className="font-mono text-neutral-200 font-semibold">{scanSummary.room}</span>
                  {scanSummary.hasPin ? ' · PIN included' : ''}
                </div>
              )}
            </div>

            {/* Step 2: Live handshake progress / clear outcome */}
            <div
              className={`rounded-xl p-3 text-center space-y-1.5 border ${
                activePhase === 'connected'
                  ? 'bg-emerald-500/15 border-emerald-400/30'
                  : activePhase === 'waiting-for-peer'
                    ? 'bg-amber-500/10 border-amber-400/25'
                    : activePhase === 'connecting'
                      ? 'bg-white/[0.05] border-white/10'
                      : 'bg-red-500/12 border-red-400/30'
              }`}
            >
              {activePhase === 'connecting' && (
                <>
                  <Loader2 className="w-6 h-6 animate-spin text-emerald-400 mx-auto" />
                  <p className="text-xs font-semibold text-neutral-100">
                    {freshFeedback?.label ||
                      (scanSummary.mode === 'internet'
                        ? 'Connecting over internet...'
                        : 'Connecting on Wi-Fi...')}
                  </p>
                  <p className="text-[10px] text-neutral-400 leading-snug">
                    {elapsedSec >= 5
                      ? `Still trying (${elapsedSec}s) — checking server handshake...`
                      : `Reaching ${scanSummary.mode === 'internet' ? 'encrypted relay' : 'PC on local network'} (${elapsedSec}s)`}
                  </p>
                </>
              )}

              {activePhase === 'connected' && (
                <>
                  <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                  <p className="text-xs font-semibold text-emerald-300">
                    {freshFeedback?.label || 'Synced with PC!'}
                  </p>
                  {freshFeedback?.detail && (
                    <p className="text-[10px] text-emerald-200/80 leading-snug">
                      {freshFeedback.detail}
                    </p>
                  )}
                </>
              )}

              {activePhase === 'waiting-for-peer' && (
                <>
                  <Globe className="w-6 h-6 text-amber-300 mx-auto animate-pulse" />
                  <p className="text-xs font-semibold text-amber-200">
                    {freshFeedback?.label || 'Waiting for PC...'}
                  </p>
                  <p className="text-[10px] text-neutral-300 leading-snug">
                    {freshFeedback?.detail ||
                      'Connected to the room, but your PC is not online here yet. Keep your PC open or re-scan its latest QR code.'}
                  </p>
                </>
              )}

              {(activePhase === 'error' ||
                activePhase === 'auth-error' ||
                activePhase === 'blocked-cleartext') && (
                <>
                  <AlertTriangle className="w-6 h-6 text-red-400 mx-auto" />
                  <p className="text-xs font-semibold text-red-300">
                    {freshFeedback?.label || 'Could not connect'}
                  </p>
                  {freshFeedback?.detail && (
                    <p className="text-[10px] text-neutral-300 leading-snug">
                      {freshFeedback.detail}
                    </p>
                  )}
                </>
              )}
            </div>

            {/* Context-appropriate actions */}
            <div className="flex items-center gap-1.5">
              {activePhase !== 'connected' && (
                <button
                  type="button"
                  onClick={handleScanAgain}
                  className="flex-1 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-[11px] font-medium text-neutral-200 flex items-center justify-center gap-1 transition-all cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Scan Again</span>
                </button>
              )}

              {(activePhase === 'error' || activePhase === 'connecting') &&
                elapsedSec >= 4 &&
                onRetryConnect && (
                  <button
                    type="button"
                    onClick={() => {
                      setScanStartedAt(Date.now());
                      setElapsedSec(0);
                      onRetryConnect();
                    }}
                    className="flex-1 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 active:scale-[0.98] text-[11px] font-medium text-white flex items-center justify-center gap-1 transition-all cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Retry</span>
                  </button>
                )}

              {(activePhase === 'waiting-for-peer' || activePhase === 'connected') && (
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-1.5 rounded-xl bg-emerald-600/80 hover:bg-emerald-600 active:scale-[0.98] text-[11px] font-semibold text-white transition-all cursor-pointer"
                >
                  Done
                </button>
              )}

              {activePhase === 'auth-error' && (
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 active:scale-[0.98] text-[11px] font-semibold text-white transition-all cursor-pointer"
                >
                  Enter PIN
                </button>
              )}
            </div>

            {(activePhase === 'error' || activePhase === 'blocked-cleartext') &&
              onOpenTroubleshoot && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenTroubleshoot();
                  }}
                  className="w-full py-1 text-[10px] text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer"
                >
                  Open Connection Setup
                </button>
              )}
          </div>
        </div>
      )}
    </div>
  );
};
