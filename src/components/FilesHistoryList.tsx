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
  Trash2,
  WifiOff,
} from 'lucide-react';
import { FileTransferProgress, SavedFileRecord, SharedFileOffer } from '../types';
import { formatFileSize, formatSpeed, inferPreviewKind, sanitizeFilename } from '../utils/p2pFiles';

interface FilesHistoryListProps {
  files: SharedFileOffer[];
  transfers: Record<string, FileTransferProgress>;
  savedFiles?: Record<string, SavedFileRecord>;
  search?: string;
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

export const FilesHistoryList: React.FC<FilesHistoryListProps> = ({
  files,
  transfers,
  savedFiles = {},
  search = '',
  onDownload,
  onOpenFile,
  onRemove,
  onCancelTransfer,
}) => {
  const q = search.trim().toLowerCase();
  const filtered = q
    ? files.filter(
        (f) =>
          f.name.toLowerCase().includes(q) ||
          (f.senderDeviceName || '').toLowerCase().includes(q)
      )
    : files;

  if (filtered.length === 0) {
    return (
      <div className="h-32 flex flex-col items-center justify-center text-center px-3 gap-1">
        <p className="text-xs text-[#faf3e0]/55">
          {files.length === 0 ? 'No shared files yet' : 'No matching files'}
        </p>
        {files.length === 0 && (
          <p className="text-[10px] text-[#faf3e0]/40 leading-snug">
            Files you attach or receive are remembered here across sessions.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {filtered.map((file) => {
        const safeName = sanitizeFilename(file.name);
        const Icon = getFileIcon(file.mime, safeName);
        const tx = transfers[file.id];
        const saved = savedFiles[file.id];
        const isActive = Boolean(tx && (tx.status === 'connecting' || tx.status === 'transferring'));
        const isSaved = Boolean(!file.isLocal && (saved || tx?.status === 'done'));
        const isOffline = Boolean(!file.isLocal && !isSaved && file.isOffline);
        const previewKind = inferPreviewKind(file.mime, safeName);
        const speedLabel = tx?.speedBps ? formatSpeed(tx.speedBps) : '';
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
            title={canDragOut ? 'Drag out to drop in another app' : undefined}
            className={`p-2.5 bg-black/25 hover:bg-black/35 rounded-xl transition-all space-y-1.5 ${
              canDragOut ? 'cursor-grab active:cursor-grabbing' : ''
            }`}
          >
            <div className="flex items-start gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center shrink-0 text-[#f7d89c] mt-0.5">
                <Icon className="w-3.5 h-3.5 stroke-[1.8]" />
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1 min-w-0">
                  <span
                    className="text-xs font-medium text-[#faf3e0]/95 truncate leading-tight"
                    title={safeName}
                  >
                    {safeName}
                  </span>
                  {file.encrypted && (
                    <Lock className="w-2.5 h-2.5 text-emerald-400 shrink-0 stroke-[2.2]" />
                  )}
                </div>

                <div className="flex items-center gap-1 text-[10px] text-[#faf3e0]/60 mt-0.5 truncate">
                  <span className="font-mono tabular-nums">{formatFileSize(file.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">
                    {isActive && tx
                      ? tx.status === 'connecting'
                        ? 'Connecting...'
                        : `${tx.percent}%${speedLabel ? ` · ${speedLabel}` : ''}`
                      : file.isLocal
                        ? 'This device'
                        : isSaved
                          ? `Saved · ${saved?.locationLabel || 'Downloads'}`
                          : isOffline
                            ? `${file.senderDeviceName || 'Device'} (offline)`
                            : file.senderDeviceName || 'Paired device'}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onRemove(file.id)}
                title="Remove from list (keeps file on device)"
                className="text-[#faf3e0]/45 hover:text-red-300 p-1 rounded-md cursor-pointer transition-colors shrink-0"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>

            {isActive && tx && (
              <div className="h-1 w-full bg-white/10 rounded-full overflow-hidden">
                <div
                  className={`h-full bg-emerald-400 rounded-full transition-all duration-150 ${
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

            <div className="flex items-center justify-between gap-1.5 pt-0.5">
              <span className="text-[10px] text-[#faf3e0]/45">
                {new Date(file.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
              </span>

              <div className="flex items-center gap-1">
                {isActive && tx ? (
                  <button
                    type="button"
                    onClick={() => onCancelTransfer(tx.transferId)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/10 hover:bg-white/20 text-[10px] font-medium text-[#faf3e0] cursor-pointer transition-all"
                  >
                    <Loader2 className="w-2.5 h-2.5 animate-spin text-emerald-400" />
                    <span>Cancel</span>
                  </button>
                ) : file.isLocal ? (
                  <button
                    type="button"
                    onClick={() => onOpenFile?.(file)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/10 hover:bg-white/20 text-[10px] font-medium text-[#faf3e0] cursor-pointer transition-all"
                  >
                    <Eye className="w-2.5 h-2.5" />
                    <span>Open</span>
                  </button>
                ) : isSaved ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenFile?.(file)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-[10px] font-semibold text-emerald-300 cursor-pointer transition-all"
                    >
                      {previewKind === 'video' || previewKind === 'audio' ? (
                        <Play className="w-2.5 h-2.5 fill-current" />
                      ) : (
                        <Check className="w-2.5 h-2.5" />
                      )}
                      <span>Open</span>
                    </button>
                  </>
                ) : isOffline ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.06] text-[10px] text-[#faf3e0]/50">
                    <WifiOff className="w-2.5 h-2.5" />
                    <span>Offline</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onDownload(file)}
                    className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-[#faf3e0] hover:bg-white text-[10px] font-semibold text-[#34180c] cursor-pointer transition-all"
                  >
                    <Download className="w-2.5 h-2.5" />
                    <span>Download</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
