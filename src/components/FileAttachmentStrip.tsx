import React from 'react';
import {
  Check,
  Download,
  Eye,
  File,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Lock,
  Music,
  Play,
  RotateCcw,
  WifiOff,
  X,
} from 'lucide-react';
import { FileTransferProgress, SavedFileRecord, SharedFileOffer } from '../types';
import { formatFileSize, formatSpeed, inferPreviewKind, sanitizeFilename } from '../utils/p2pFiles';
import { ResolvedTheme } from '../utils/themes';

interface FileAttachmentStripProps {
  files: SharedFileOffer[];
  transfers: Record<string, FileTransferProgress>;
  savedFiles?: Record<string, SavedFileRecord>;
  theme?: ResolvedTheme;
  onDownload: (file: SharedFileOffer) => void;
  onOpenFile?: (file: SharedFileOffer) => void;
  onRemove: (fileId: string) => void;
  onCancelTransfer: (transferId: string) => void;
}

function getFileIcon(mime: string, name: string) {
  const lowerMime = (mime || '').toLowerCase();
  const lowerName = (name || '').toLowerCase();
  if (lowerMime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/.test(lowerName)) {
    return ImageIcon;
  }
  if (lowerMime.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi)$/.test(lowerName)) {
    return Film;
  }
  if (lowerMime.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|flac)$/.test(lowerName)) {
    return Music;
  }
  if (
    lowerMime.includes('zip') ||
    lowerMime.includes('compressed') ||
    lowerMime.includes('tar') ||
    /\.(zip|rar|7z|tar|gz)$/.test(lowerName)
  ) {
    return FileArchive;
  }
  if (
    lowerMime.startsWith('text/') ||
    lowerMime.includes('pdf') ||
    lowerMime.includes('document') ||
    /\.(pdf|txt|md|docx?|xlsx?|csv|json|pptx?)$/.test(lowerName)
  ) {
    return FileText;
  }
  return File;
}

