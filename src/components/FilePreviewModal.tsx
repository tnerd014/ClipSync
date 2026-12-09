import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Music,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { SavedFileRecord, SharedFileOffer } from '../types';
import {
  formatFileSize,
  hasNativeFileOpenSupport,
  hasNativeRevealSupport,
  inferPreviewKind,
  sanitizeFilename,
} from '../utils/p2pFiles';

interface FilePreviewModalProps {
  isOpen: boolean;
  file: SharedFileOffer | null;
  savedRecord?: SavedFileRecord | null;
  previewUrl?: string | null;
  onClose: () => void;
  onOpenOnDevice?: (file: SharedFileOffer, record: SavedFileRecord) => void;
  onRevealInFolder?: (record: SavedFileRecord) => void;
  onRedownload?: (file: SharedFileOffer) => void;
}

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MB cap for inline text view

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  isOpen,
  file,
  savedRecord,
  previewUrl,
  onClose,
  onOpenOnDevice,
  onRevealInFolder,
  onRedownload,
}) => {
  const [zoomed, setZoomed] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  const safeName = file ? sanitizeFilename(savedRecord?.name || file.name) : '';
  const effectiveMime = savedRecord?.mime || file?.mime || 'application/octet-stream';
  const kind = file ? inferPreviewKind(effectiveMime, safeName) : 'other';
  const activeUrl = previewUrl || savedRecord?.objectUrl || null;
  const canOpenNative = Boolean(savedRecord && hasNativeFileOpenSupport(savedRecord) && onOpenOnDevice);
  const canRevealNative = Boolean(savedRecord && hasNativeRevealSupport(savedRecord) && onRevealInFolder);

  useEffect(() => {
    setZoomed(false);
    setCopiedImg(false);
    setMediaError(false);
    setTextContent(null);
    setTextLoading(false);

    if (!isOpen || !file || kind !== 'text' || !activeUrl) return;
    if (file.size > MAX_TEXT_PREVIEW_BYTES) return;

    let cancelled = false;
    setTextLoading(true);
    fetch(activeUrl)
      .then((res) => res.text())
      .then((txt) => {
        if (!cancelled) {
          setTextContent(txt);
          setTextLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTextLoading(false);
          setMediaError(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, file, kind, activeUrl]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !file) return null;

  const canCopyImage =
    kind === 'image' &&
    Boolean(activeUrl) &&
    !mediaError &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem !== 'undefined';

  const handleCopyImage = async () => {
    if (!activeUrl || !canCopyImage) return;
    try {
      const res = await fetch(activeUrl);
      let blob = await res.blob();
      if (blob.type !== 'image/png') {
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          const pngBlob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob((b) => resolve(b), 'image/png')
          );
          if (pngBlob) blob = pngBlob;
        }
        bitmap.close();
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setCopiedImg(true);
      setTimeout(() => setCopiedImg(false), 1800);
    } catch {}
  };

  const isLocal = Boolean(file.isLocal);
  const locationLabel = savedRecord?.locationLabel || 'Downloads';

  const FallbackIcon =
    kind === 'image'
      ? ImageIcon
      : kind === 'video'
        ? Film
        : kind === 'audio'
          ? Music
          : kind === 'pdf' || kind === 'text'
            ? FileText
            : /\.(zip|rar|7z|tar|gz)$/i.test(safeName)
              ? FileArchive
              : File;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/80 backdrop-blur-sm animate-in fade-in select-none"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[520px] max-h-[90vh] flex flex-col bg-[#1c1c1e]/95 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl overflow-hidden text-neutral-100"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Compact Header (No top-right X button) */}
        <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2 min-w-0">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-neutral-100 truncate leading-tight" title={safeName}>
              {safeName}
            </p>
            <p className="text-[10px] text-neutral-400 leading-tight mt-0.5 truncate">
              <span className="font-mono tabular-nums">{formatFileSize(file.size)}</span>
              <span aria-hidden="true"> · </span>
              <span>{isLocal ? 'Shared from this device' : `Saved in ${locationLabel}`}</span>
            </p>
          </div>
          {kind === 'image' && activeUrl && !mediaError && (
            <button
              type="button"
              onClick={() => setZoomed((z) => !z)}
              title={zoomed ? 'Fit to screen' : 'Zoom in'}
              className="px-2 py-1 rounded-lg bg-white/[0.08] hover:bg-white/15 active:scale-95 text-[10px] font-medium text-neutral-200 inline-flex items-center gap-1 shrink-0 cursor-pointer transition-all"
            >
              {zoomed ? <ZoomOut className="w-3 h-3" /> : <ZoomIn className="w-3 h-3" />}
              <span>{zoomed ? 'Fit' : 'Zoom'}</span>
            </button>
          )}
        </div>

        {/* Media / Document Preview Stage */}
        <div className="flex-1 min-h-[180px] max-h-[62vh] overflow-auto bg-black/45 flex items-center justify-center p-2.5">
          {kind === 'image' && activeUrl && !mediaError ? (
            <img
              src={activeUrl}
              alt={safeName}
              onError={() => setMediaError(true)}
              onClick={() => setZoomed((z) => !z)}
              className={
                zoomed
                  ? 'max-w-none max-h-none cursor-zoom-out rounded-lg'
                  : 'max-w-full max-h-[58vh] object-contain cursor-zoom-in rounded-lg'
              }
            />
          ) : kind === 'video' && activeUrl && !mediaError ? (
            <video
              src={activeUrl}
              controls
              playsInline
              onError={() => setMediaError(true)}
              className="w-full max-h-[58vh] rounded-lg bg-black outline-none"
            />
          ) : kind === 'audio' && activeUrl && !mediaError ? (
            <div className="w-full max-w-[360px] py-6 px-3 flex flex-col items-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-white/[0.08] flex items-center justify-center text-emerald-400">
                <Music className="w-7 h-7 stroke-[1.6]" />
              </div>
              <audio
                src={activeUrl}
                controls
                onError={() => setMediaError(true)}
                className="w-full"
              />
            </div>
          ) : kind === 'text' && activeUrl && !mediaError && file.size <= MAX_TEXT_PREVIEW_BYTES ? (
            textLoading ? (
              <div className="py-10 flex items-center gap-2 text-xs text-neutral-400">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Loading preview...</span>
              </div>
            ) : (
              <pre className="w-full h-full max-h-[56vh] overflow-auto p-3 rounded-xl bg-[#111113] text-neutral-200 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words select-text text-left">
                {textContent ?? ''}
              </pre>
            )
          ) : (
            <div className="py-8 px-4 flex flex-col items-center text-center gap-2.5 max-w-[300px]">
              <div className="w-12 h-12 rounded-2xl bg-white/[0.08] flex items-center justify-center text-neutral-300">
                <FallbackIcon className="w-6 h-6 stroke-[1.6]" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-medium text-neutral-200">
                  {mediaError
                    ? 'Preview unavailable for this format'
                    : kind === 'pdf'
                      ? 'Ready to open in your PDF viewer'
                      : !activeUrl && !isLocal
                        ? 'Saved on your device'
                        : 'No inline preview for this file type'}
                </p>
                <p className="text-[11px] text-neutral-400 leading-snug">
                  {canOpenNative
                    ? `Tap Open in App to view it straight from ${locationLabel}.`
                    : isLocal
                      ? 'This file is attached from your device and ready to stream.'
                      : `Check your ${locationLabel} folder to open it in your default app.`}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Minimalist Single-Row Footer Actions */}
        <div className="px-3 py-2.5 border-t border-white/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {canCopyImage && (
              <button
                type="button"
                onClick={handleCopyImage}
                title={copiedImg ? 'Copied to clipboard' : 'Copy image'}
                aria-label="Copy image"
                className="w-8 h-8 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-95 text-neutral-300 hover:text-white inline-flex items-center justify-center transition-all cursor-pointer shrink-0"
              >
                {copiedImg ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400 stroke-[2.2]" />
                ) : (
                  <Copy className="w-3.5 h-3.5 stroke-[1.9]" />
                )}
              </button>
            )}

            {!isLocal && onRedownload && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onRedownload(file);
                }}
                title="Save copy"
                aria-label="Save copy"
                className="w-8 h-8 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-95 text-neutral-300 hover:text-white inline-flex items-center justify-center transition-all cursor-pointer shrink-0"
              >
                <Download className="w-3.5 h-3.5 stroke-[1.9]" />
              </button>
            )}

            {canRevealNative && savedRecord && onRevealInFolder && (
              <button
                type="button"
                onClick={() => onRevealInFolder(savedRecord)}
                title="Show in folder"
                aria-label="Show in folder"
                className="w-8 h-8 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-95 text-neutral-300 hover:text-white inline-flex items-center justify-center transition-all cursor-pointer shrink-0"
              >
                <FolderOpen className="w-3.5 h-3.5 stroke-[1.9]" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {canOpenNative && savedRecord && onOpenOnDevice && (
              <button
                type="button"
                onClick={() => onOpenOnDevice(file, savedRecord)}
                title="Open in default app"
                className="h-8 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-[11px] font-semibold text-white inline-flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
              >
                <ExternalLink className="w-3 h-3 stroke-[2.2]" />
                <span>Open</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3 rounded-xl bg-white/10 hover:bg-white/20 active:scale-[0.98] text-[11px] font-medium text-neutral-100 transition-all cursor-pointer shrink-0"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
