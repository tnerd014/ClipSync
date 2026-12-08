import React from 'react';
import {
  Check,
  Download,
  File,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Lock,
  Music,
  RotateCcw,
  X,
} from 'lucide-react';
import { FileTransferProgress, SharedFileOffer } from '../types';
import { formatFileSize, formatSpeed, sanitizeFilename } from '../utils/p2pFiles';

interface FileAttachmentStripProps {
  files: SharedFileOffer[];
  transfers: Record<string, FileTransferProgress>;
  onDownload: (file: SharedFileOffer) => void;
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
  onDownload,
  onRemove,
  onCancelTransfer,
}) => {
  if (!files || files.length === 0) return null;

  return (
    <div
      className="max-h-32 overflow-y-auto px-3.5 py-1.5 bg-[#f5ecc0]/90 border-t border-[#e2d69b]/80 space-y-1 z-10 select-none"
      aria-label="Attached files"
    >
      {files.map((file) => {
        const safeName = sanitizeFilename(file.name);
        const Icon = getFileIcon(file.mime, safeName);
        const tx = transfers[file.id];
        const isActive = tx && (tx.status === 'connecting' || tx.status === 'transferring');
        const isDone = tx?.status === 'done';
        const isError = tx?.status === 'error';
        const speedLabel = tx?.speedBps ? formatSpeed(tx.speedBps) : '';

        return (
          <div
            key={file.id}
            className="rounded-lg bg-[#fbf5cd]/90 border border-[#e2d69b] px-2.5 py-1.5 shadow-[0_1px_0_rgba(69,35,21,0.04)]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-6 h-6 rounded-md bg-[#452315]/[0.08] flex items-center justify-center shrink-0 text-[#6e3b26]">
                <Icon className="w-3.5 h-3.5 stroke-[1.8]" />
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1 min-w-0">
                  <span
                    className="text-[11px] font-medium text-[#2b170e] truncate leading-tight"
                    title={safeName}
                  >
                    {safeName}
                  </span>
                  {file.encrypted && (
                    <Lock
                      className="w-2.5 h-2.5 text-emerald-700 shrink-0 stroke-[2.2]"
                      aria-label="End-to-end encrypted"
                    />
                  )}
                </div>

                <div className="flex items-center gap-1.5 text-[10px] text-[#6e3b26]/80 leading-tight truncate">
                  <span className="font-mono tabular-nums">{formatFileSize(file.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">
                    {isActive
                      ? tx.status === 'connecting'
                        ? 'Connecting directly...'
                        : `${tx.direction === 'send' ? 'Sending' : 'Receiving'} ${tx.percent}%${speedLabel ? ` · ${speedLabel}` : ''}`
                      : file.isLocal
                        ? 'Sharing'
                        : file.senderDeviceName || 'Paired device'}
                  </span>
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
                    {isDone && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-800 px-1.5 py-0.5">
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
                ) : (
                  <button
                    type="button"
                    onClick={() => onDownload(file)}
                    title={isError ? 'Retry download' : isDone ? 'Download again' : 'Download directly'}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md active:scale-95 text-[10px] font-medium transition-all cursor-pointer ${
                      isDone
                        ? 'bg-emerald-800/12 hover:bg-emerald-800/20 text-emerald-900'
                        : isError
                          ? 'bg-[#991b1b]/15 hover:bg-[#991b1b]/25 text-[#7f1d1d]'
                          : 'bg-[#452315] hover:bg-[#5c301e] text-[#faf3e0]'
                    }`}
                  >
                    {isDone ? (
                      <>
                        <Check className="w-2.5 h-2.5 stroke-[2.4]" />
                        <span>Saved</span>
                      </>
                    ) : isError ? (
                      <>
                        <RotateCcw className="w-2.5 h-2.5 stroke-[2.2]" />
                        <span>Retry</span>
                      </>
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
