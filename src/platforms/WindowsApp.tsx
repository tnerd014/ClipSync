import React, { useState, useRef, useEffect } from 'react';
import {
  Plus,
  ChevronLeft,
  ChevronRight,
  Trash2,
  Mail,
  QrCode,
  Copy,
  Check,
  ScanText,
  Loader2,
  Minus,
  Square,
  X,
  Search,
  ExternalLink,
  RotateCcw,
  Pin,
  LayoutTemplate,
  Paperclip,
  Upload,
  Globe,
  Settings,
  FileText,
  FolderOpen,
  Keyboard,
} from 'lucide-react';
import { NoteState, ClipItem, ConnectedDevice, SharedFileOffer, FileTransferProgress, SavedFileRecord } from '../types';
import { ClearHistoryModal } from '../components/ClearHistoryModal';
import { FileAttachmentStrip } from '../components/FileAttachmentStrip';
import { FilesHistoryList } from '../components/FilesHistoryList';
import { ResolvedTheme, resolveTheme } from '../utils/themes';
import { formatNoteTimestamp } from '../utils/device';

interface WindowsAppProps {
  note: NoteState;
  history: ClipItem[];
  connectedDevices: ConnectedDevice[];
  isConnected?: boolean;
  sessionId: string;
  pin: string;
  lanIp: string;
  lanPort: number;
  remoteTypingDevice: string | null;
  soundEnabled?: boolean;
  onToggleSound?: () => void;
  onTextChange: (content: string) => void;
  onColorChange?: (color: any) => void;
  onFontSizeChange?: (size: any) => void;
  onSaveToHistory: (content: string) => void;
  onRestoreClip: (clip: ClipItem | string) => void;
  onDeleteClip: (id: string) => void;
  onClearHistory: () => void;
  onBuzzDevices: () => void;
  onNewNote: () => void;
  onOpenLanModal: () => void;
  onOpenTroubleshoot?: () => void;
  sharedFiles?: SharedFileOffer[];
  allFiles?: SharedFileOffer[];
  fileTransfers?: Record<string, FileTransferProgress>;
  savedFiles?: Record<string, SavedFileRecord>;
  onAttachFiles?: (files: FileList | File[]) => void;
  onPickNativeFiles?: () => void;
  onDownloadFile?: (file: SharedFileOffer) => void;
  onOpenFile?: (file: SharedFileOffer) => void;
  onRemoveFile?: (fileId: string) => void;
  onCancelTransfer?: (transferId: string) => void;
  isInternetRoom?: boolean;
  theme?: ResolvedTheme;
  liveTypeEnabled?: boolean;
  onToggleLiveType?: () => void;
  onScanText?: () => void;
  isScanningText?: boolean;
}