export const FileAttachmentStrip: React.FC<FileAttachmentStripProps> = ({
  files,
  transfers,
  savedFiles = {},
  theme,
  onDownload,
  onOpenFile,
  onRemove,
  onCancelTransfer,
}) => {
  if (!files || files.length === 0) return null;

  const isDark = Boolean(theme?.isDark);

  return (
    <div
      className="max-h-32 overflow-y-auto px-3.5 py-1.5 border-t space-y-1 z-10 select-none"
      style={{
        backgroundColor: theme?.stripBg || 'rgba(245, 236, 192, 0.9)',
        borderColor: theme?.stripBorder || 'rgba(226, 214, 155, 0.8)',
      }}
      aria-label="Attached files"
    >
      {files.map((file) => {
        const safeName = sanitizeFilename(file.name);
        const Icon = getFileIcon(file.mime, safeName);
        const tx = transfers[file.id];
        const saved = savedFiles[file.id];
        const isActive = tx && (tx.status === 'connecting' || tx.status === 'transferring');
        const isSentDone = Boolean(file.isLocal && tx?.status === 'done');
        const isSaved = Boolean(!file.isLocal && (saved || tx?.status === 'done'));
        const isOffline = Boolean(!file.isLocal && !isSaved && file.isOffline);
        const isError = Boolean(!isSaved && tx?.status === 'error');
        const speedLabel = tx?.speedBps ? formatSpeed(tx.speedBps) : '';
        const previewKind = inferPreviewKind(file.mime, safeName);
        const canTapRowToOpen = Boolean(onOpenFile && !isActive && (file.isLocal || isSaved));
        const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;
        const dragRef =
          electronApi?.startFileDrag && !isActive
            ? saved?.electronSavedId
              ? { savedId: saved.electronSavedId }
              : file.isLocal && file.localSourceKind === 'electron' && file.localSourceId
                ? { sharedId: file.localSourceId }
                : null
            : null;
        const canDragOut = Boolean(dragRef);

        const handleOpen = () => {
          if (onOpenFile) {
            onOpenFile(file);
          }
        };

        return (
          <div
            key={file.id}
            draggable={canDragOut}
            onDragStart={
              canDragOut && dragRef
                ? (e) => {
                    e.preventDefault();
                    electronApi.startFileDrag(dragRef);
                  }
                : undefined
            }
            className={`rounded-lg border px-2.5 py-1.5 shadow-[0_1px_0_rgba(0,0,0,0.04)] ${
              canDragOut ? 'cursor-grab active:cursor-grabbing' : ''
            }`}
            style={{
              backgroundColor: theme?.stripCardBg || 'rgba(251, 245, 205, 0.9)',
              borderColor: theme?.stripBorder || '#e2d69b',
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <div
                role={canTapRowToOpen ? 'button' : undefined}
                tabIndex={canTapRowToOpen ? 0 : undefined}
                onClick={canTapRowToOpen ? handleOpen : undefined}
                onKeyDown={
                  canTapRowToOpen
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleOpen();
                        }
                      }
                    : undefined
                }
                title={
                  canDragOut
                    ? `Click to open · Drag out to drop anywhere`
                    : canTapRowToOpen
                      ? `Open ${safeName}`
                      : safeName
                }
                className={`flex items-center gap-2 flex-1 min-w-0 rounded-md transition-opacity ${
                  canTapRowToOpen ? 'cursor-pointer hover:opacity-80 active:opacity-70' : ''
                }`}
              >
                <div
                  className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
                    isDark ? 'bg-white/10 text-neutral-200' : 'bg-black/[0.06]'
                  }`}
                  style={!isDark ? { color: theme?.footerIcon || '#6e3b26' } : undefined}
                >
                  <Icon className="w-3.5 h-3.5 stroke-[1.8]" />
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1 min-w-0">
                    <span
                      className="text-[11px] font-medium truncate leading-tight"
                      style={{ color: theme?.stripText || '#2b170e' }}
                    >
                      {safeName}
                    </span>
                    {file.encrypted && (
                      <Lock
                        className={`w-2.5 h-2.5 shrink-0 stroke-[2.2] ${
                          isDark ? 'text-emerald-400' : 'text-emerald-700'
                        }`}
                        aria-label="End-to-end encrypted"
                      />
                    )}
                  </div>

                  <div
                    className="flex items-center gap-1.5 text-[10px] leading-tight truncate"
                    style={{ color: theme?.stripMuted || 'rgba(110, 59, 38, 0.8)' }}
                  >
                    <span className="font-mono tabular-nums">{formatFileSize(file.size)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">
                      {isActive
                        ? tx.status === 'connecting'
                          ? 'Connecting directly...'
                          : `${tx.direction === 'send' ? 'Sending' : 'Receiving'} ${tx.percent}%${speedLabel ? ` · ${speedLabel}` : ''}`
                        : file.isLocal
                          ? 'Sharing · tap to view'
                          : isSaved
                            ? `Saved · ${saved?.locationLabel || 'Downloads'}`
                            : isOffline
                              ? `${file.senderDeviceName || 'Paired device'} · offline`
                              : file.senderDeviceName || 'Paired device'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {isActive && tx ? (
                  <button
                    type="button"
                    onClick={() => onCancelTransfer(tx.transferId)}
                    title="Cancel transfer"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/[0.07] hover:bg-black/[0.13] active:scale-95 text-[10px] font-medium text-[#452315] transition-all cursor-pointer"
                  >
                    <Loader2 className="w-2.5 h-2.5 animate-spin text-emerald-700" />
                    <span>Cancel</span>
                  </button>
                ) : file.isLocal ? (
                  <>
                    {isSentDone && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-800 px-1 py-0.5">
                        <Check className="w-3 h-3 stroke-[2.2]" />
                        <span>Sent</span>
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onRemove(file.id)}
                      title="Stop sharing file"
                      aria-label={`Remove ${safeName}`}
                      className="w-6 h-6 flex items-center justify-center rounded-md text-[#6e3b26]/75 hover:text-[#991b1b] hover:bg-black/[0.06] active:scale-90 transition-all cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5 stroke-[2]" />
                    </button>
                  </>
                ) : isSaved ? (
                  <button
                    type="button"
                    onClick={handleOpen}
                    title={`Open ${safeName}`}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-800/15 hover:bg-emerald-800/25 active:scale-95 text-[10px] font-semibold text-emerald-900 transition-all cursor-pointer"
                  >
                    {previewKind === 'video' || previewKind === 'audio' ? (
                      <Play className="w-2.5 h-2.5 stroke-[2.4] fill-current" />
                    ) : isOffline ? (
                  <span
                    title="Connect both devices to download directly"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-black/[0.06] text-[10px] font-medium text-[#6e3b26]/75"
                  >
                    <WifiOff className="w-2.5 h-2.5" />
                    <span>Offline</span>
                  </span>
                ) : (
                      <Eye className="w-2.5 h-2.5 stroke-[2.3]" />
                    )}
                    <span>Open</span>
                  </button>
                ) : isOffline ? (
                  <span
                    title="Connect both devices to download directly"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-black/[0.06] text-[10px] font-medium text-[#6e3b26]/75"
                  >
                    <WifiOff className="w-2.5 h-2.5" />
                    <span>Offline</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onDownload(file)}
                    title={isError ? 'Retry download' : 'Download directly'}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md active:scale-95 text-[10px] font-medium transition-all cursor-pointer ${
                      isError
                        ? 'bg-[#991b1b]/15 hover:bg-[#991b1b]/25 text-[#7f1d1d]'
                        : 'bg-[#452315] hover:bg-[#5c301e] text-[#faf3e0]'
                    }`}
                  >
                    {isError ? (
                      <>
                        <RotateCcw className="w-2.5 h-2.5 stroke-[2.2]" />
                        <span>Retry</span>
                      </>
                    ) : isOffline ? (
                  <span
                    title="Connect both devices to download directly"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-black/[0.06] text-[10px] font-medium text-[#6e3b26]/75"
                  >
                    <WifiOff className="w-2.5 h-2.5" />
                    <span>Offline</span>
                  </span>
                ) : (
                      <>
                        <Download className="w-2.5 h-2.5 stroke-[2.2]" />
                        <span>Download</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {isActive && tx && (
              <div className="mt-1.5 h-1 w-full bg-black/10 rounded-full overflow-hidden">
                <div
                  className={`h-full bg-emerald-700 rounded-full transition-all duration-150 ${
                    tx.status === 'connecting' ? 'w-1/4 animate-pulse' : ''
                  }`}
                  style={
                    tx.status === 'transferring'
                      ? { width: `${Math.max(2, Math.min(100, tx.percent))}%` }
                      : undefined
                  }
                />
              </div>
            )}

            {isError && tx?.error && (
              <p className="mt-0.5 text-[10px] text-[#991b1b] truncate leading-tight" title={tx.error}>
                {tx.error}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
};
