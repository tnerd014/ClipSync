import React, { useEffect, useRef, useState } from 'react';
import { Flashlight, Image as ImageIcon, Loader2, ScanText, X } from 'lucide-react';

interface OcrScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onTextExtracted: (text: string) => void;
}

function runNativeAndroidOcr(base64DataUrl: string): Promise<{ ok: boolean; text: string; error?: string }> {
  return new Promise((resolve) => {
    const bridge = (window as any).NoteJotterLan;
    if (!bridge || typeof bridge.recognizeTextBase64 !== 'function') {
      return resolve({ ok: false, text: '', error: 'Offline OCR is available in the Android app' });
    }
    const requestId = `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('notejotter:ocr-result', handler as EventListener);
      clearTimeout(timer);
    };

    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (!detail || detail.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: Boolean(detail.ok),
        text: typeof detail.text === 'string' ? detail.text : '',
        error: typeof detail.error === 'string' ? detail.error : undefined,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, text: '', error: 'Text recognition timed out' });
    }, 15000);

    window.addEventListener('notejotter:ocr-result', handler as EventListener);
    try {
      bridge.recognizeTextBase64(requestId, base64DataUrl);
    } catch (err: any) {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ ok: false, text: '', error: err?.message || 'OCR call failed' });
      }
    }
  });
}

export const OcrScannerModal: React.FC<OcrScannerModalProps> = ({
  isOpen,
  onClose,
  onTextExtracted,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);

  const [cameraReady, setCameraReady] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setCameraReady(false);
    setTorchOn(false);
    setExtracting(false);
    setStatusError(null);

    const startCamera = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setCameraReady(true);
      } catch {
        if (!cancelled) {
          setStatusError('Camera unavailable — tap the gallery icon to pick an image.');
        }
      }
    };

    startCamera();

    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleToggleTorch = async () => {
    const stream = streamRef.current;
    const track = stream?.getVideoTracks?.()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await (track as any).applyConstraints({ advanced: [{ torch: next }] });
      setTorchOn(next);
    } catch {
      try {
        await (track as any).applyConstraints({ torch: next });
        setTorchOn(next);
      } catch {
        setStatusError('Flashlight not supported on this camera.');
      }
    }
  };

  const processDataUrl = async (dataUrl: string) => {
    setExtracting(true);
    setStatusError(null);
    const res = await runNativeAndroidOcr(dataUrl);
    setExtracting(false);
    if (!res.ok) {
      setStatusError(res.error || 'Could not extract text');
      return;
    }
    const trimmed = res.text.trim();
    if (!trimmed) {
      setStatusError('No readable text detected — try moving closer or turning on the flash.');
      return;
    }
    onTextExtracted(trimmed);
    onClose();
  };

  const handleCaptureFrame = async () => {
    const video = videoRef.current;
    if (!video || !cameraReady || extracting) return;
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    await processDataUrl(dataUrl);
  };

  const handlePickGalleryImage = async (file: File | undefined) => {
    if (!file || extracting) return;
    setExtracting(true);
    setStatusError(null);
    try {
      const imgUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });
      URL.revokeObjectURL(imgUrl);

      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      await processDataUrl(dataUrl);
    } catch {
      setExtracting(false);
      setStatusError('Could not read selected image');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col select-none animate-in fade-in">
      {/* Live Camera Preview */}
      <video
        ref={videoRef}
        playsInline
        muted
        className="absolute inset-0 w-full h-full object-cover"
      />

      {/* Hidden Gallery Picker */}
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          void handlePickGalleryImage(f);
        }}
      />

      {/* Top Floating Bar */}
      <div
        className="relative z-20 flex items-center justify-between px-4 pb-3 bg-gradient-to-b from-black/75 via-black/40 to-transparent"
        style={{ paddingTop: 'max(env(safe-area-inset-top), 14px)' }}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={extracting}
          className="w-9 h-9 rounded-full bg-black/45 backdrop-blur-md border border-white/15 flex items-center justify-center text-white active:scale-95 transition-transform cursor-pointer"
          title="Close"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/45 backdrop-blur-md border border-white/15 text-white text-xs font-medium">
          <ScanText className="w-3.5 h-3.5 text-emerald-400" />
          <span>Scan Text</span>
        </div>

        <button
          type="button"
          onClick={handleToggleTorch}
          disabled={!cameraReady || extracting}
          className={`w-9 h-9 rounded-full backdrop-blur-md border flex items-center justify-center active:scale-95 transition-all cursor-pointer ${
            torchOn
              ? 'bg-amber-400/25 border-amber-300/60 text-amber-300'
              : 'bg-black/45 border-white/15 text-white/85'
          }`}
          title="Flashlight"
        >
          <Flashlight className="w-4 h-4" />
        </button>
      </div>

      {/* Subtle Framing Guide */}
      <div className="relative z-10 flex-1 flex items-center justify-center px-6 pointer-events-none">
        <div className="w-full max-w-[320px] aspect-[4/3] rounded-2xl border border-white/30 shadow-[0_0_0_9999px_rgba(0,0,0,0.32)] relative">
          <span className="absolute -top-px -left-px w-5 h-5 border-t-2 border-l-2 border-white/90 rounded-tl-2xl" />
          <span className="absolute -top-px -right-px w-5 h-5 border-t-2 border-r-2 border-white/90 rounded-tr-2xl" />
          <span className="absolute -bottom-px -left-px w-5 h-5 border-b-2 border-l-2 border-white/90 rounded-bl-2xl" />
          <span className="absolute -bottom-px -right-px w-5 h-5 border-b-2 border-r-2 border-white/90 rounded-br-2xl" />
        </div>
      </div>

      {/* Bottom Controls */}
      <div
        className="relative z-20 px-6 pt-4 bg-gradient-to-t from-black/85 via-black/55 to-transparent space-y-3"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom), 24px)' }}
      >
        {statusError ? (
          <p className="text-center text-xs text-amber-300 leading-snug px-2">
            {statusError}
          </p>
        ) : (
          <p className="text-center text-[11px] text-white/75">
            {extracting ? 'Extracting text offline...' : 'Point at text & tap capture, or pick a photo'}
          </p>
        )}

        <div className="flex items-center justify-between max-w-[260px] mx-auto">
          <button
            type="button"
            disabled={extracting}
            onClick={() => galleryInputRef.current?.click()}
            className="w-11 h-11 rounded-full bg-white/15 hover:bg-white/25 backdrop-blur-md border border-white/15 flex items-center justify-center text-white active:scale-95 transition-all cursor-pointer"
            title="Pick photo from gallery"
          >
            <ImageIcon className="w-5 h-5" />
          </button>

          <button
            type="button"
            disabled={!cameraReady || extracting}
            onClick={handleCaptureFrame}
            className="w-16 h-16 rounded-full border-[3px] border-white/90 p-1 flex items-center justify-center active:scale-95 disabled:opacity-50 transition-all cursor-pointer"
            title="Capture & Extract Text"
          >
            <span className="w-full h-full rounded-full bg-white flex items-center justify-center text-black">
              {extracting && <Loader2 className="w-5 h-5 animate-spin" />}
            </span>
          </button>

          <div className="w-11 h-11" />
        </div>
      </div>
    </div>
  );
};