export const WindowsApp: React.FC<WindowsAppProps> = ({
  note,
  history,
  connectedDevices,
  sessionId,
  pin,
  lanIp,
  lanPort,
  remoteTypingDevice,
  onTextChange,
  onSaveToHistory,
  onRestoreClip,
  onDeleteClip,
  onClearHistory,
  onNewNote,
  onOpenLanModal,
  onOpenTroubleshoot,
  sharedFiles = [],
  allFiles = [],
  fileTransfers = {},
  savedFiles = {},
  onAttachFiles,
  onPickNativeFiles,
  onDownloadFile,
  onOpenFile,
  onRemoveFile,
  onCancelTransfer,
  isInternetRoom = false,
  theme: themeProp,
  liveTypeEnabled = false,
  onToggleLiveType,
  onScanText,
  isScanningText = false,
}) => {
  const theme = themeProp || resolveTheme('notepad', 'default');
  const [copied, setCopied] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<'notes' | 'files'>('notes');
  const [historySearch, setHistorySearch] = useState('');
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [currentTime, setCurrentTime] = useState(new Date());
  const [isClearModalOpen, setIsClearModalOpen] = useState(false);
  const [isClearNoteModalOpen, setIsClearNoteModalOpen] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [isLiveTypePanelOpen, setIsLiveTypePanelOpen] = useState(false);

  // Desktop Sticky Note Widget States (Always on Top & Mini Widget Mode)
  const initialWidget =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('widget') === '1';
  const [isPinned, setIsPinned] = useState(initialWidget);
  const [isWidgetMode, setIsWidgetMode] = useState(initialWidget);
  const isElectron = typeof window !== 'undefined' && Boolean((window as any).electronAPI);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  // Live clock for the "Today  12/4/2026 12:35 PM" header line
  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!isLiveTypePanelOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsLiveTypePanelOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLiveTypePanelOpen]);

  // Listen for native Electron Always-on-Top / Widget state changes (e.g. from system tray)
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (api?.getWindowState) {
      api.getWindowState().then((state: any) => {
        if (state) {
          setIsPinned(Boolean(state.alwaysOnTop));
          setIsWidgetMode(Boolean(state.isWidgetMode));
        }
      }).catch(() => {});
    }
    if (api?.onAlwaysOnTopChanged) {
      const unsub = api.onAlwaysOnTopChanged((val: boolean) => setIsPinned(val));
      return () => {
        if (typeof unsub === 'function') unsub();
      };
    }
  }, []);

  // Extract URLs in note for quick click-to-open
  const detectedUrls = React.useMemo(() => {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    return note.content.match(urlRegex) || [];
  }, [note.content]);

  const handleCopy = async () => {
    if (!note.content.trim()) return;
    try {
      await navigator.clipboard.writeText(note.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      const el = document.createElement('textarea');
      el.value = note.content;
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  // Cycle backward/forward through note history using the < and > buttons
  const handlePrevNote = () => {
    if (history.length === 0) return;
    const nextIdx = Math.min(historyIndex + 1, history.length - 1);
    setHistoryIndex(nextIdx);
    onRestoreClip(history[nextIdx]);
  };

  const handleNextNote = () => {
    if (history.length === 0) return;
    if (historyIndex <= 0) {
      setHistoryIndex(-1);
      return;
    }
    const prevIdx = historyIndex - 1;
    setHistoryIndex(prevIdx);
    onRestoreClip(history[prevIdx]);
  };

  const handleRequestClearNote = () => {
    if (!note.content.trim()) return;
    setIsClearNoteModalOpen(true);
  };

  const confirmClearNote = () => {
    const trimmed = note.content.trim();
    if (trimmed) {
      const matchingHistoryItem =
        historyIndex >= 0 && history[historyIndex]
          ? history[historyIndex]
          : history.find((h) => h.content.trim() === trimmed);
      if (matchingHistoryItem) {
        onDeleteClip(matchingHistoryItem.id);
      }
    }
    setHistoryIndex(-1);
    onTextChange('');
    setIsClearNoteModalOpen(false);
    textareaRef.current?.focus();
  };

  // Electron Window Controls (Fallback for web preview; native Windows 11 titleBarOverlay handles these on PC)
  const handleMinimize = () => {
    if ((window as any).electronAPI?.minimizeWindow) {
      (window as any).electronAPI.minimizeWindow();
    }
  };

  const handleMaximize = () => {
    if ((window as any).electronAPI?.maximizeWindow) {
      (window as any).electronAPI.maximizeWindow();
    }
  };

  const handleClose = () => {
    if ((window as any).electronAPI?.closeWindow) {
      (window as any).electronAPI.closeWindow();
    }
  };

  // Pin to Screen (Always on Top Sticky Note)
  const handleTogglePin = async () => {
    const nextPinned = !isPinned;
    setIsPinned(nextPinned);
    if ((window as any).electronAPI?.toggleAlwaysOnTop) {
      const confirmed = await (window as any).electronAPI.toggleAlwaysOnTop(nextPinned);
      setIsPinned(Boolean(confirmed));
    }
  };

  // Toggle Compact Desktop Sticky Note Widget Mode
  const handleToggleWidget = async () => {
    const nextWidget = !isWidgetMode;
    setIsWidgetMode(nextWidget);
    if (nextWidget && !isPinned) {
      setIsPinned(true);
    }
    if ((window as any).electronAPI?.toggleWidgetMode) {
      const res = await (window as any).electronAPI.toggleWidgetMode(nextWidget);
      if (res) {
        setIsWidgetMode(Boolean(res.isWidgetMode));
        setIsPinned(Boolean(res.alwaysOnTop));
      }
    }
  };

  const filteredHistory = history.filter(
    (item) =>
      item.content.toLowerCase().includes(historySearch.toLowerCase()) ||
      item.device.toLowerCase().includes(historySearch.toLowerCase())
  );

  const { relativeLabel: noteRelativeDate, exactLabel: formattedDateTime } = formatNoteTimestamp(
    note.updatedAt || currentTime.getTime()
  );

  const displayLanLabel = isInternetRoom
    ? sessionId && sessionId !== 'DEFAULT'
      ? sessionId
      : 'Internet'
    : lanIp && lanIp !== '127.0.0.1' && lanIp !== 'localhost'
      ? lanIp
      : 'LAN Sync';

  return (
    <div
      className={`h-screen w-screen overflow-hidden flex flex-col select-none font-sans shadow-2xl transition-all duration-200 border ${
        isPinned ? 'border-white/20' : ''
      }`}
      style={{
        backgroundColor: theme.paperBg,
        borderColor: isPinned ? undefined : theme.headerBorder,
      }}
    >
      {/* 1. MINIMALIST SWIFTUI HEADER (Draggable Titlebar + Native Windows 11 Overlay Space) */}
      <header
        className={`relative z-30 flex items-center justify-between border-b shadow-sm transition-colors duration-200 ${
          isWidgetMode ? 'h-[36px] pl-2' : 'h-[38px] pl-2.5'
        } ${isElectron && !isWidgetMode ? 'pr-[138px]' : 'pr-2'}`}
        style={{
          WebkitAppRegion: 'drag',
          background: theme.headerBg,
          color: theme.headerText,
          borderColor: theme.headerBorder,
        } as any}
        onDoubleClick={handleMaximize}
      >
        {/* Left Section: SwiftUI Minimalist Segmented Pill */}
        <div
          className="flex items-center gap-0.5 p-0.5 backdrop-blur-md rounded-full z-10 shrink-0"
          style={{ WebkitAppRegion: 'no-drag', backgroundColor: theme.headerPillBg } as any}
        >
          <button
            onClick={onOpenLanModal}
            title={
              isInternetRoom
                ? `Internet Room: ${sessionId} | PIN: ${pin}`
                : `LAN: ${lanIp}:${lanPort} | PIN: ${pin}`
            }
            className={`flex items-center justify-center gap-1 hover:bg-black/10 active:scale-95 rounded-full text-current text-[11px] font-medium tracking-tight transition-all cursor-pointer ${
              isWidgetMode ? 'w-6 h-6 p-0' : 'px-2.5 py-0.5 max-w-[135px]'
            }`}
          >
            {isInternetRoom ? (
              <Globe className="w-3 h-3 text-sky-400 stroke-[1.9] shrink-0" />
            ) : (
              <QrCode className="w-3 h-3 opacity-80 stroke-[1.8] shrink-0" />
            )}
            {!isWidgetMode && (
              <span className="font-mono text-[11px] truncate">{displayLanLabel}</span>
            )}
            {connectedDevices.length > 0 && (
              <span className="flex items-center gap-0.5 text-emerald-400 text-[10px] font-semibold shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                {!isWidgetMode && connectedDevices.length}
              </span>
            )}
          </button>

          {!isWidgetMode && (
            <button
              onClick={onOpenLanModal}
              title={`PIN: ${pin}`}
              className="hidden sm:flex items-center gap-1 px-2 py-0.5 hover:bg-black/10 active:scale-95 rounded-full text-current opacity-85 hover:opacity-100 text-[11px] font-mono font-medium cursor-pointer transition-all"
            >
              <span>{pin}</span>
            </button>
          )}
        </div>

        {/* Center Draggable Grab Area */}
        <div
          className="flex-1 h-full flex flex-col items-center justify-center px-1 truncate cursor-move"
          style={{ WebkitAppRegion: 'drag' } as any}
        >
          {!isWidgetMode && (
            <h1 className="text-sm font-semibold text-current tracking-tight truncate font-serif pointer-events-none select-none">
              Notes
            </h1>
          )}
        </div>

        {/* Right Section: SwiftUI Minimalist Capsule Actions */}
        <div
          className="flex items-center gap-1 z-10 shrink-0"
          style={{ WebkitAppRegion: 'no-drag' } as any}
        >
          <div
            className="flex items-center gap-0.5 p-0.5 backdrop-blur-md rounded-full"
            style={{ backgroundColor: theme.headerPillBg }}
          >
            <button
              onClick={() => {
                setHistoryIndex(-1);
                onNewNote();
              }}
              title="New Note"
              className="w-6 h-6 flex items-center justify-center hover:bg-black/10 active:scale-95 rounded-full text-current opacity-85 hover:opacity-100 transition-all cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2]" />
            </button>

            {onToggleLiveType && (
              <button
                onClick={() => setIsLiveTypePanelOpen((prev) => !prev)}
                title={
                  liveTypeEnabled
                    ? 'Live Type ON — click to manage'
                    : 'Live Type to Cursor — type from phone into any PC app'
                }
                className={`w-6 h-6 rounded-full transition-all cursor-pointer flex items-center justify-center active:scale-95 ${
                  liveTypeEnabled
                    ? 'bg-emerald-500/25 text-emerald-400'
                    : isLiveTypePanelOpen
                      ? 'bg-black/15 text-current opacity-100'
                      : 'text-current opacity-75 hover:opacity-100 hover:bg-black/10'
                }`}
              >
                <Keyboard className="w-3 h-3 stroke-[1.9]" />
              </button>
            )}

            <button
              onClick={handleTogglePin}
              title={isPinned ? 'Unpin' : 'Pin on Top'}
              className={`w-6 h-6 rounded-full transition-all cursor-pointer flex items-center justify-center active:scale-95 text-current ${
                isPinned
                  ? 'bg-black/15 opacity-100'
                  : 'opacity-75 hover:opacity-100 hover:bg-black/10'
              }`}
            >
              <Pin className={`w-3 h-3 stroke-[1.8] transition-transform ${isPinned ? 'rotate-45 fill-current' : ''}`} />
            </button>

            <button
              onClick={handleToggleWidget}
              title={isWidgetMode ? 'Standard Size' : 'Mini Widget'}
              className={`w-6 h-6 rounded-full transition-all cursor-pointer flex items-center justify-center active:scale-95 text-current ${
                isWidgetMode
                  ? 'bg-black/15 opacity-100'
                  : 'opacity-75 hover:opacity-100 hover:bg-black/10'
              }`}
            >
              <LayoutTemplate className="w-3 h-3 stroke-[1.8]" />
            </button>

            {onOpenTroubleshoot && !isWidgetMode && (
              <button
                onClick={onOpenTroubleshoot}
                title="Settings & Downloads"
                className="w-6 h-6 rounded-full transition-all cursor-pointer flex items-center justify-center active:scale-95 text-current opacity-75 hover:opacity-100 hover:bg-black/10"
              >
                <Settings className="w-3 h-3 stroke-[1.8]" />
              </button>
            )}
          </div>

          {!isElectron && !isWidgetMode && (
            <div className="flex items-center gap-0.5 pl-0.5">
              <button
                onClick={handleMinimize}
                title="Minimize"
                className="w-6 h-6 flex items-center justify-center hover:bg-black/10 rounded-full text-current opacity-75 hover:opacity-100 transition-colors cursor-pointer"
              >
                <Minus className="w-3 h-3 stroke-[1.8]" />
              </button>
              <button
                onClick={handleMaximize}
                title="Maximize"
                className="w-6 h-6 flex items-center justify-center hover:bg-black/10 rounded-full text-current opacity-75 hover:opacity-100 transition-colors cursor-pointer"
              >
                <Square className="w-2.5 h-2.5 stroke-[1.8]" />
              </button>
              <button
                onClick={handleClose}
                title="Close"
                className="w-6 h-6 flex items-center justify-center hover:bg-red-500/80 rounded-full text-current opacity-75 hover:text-white hover:opacity-100 transition-colors cursor-pointer"
              >
                <X className="w-3 h-3 stroke-[1.8]" />
              </button>
            </div>
          )}
        </div>
      </header>

      {/* 2. PAPER BODY */}
      <main
        className="relative flex-1 flex flex-col overflow-hidden shadow-inner transition-colors duration-200"
        style={{ backgroundColor: theme.paperBg, color: theme.paperText }}
        onDragEnter={(e) => {
          if (!onAttachFiles) return;
          if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
            e.preventDefault();
            dragDepthRef.current += 1;
            setIsDraggingFile(true);
          }
        }}
        onDragOver={(e) => {
          if (!onAttachFiles) return;
          if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDragLeave={(e) => {
          if (!onAttachFiles) return;
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFile(false);
          }
        }}
        onDrop={(e) => {
          if (!onAttachFiles) return;
          e.preventDefault();
          dragDepthRef.current = 0;
          setIsDraggingFile(false);
          if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            onAttachFiles(e.dataTransfer.files);
          }
        }}
      >
        {isDraggingFile && (
          <div className="absolute inset-2 z-30 rounded-xl border-2 border-dashed border-[#6e3b26]/70 bg-[#fbf5cd]/92 backdrop-blur-[2px] flex flex-col items-center justify-center gap-1.5 pointer-events-none animate-in fade-in duration-100">
            <div className="w-9 h-9 rounded-full bg-[#452315]/10 flex items-center justify-center text-[#452315]">
              <Upload className="w-4 h-4 stroke-[2]" />
            </div>
            <p className="text-xs font-semibold text-[#2b170e] tracking-tight">
              Drop file to stream peer-to-peer
            </p>
            <p className="text-[10px] text-[#6e3b26]/80">
              Direct device-to-device · No server storage
            </p>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0 && onAttachFiles) {
              onAttachFiles(e.target.files);
            }
            e.target.value = '';
          }}
        />
        {!isWidgetMode && (
          <div
            className="flex items-center justify-between px-6 pt-2.5 pb-1 border-b text-xs"
            style={{ borderColor: theme.borderSubtle }}
          >
            <div className="flex items-center gap-2">
              <span
                className="font-serif font-semibold tracking-tight text-xs"
                style={{ color: theme.dateAccent }}
              >
                {noteRelativeDate}
              </span>
              {isPinned && (
                <span
                  className="flex items-center gap-1 text-[10px] font-medium bg-black/[0.06] px-2 py-0.5 rounded-full"
                  style={{ color: theme.footerIcon }}
                >
                  <Pin className="w-2.5 h-2.5 rotate-45" />
                  <span>Pinned</span>
                </span>
              )}
              {liveTypeEnabled && (
                <button
                  type="button"
                  onClick={() => setIsLiveTypePanelOpen(true)}
                  className="flex items-center gap-1 text-[10px] font-semibold text-emerald-600 bg-emerald-500/15 hover:bg-emerald-500/25 px-2 py-0.5 rounded-full transition-colors cursor-pointer"
                >
                  <Keyboard className="w-2.5 h-2.5" />
                  <span>Live Type</span>
                </button>
              )}
            </div>
            <span className="font-sans text-[11px] tracking-tight" style={{ color: theme.dateMuted }}>
              {formattedDateTime}
            </span>
          </div>
        )}

        {/* Lined Paper Canvas with Optional Left Red Margin Rule */}
        <div className="relative flex-1 flex overflow-hidden">
          {theme.showMarginRule && (
            <div
              className="absolute top-0 bottom-0 left-[44px] w-px pointer-events-none z-10"
              style={{ backgroundColor: theme.marginRuleColor }}
            />
          )}

          <div
            className={`flex-1 h-full w-full overflow-y-auto py-2 relative ${
              theme.showMarginRule ? 'pl-[54px] pr-4' : 'px-5'
            }`}
            style={
              theme.showLines
                ? {
                    background: `repeating-linear-gradient(to bottom, transparent, transparent 27px, ${theme.lineColor} 27px, ${theme.lineColor} 28px)`,
                  }
                : undefined
            }
          >
            <textarea
              ref={textareaRef}
              value={note.content}
              onChange={(e) => {
                setHistoryIndex(-1);
                onTextChange(e.target.value);
              }}
              onPaste={(e) => {
                if (!onAttachFiles || !e.clipboardData?.items) return;
                const pastedImages: File[] = [];
                for (let i = 0; i < e.clipboardData.items.length; i++) {
                  const item = e.clipboardData.items[i];
                  if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const blob = item.getAsFile();
                    if (blob) {
                      const ext = (item.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
                      const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
                      const fileName =
                        blob.name && blob.name !== 'image.png'
                          ? blob.name
                          : `screenshot-${stamp}.${ext}`;
                      pastedImages.push(new File([blob], fileName, { type: item.type }));
                    }
                  }
                }
                if (pastedImages.length > 0) {
                  e.preventDefault();
                  onAttachFiles(pastedImages);
                }
              }}
              placeholder="Type note, paste screenshot (Ctrl+V), or drop files..."
              className={`w-full h-full min-h-[200px] bg-transparent resize-none border-none outline-none select-text focus:ring-0 leading-[28px] ${
                theme.style === 'notepad' ? 'text-[20px]' : 'text-[15px]'
              }`}
              style={{ color: theme.paperText, fontFamily: theme.fontFamily }}
              autoFocus
              spellCheck="false"
            />
          </div>
        </div>

        {/* Detected URL Quick Access Pill */}
        {detectedUrls.length > 0 && (
          <div className="px-5 py-1.5 bg-[#f5ecc0]/80 border-t border-[#e2d69b]/70 flex items-center gap-1.5 overflow-x-auto z-10">
            {detectedUrls.map((url, i) => (
              <a
                key={i}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1c1917] bg-black/[0.06] hover:bg-black/[0.1] px-2.5 py-0.5 rounded-full truncate max-w-[260px] transition-colors"
              >
                <ExternalLink className="w-3 h-3 shrink-0 opacity-70" />
                <span className="truncate">{url}</span>
              </a>
            ))}
          </div>
        )}

        {/* Direct P2P File Attachment Strip */}
        {onDownloadFile && onRemoveFile && onCancelTransfer && (
          <FileAttachmentStrip
            files={sharedFiles}
            transfers={fileTransfers}
            savedFiles={savedFiles}
            theme={theme}
            onDownload={onDownloadFile}
            onOpenFile={onOpenFile}
            onRemove={onRemoveFile}
            onCancelTransfer={onCancelTransfer}
          />
        )}

        {/* 3. SWIFTUI MINIMALIST BOTTOM TOOLBAR */}
        <footer
          className="relative z-20 flex items-center justify-around px-3 py-1.5 border-t transition-colors duration-200"
          style={{
            backgroundColor: theme.footerBg,
            borderColor: theme.borderSubtle,
            color: theme.footerIcon,
          }}
        >
          <button
            onClick={handlePrevNote}
            disabled={history.length === 0 || historyIndex >= history.length - 1}
            title="Previous Note"
            className="w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4 stroke-[1.8]" />
          </button>

          <button
            onClick={() => setIsHistoryOpen(!isHistoryOpen)}
            title="History"
            className="relative w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
          >
            <Mail className="w-4 h-4 stroke-[1.8]" />
            {history.length > 0 && (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#991b1b]" />
            )}
          </button>

          <button
            onClick={handleRequestClearNote}
            disabled={!note.content.trim()}
            title="Clear Note"
            className="w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            <Trash2 className="w-4 h-4 stroke-[1.8]" />
          </button>

          <button
            onClick={handleNextNote}
            disabled={historyIndex <= 0}
            title="Next Note"
            className="w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            <ChevronRight className="w-4 h-4 stroke-[1.8]" />
          </button>

          {onScanText && (
            <button
              type="button"
              onClick={onScanText}
              disabled={isScanningText}
              title={isScanningText ? 'Extracting text...' : 'Extract text from image (OCR)'}
              className="w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-50 transition-all cursor-pointer"
            >
              {isScanningText ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin stroke-[2]" />
              ) : (
                <ScanText className="w-3.5 h-3.5 stroke-[1.8]" />
              )}
            </button>
          )}

          {onAttachFiles && (
            <button
              type="button"
              onClick={() => {
                if (onPickNativeFiles) {
                  onPickNativeFiles();
                } else {
                  fileInputRef.current?.click();
                }
              }}
              title="Attach file (direct P2P)"
              className="relative w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
            >
              <Paperclip className="w-3.5 h-3.5 stroke-[1.8]" />
              {sharedFiles.length > 0 && (
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-700" />
              )}
            </button>
          )}

          <button
            onClick={handleCopy}
            disabled={!note.content.trim()}
            title="Copy"
            className="w-7 h-7 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-700 stroke-[2.2]" /> : <Copy className="w-3.5 h-3.5 stroke-[1.8]" />}
          </button>
        </footer>
      </main>

      {/* 4. SLIDE-IN SIDEBAR DRAWER FOR HISTORY BELOW HEADER (NEVER COVERED BY WINDOWS CONTROLS) */}
      {isHistoryOpen && (
        <div
          className={`fixed left-0 right-0 bottom-0 z-40 flex justify-end bg-black/50 backdrop-blur-[2px] animate-in fade-in duration-150 ${
            isWidgetMode ? 'top-[36px]' : 'top-[38px]'
          }`}
          onClick={() => setIsHistoryOpen(false)}
        >
          <aside
            className="w-[265px] max-w-[85vw] h-full flex flex-col border-l border-black/40 shadow-2xl p-3.5 space-y-3 animate-in slide-in-from-right duration-200"
            style={{ background: theme.sidebarBg, color: theme.sidebarText }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sidebar Header: Notes / Files Tabs + Pill Actions */}
            <div className="flex items-center justify-between gap-1.5 pt-0.5">
              <div className="flex items-center bg-black/30 rounded-full p-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setHistoryTab('notes')}
                  title={`Notes (${history.length})`}
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full text-[11px] font-medium transition-all cursor-pointer ${
                    isWidgetMode ? 'px-2 py-1' : 'px-2.5 py-0.5'
                  } ${
                    historyTab === 'notes'
                      ? 'bg-[#faf3e0] text-[#34180c]'
                      : 'text-[#faf3e0]/75 hover:text-[#faf3e0]'
                  }`}
                >
                  <FileText className="w-3 h-3 shrink-0" />
                  {!isWidgetMode && <span>Notes</span>}
                  {history.length > 0 && (
                    <span className="text-[10px] opacity-80 font-mono">{history.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryTab('files')}
                  title={`Files (${allFiles.length})`}
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full text-[11px] font-medium transition-all cursor-pointer ${
                    isWidgetMode ? 'px-2 py-1' : 'px-2.5 py-0.5'
                  } ${
                    historyTab === 'files'
                      ? 'bg-[#faf3e0] text-[#34180c]'
                      : 'text-[#faf3e0]/75 hover:text-[#faf3e0]'
                  }`}
                >
                  <FolderOpen className="w-3 h-3 shrink-0" />
                  {!isWidgetMode && <span>Files</span>}
                  {allFiles.length > 0 && (
                    <span className="text-[10px] opacity-80 font-mono">{allFiles.length}</span>
                  )}
                </button>
              </div>
              <div className="flex items-center gap-1">
                {historyTab === 'notes' && history.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsClearModalOpen(true)}
                    className="px-2 py-1 rounded-full bg-red-500/20 hover:bg-red-500/30 active:scale-95 text-[10px] font-medium text-red-300 transition-all cursor-pointer"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setIsHistoryOpen(false)}
                  className="px-2 py-1 rounded-full bg-black/25 hover:bg-white/10 active:scale-95 text-[10px] font-medium text-[#faf3e0]/90 transition-all cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>

            {/* SwiftUI Search Bar */}
            {(historyTab === 'notes' ? history.length > 1 : allFiles.length > 1) && (
              <div className="relative">
                <Search className="w-3 h-3 text-[#faf3e0]/50 absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  placeholder={historyTab === 'notes' ? 'Search notes...' : 'Search files...'}
                  className="w-full bg-black/25 rounded-xl pl-7 pr-2.5 py-1 text-xs text-[#faf3e0] placeholder:text-[#faf3e0]/45 outline-none focus:bg-black/35 transition-colors"
                />
              </div>
            )}

            {/* Notes or Files List */}
            <div className="flex-1 overflow-y-auto space-y-1.5 pr-0.5">
              {historyTab === 'files' ? (
                <FilesHistoryList
                  files={allFiles}
                  transfers={fileTransfers}
                  savedFiles={savedFiles}
                  search={historySearch}
                  onDownload={(file) => onDownloadFile?.(file)}
                  onOpenFile={onOpenFile}
                  onRemove={(fileId) => onRemoveFile?.(fileId)}
                  onCancelTransfer={(txId) => onCancelTransfer?.(txId)}
                />
              ) : filteredHistory.length === 0 ? (
                <div className="h-32 flex items-center justify-center text-xs text-[#faf3e0]/50">
                  No saved notes
                </div>
              ) : (
                filteredHistory.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => {
                      onRestoreClip(item);
                      setIsHistoryOpen(false);
                    }}
                    className="p-2.5 bg-black/25 hover:bg-black/35 active:scale-[0.99] rounded-xl cursor-pointer transition-all flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between text-[10px] text-[#faf3e0]/60">
                      <span className="text-[#faf3e0]/85 font-medium truncate max-w-[110px]">{item.device}</span>
                      <div className="flex items-center gap-1.5">
                        {item.fileIds && item.fileIds.length > 0 && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-white/10 text-[9px] text-[#f7d89c]">
                            <Paperclip className="w-2.5 h-2.5" />
                            <span>{item.fileIds.length}</span>
                          </span>
                        )}
                        <span>{new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteClip(item.id);
                          }}
                          className="text-[#faf3e0]/50 hover:text-red-300 p-0.5 cursor-pointer transition-colors"
                          title="Delete"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    <p className="text-xs text-[#faf3e0]/95 line-clamp-2 whitespace-pre-wrap leading-snug">
                      {item.content}
                    </p>
                  </div>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Confirm Clear Current Note Modal (Saves to History + Asks Yes or No) */}
      {isClearNoteModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/60 backdrop-blur-sm animate-in fade-in"
          onClick={() => setIsClearNoteModalOpen(false)}
        >
          <div
            className="w-full max-w-[230px] bg-gradient-to-b from-[#452315] via-[#34180c] to-[#240f06] border border-black/40 rounded-2xl shadow-2xl p-4 text-[#faf3e0] space-y-3 select-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-center space-y-1">
              <p className="text-xs font-semibold text-[#faf3e0]/95 tracking-tight">
                Delete Note?
              </p>
              <p className="text-[11px] text-[#faf3e0]/70 leading-snug">
                Are you sure you want to delete this note?
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => setIsClearNoteModalOpen(false)}
                className="py-1.5 rounded-xl bg-black/25 hover:bg-white/10 active:scale-[0.98] text-xs font-medium text-[#faf3e0]/90 transition-all cursor-pointer"
              >
                No
              </button>
              <button
                type="button"
                onClick={confirmClearNote}
                className="py-1.5 rounded-xl bg-red-500/25 hover:bg-red-500/35 active:scale-[0.98] text-xs font-semibold text-red-300 transition-all cursor-pointer"
              >
                Yes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Live Type to Cursor Popover (Minimalist Toggle + Guide) */}
      {isLiveTypePanelOpen && onToggleLiveType && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setIsLiveTypePanelOpen(false)}
          />
          <div
            className="fixed top-[42px] right-2.5 w-[244px] max-w-[calc(100vw-20px)] z-50 bg-[#161618]/95 backdrop-blur-2xl border border-white/[0.08] rounded-2xl shadow-[0_16px_40px_-10px_rgba(0,0,0,0.75)] p-3.5 text-zinc-100 select-none animate-in fade-in"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header + Inline Pill Switch */}
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Keyboard
                  className={`w-3.5 h-3.5 shrink-0 transition-colors ${
                    liveTypeEnabled ? 'text-emerald-400' : 'text-zinc-400'
                  }`}
                />
                <span className="text-[12px] font-medium tracking-[-0.01em] text-zinc-100 truncate">
                  Live Type
                </span>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={liveTypeEnabled}
                onClick={onToggleLiveType}
                className={`relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full transition-colors duration-200 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-white/25 ${
                  liveTypeEnabled ? 'bg-emerald-500' : 'bg-white/[0.12] hover:bg-white/[0.18]'
                }`}
              >
                <span
                  className={`inline-block h-[14px] w-[14px] transform rounded-full bg-white shadow-sm transition-transform duration-200 ${
                    liveTypeEnabled ? 'translate-x-[19px]' : 'translate-x-[3px]'
                  }`}
                />
              </button>
            </div>

            <div className="my-3 h-px bg-white/[0.06]" />

            {/* Clean 3-Step Guide */}
            <ol className="space-y-2 text-[11px] leading-[1.35] text-zinc-400">
              <li className="flex items-baseline gap-2">
                <span className="text-[10px] font-mono text-zinc-500 shrink-0">01</span>
                <span>Switch <span className="text-zinc-200">Live Type</span> on above</span>
              </li>
              <li className="flex items-baseline gap-2">
                <span className="text-[10px] font-mono text-zinc-500 shrink-0">02</span>
                <span>Click into <span className="text-zinc-200">Word</span> or any text box</span>
              </li>
              <li className="flex items-baseline gap-2">
                <span className="text-[10px] font-mono text-zinc-500 shrink-0">03</span>
                <span>Type or dictate from your phone</span>
              </li>
            </ol>

            {/* Quiet Status Footer */}
            <div className="mt-3 pt-2.5 border-t border-white/[0.05] flex items-center gap-1.5 text-[10px] text-zinc-500">
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  liveTypeEnabled ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'
                }`}
              />
              <span className="truncate">
                {liveTypeEnabled
                  ? 'Active — click any PC app to type'
                  : 'Auto-pauses inside NoteJotter'}
              </span>
            </div>
          </div>
        </>
      )}

      {/* Confirmation Modal */}
      <ClearHistoryModal
        isOpen={isClearModalOpen}
        onClose={() => setIsClearModalOpen(false)}
        onConfirm={onClearHistory}
        itemCount={history.length}
      />
    </div>
  );
};
