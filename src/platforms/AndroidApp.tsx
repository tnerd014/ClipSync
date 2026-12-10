import React, { useRef, useState, useEffect } from 'react';
import { 
  Plus, 
  ChevronLeft, 
  ChevronRight, 
  Mail, 
  Trash2, 
  Copy, 
  Check, 
  Camera, 
  QrCode,
  ShieldCheck, 
  Search, 
  X, 
  RotateCcw,
  ExternalLink,
  Lock,
  Settings,
  Paperclip,
  FileText,
  FolderOpen,
  ScanText,
} from 'lucide-react';
import { NoteState, StickyColor, ClipItem, ConnectedDevice, SharedFileOffer, FileTransferProgress, SavedFileRecord } from '../types';
import { triggerHaptic, formatNoteTimestamp } from '../utils/device';
import { ClearHistoryModal } from '../components/ClearHistoryModal';
import { FileAttachmentStrip } from '../components/FileAttachmentStrip';
import { FilesHistoryList } from '../components/FilesHistoryList';
import { ResolvedTheme, resolveTheme } from '../utils/themes';

interface AndroidAppProps {
  note: NoteState;
  sessionId: string;
  connectedDevices: ConnectedDevice[];
  history: ClipItem[];
  pin?: string;
  onTextChange: (newContent: string) => void;
  onColorChange: (newColor: StickyColor) => void;
  onSaveToHistory: (content: string) => void;
  onRestoreClip: (clip: ClipItem | string) => void;
  onDeleteClip: (id: string) => void;
  onClearHistory: () => void;
  onBuzzDevices: () => void;
  onOpenScanner: () => void;
  onOpenAndroidHost?: () => void;
  isAndroidHosting?: boolean;
  onOpenPinModal?: () => void;
  onOpenTroubleshoot?: () => void;
  onNewNote: () => void;
  onOpenPermissions?: () => void;
  remoteTypingDevice?: string | null;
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
  theme?: ResolvedTheme;
  onOpenOcrScanner?: () => void;
}

export const AndroidApp: React.FC<AndroidAppProps> = ({
  note,
  connectedDevices,
  history,
  pin,
  onTextChange,
  onSaveToHistory,
  onRestoreClip,
  onDeleteClip,
  onClearHistory,
  onOpenScanner,
  onOpenAndroidHost,
  isAndroidHosting = false,
  onOpenPinModal,
  onOpenTroubleshoot,
  onNewNote,
  onOpenPermissions,
  remoteTypingDevice,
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
  theme: themeProp,
  onOpenOcrScanner,
}) => {
  const theme = themeProp || resolveTheme('notepad', 'default');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [showHistorySheet, setShowHistorySheet] = useState(false);
  const [historyTab, setHistoryTab] = useState<'notes' | 'files'>('notes');
  const [isClearModalOpen, setIsClearModalOpen] = useState(false);
  const [isClearNoteModalOpen, setIsClearNoteModalOpen] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [detectedUrls, setDetectedUrls] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1); // -1 = active draft

  // Extract URLs for easy opening
  useEffect(() => {
    const urlRegex = /(https?:\/\/[^\s]+)/gi;
    const matches = note.content.match(urlRegex) || [];
    setDetectedUrls(Array.from(new Set(matches)).slice(0, 3));
  }, [note.content]);

  const { relativeLabel: noteRelativeDate, exactLabel: formattedDateTime } = React.useMemo(
    () => formatNoteTimestamp(note.updatedAt),
    [note.updatedAt]
  );

  const handleCopy = async () => {
    if (!note.content) return;
    triggerHaptic();
    try {
      await navigator.clipboard.writeText(note.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      if (textareaRef.current) {
        textareaRef.current.select();
        document.execCommand('copy');
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }
    }
  };

  const handleRequestClearNote = () => {
    if (!note.content.trim()) return;
    triggerHaptic();
    setIsClearNoteModalOpen(true);
  };

  const confirmClearNote = () => {
    const trimmed = note.content.trim();
    if (!trimmed) return;
    triggerHaptic();
    const matchingHistoryItem =
      historyIndex >= 0 && history[historyIndex]
        ? history[historyIndex]
        : history.find((h) => h.content.trim() === trimmed);
    if (matchingHistoryItem) {
      onDeleteClip(matchingHistoryItem.id);
    }
    setHistoryIndex(-1);
    onTextChange('');
    setIsClearNoteModalOpen(false);
  };

  // Previous Note Navigation
  const handlePrevNote = () => {
    if (history.length === 0) return;
    triggerHaptic();
    const nextIdx = historyIndex + 1;
    if (nextIdx < history.length) {
      setHistoryIndex(nextIdx);
      onRestoreClip(history[nextIdx]);
    }
  };

  // Next Note Navigation
  const handleNextNote = () => {
    if (historyIndex <= 0) return;
    triggerHaptic();
    const prevIdx = historyIndex - 1;
    setHistoryIndex(prevIdx);
    onRestoreClip(history[prevIdx]);
  };

  const filteredHistory = history.filter((item) =>
    item.content.toLowerCase().includes(historySearch.toLowerCase()) ||
    item.device.toLowerCase().includes(historySearch.toLowerCase())
  );

  return (
    <div
      className="h-screen w-screen overflow-hidden flex flex-col select-none pb-[env(safe-area-inset-bottom,0px)] transition-colors duration-200"
      style={{ backgroundColor: theme.paperBg }}
    >
      {/* 1. MINIMALIST SWIFTUI HEADER */}
      <header
        className="relative z-20 flex items-center justify-between px-3 py-2 border-b shadow-sm transition-colors duration-200"
        style={{
          background: theme.headerBg,
          color: theme.headerText,
          borderColor: theme.headerBorder,
        }}
      >
        {/* Left Action Capsule: SwiftUI Minimalist Segmented Pill */}
        <div
          className="flex items-center gap-0.5 p-0.5 backdrop-blur-md rounded-full z-10 shrink-0"
          style={{ backgroundColor: theme.headerPillBg }}
        >
          <button
            onClick={() => {
              triggerHaptic();
              onOpenScanner();
            }}
            title="Scan QR"
            className="flex items-center gap-1 px-2.5 py-1 hover:bg-black/10 active:scale-95 rounded-full text-current text-[11px] font-medium tracking-tight transition-all shrink-0 cursor-pointer"
          >
            <Camera className="w-3 h-3 opacity-80 stroke-[1.8] shrink-0" />
            <span>Scan</span>
            {connectedDevices.length > 0 && !isAndroidHosting && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            )}
          </button>

          {onOpenAndroidHost && (
            <button
              onClick={() => {
                triggerHaptic();
                onOpenAndroidHost();
              }}
              title={isAndroidHosting ? 'Hosting Room (Tap for QR)' : 'Host Room (Phone-to-Phone)'}
              className="flex items-center gap-1 px-2 py-1 hover:bg-black/10 active:scale-95 rounded-full text-current text-[11px] font-medium tracking-tight transition-all shrink-0 cursor-pointer"
            >
              <QrCode className="w-3 h-3 opacity-80 stroke-[1.8] shrink-0" />
              {isAndroidHosting && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
              )}
            </button>
          )}

          {onOpenPinModal && (
            <button
              onClick={() => {
                triggerHaptic();
                onOpenPinModal();
              }}
              title="PIN"
              className="flex items-center gap-1 px-2 py-1 hover:bg-black/10 active:scale-95 rounded-full text-current opacity-85 text-[11px] font-mono font-medium shrink-0 cursor-pointer transition-all"
            >
              <Lock className="w-2.5 h-2.5 opacity-75 stroke-[1.8]" />
              <span>{pin || 'PIN'}</span>
            </button>
          )}

          {onOpenTroubleshoot && (
            <button
              onClick={() => {
                triggerHaptic();
                onOpenTroubleshoot();
              }}
              title="Settings"
              className="w-6 h-6 flex items-center justify-center hover:bg-black/10 active:scale-95 rounded-full text-current opacity-80 hover:opacity-100 transition-all shrink-0 cursor-pointer"
            >
              <Settings className="w-3 h-3 stroke-[1.8] shrink-0" />
            </button>
          )}

          {onOpenPermissions && (
            <button
              onClick={() => {
                triggerHaptic();
                onOpenPermissions();
              }}
              title="Permissions"
              className="w-6 h-6 flex items-center justify-center hover:bg-black/10 active:scale-95 rounded-full text-current opacity-80 hover:opacity-100 transition-all shrink-0 cursor-pointer"
            >
              <ShieldCheck className="w-3 h-3 stroke-[1.8] shrink-0" />
            </button>
          )}
        </div>

        {/* Center Title */}
        <div className="flex-1 text-center px-2 truncate pointer-events-none">
          <h1 className="text-sm sm:text-base font-semibold text-current tracking-tight truncate font-serif">
            Notes
          </h1>
        </div>

        {/* Right Action: SwiftUI Circular Capsule (Delete/Clear Note) */}
        <div className="flex items-center z-10 shrink-0">
          <button
            onClick={handleRequestClearNote}
            disabled={!note.content.trim()}
            title="Clear Note"
            className="w-7 h-7 flex items-center justify-center hover:bg-black/10 active:scale-90 disabled:opacity-30 disabled:pointer-events-none rounded-full text-current transition-all cursor-pointer"
            style={{ backgroundColor: theme.headerPillBg }}
          >
            <Trash2 className="w-3.5 h-3.5 stroke-[1.8]" />
          </button>
        </div>
      </header>

      {/* 2. PAPER BODY */}
      <main
        className="relative flex-1 flex flex-col overflow-hidden shadow-inner transition-colors duration-200"
        style={{ backgroundColor: theme.paperBg, color: theme.paperText }}
      >
        <div
          className="flex items-center justify-between px-6 pt-2.5 pb-1 border-b text-xs"
          style={{ borderColor: theme.borderSubtle }}
        >
          <span
            className="font-serif font-semibold tracking-tight text-xs"
            style={{ color: theme.dateAccent }}
          >
            {noteRelativeDate}
          </span>
          <span className="font-sans text-[11px] tracking-tight" style={{ color: theme.dateMuted }}>
            {formattedDateTime}
          </span>
        </div>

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
              placeholder="Write your note or paste text here... Syncs instantly with PC"
              className={`w-full h-full min-h-[300px] bg-transparent resize-none border-none outline-none select-text focus:ring-0 leading-[28px] ${
                theme.style === 'notepad' ? 'text-[20px]' : 'text-[16px]'
              }`}
              style={{ color: theme.paperText, fontFamily: theme.fontFamily }}
              autoFocus
              spellCheck="false"
            />
          </div>
        </div>

        {detectedUrls.length > 0 && (
          <div className="px-5 py-1.5 bg-[#f5ecc0]/80 border-t border-[#e2d69b]/70 flex items-center gap-1.5 overflow-x-auto z-10">
            {detectedUrls.map((url, i) => (
              <a
                key={i}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1c1917] bg-black/[0.06] hover:bg-black/[0.1] px-2.5 py-0.5 rounded-full truncate max-w-[220px] transition-colors"
              >
                <ExternalLink className="w-3 h-3 shrink-0 opacity-70" />
                <span className="truncate">{url}</span>
              </a>
            ))}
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
          className="relative z-20 flex items-center justify-around px-4 py-2 border-t transition-colors duration-200"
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
            className="w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            <ChevronLeft className="w-5 h-5 stroke-[1.8]" />
          </button>

          <button
            onClick={() => {
              triggerHaptic();
              setShowHistorySheet(true);
            }}
            title="History"
            className="relative w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
          >
            <Mail className="w-[18px] h-[18px] stroke-[1.8]" />
            {history.length > 0 && (
              <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-[#991b1b]" />
            )}
          </button>

          <button
            onClick={() => {
              triggerHaptic();
              setHistoryIndex(-1);
              onNewNote();
            }}
            title="New Note"
            className="w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
          >
            <Plus className="w-5 h-5 stroke-[2]" />
          </button>

          <button
            onClick={handleNextNote}
            disabled={historyIndex <= 0}
            title="Next Note"
            className="w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            <ChevronRight className="w-5 h-5 stroke-[1.8]" />
          </button>

          {onOpenOcrScanner && (
            <button
              type="button"
              onClick={() => {
                triggerHaptic();
                onOpenOcrScanner();
              }}
              title="Scan text with camera (OCR)"
              className="w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
            >
              <ScanText className="w-[18px] h-[18px] stroke-[1.8]" />
            </button>
          )}

          {onAttachFiles && (
            <button
              type="button"
              onClick={() => {
                triggerHaptic();
                if (onPickNativeFiles) {
                  onPickNativeFiles();
                } else {
                  fileInputRef.current?.click();
                }
              }}
              title="Attach file (direct P2P)"
              className="relative w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 transition-all cursor-pointer"
            >
              <Paperclip className="w-[17px] h-[17px] stroke-[1.8]" />
              {sharedFiles.length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-700" />
              )}
            </button>
          )}

          <button
            onClick={handleCopy}
            disabled={!note.content.trim()}
            title="Copy"
            className="w-8 h-8 flex items-center justify-center rounded-full text-current hover:bg-black/[0.08] active:scale-90 disabled:opacity-25 disabled:pointer-events-none transition-all cursor-pointer"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-700 stroke-[2.2]" /> : <Copy className="w-4 h-4 stroke-[1.8]" />}
          </button>
        </footer>
      </main>

      {/* 4. SLIDE-IN SIDEBAR DRAWER FOR HISTORY WITH HEADER COLOR SCHEME & SWIFTUI UI/UX */}
      {showHistorySheet && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px] animate-in fade-in duration-150"
          onClick={() => setShowHistorySheet(false)}
        >
          <aside
            className="w-[275px] max-w-[82vw] h-full flex flex-col border-l border-black/40 shadow-2xl p-3.5 space-y-3 animate-in slide-in-from-right duration-200"
            style={{ background: theme.sidebarBg, color: theme.sidebarText }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sidebar Header: Notes / Files Tabs + Pill Actions */}
            <div className="flex items-center justify-between gap-1.5 pt-0.5">
              <div className="flex items-center bg-black/30 rounded-full p-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setHistoryTab('notes')}
                  className={`inline-flex items-center gap-1 whitespace-nowrap px-2.5 py-0.5 rounded-full text-[11px] font-medium transition-all cursor-pointer ${
                    historyTab === 'notes'
                      ? 'bg-[#faf3e0] text-[#34180c]'
                      : 'text-[#faf3e0]/75 hover:text-[#faf3e0]'
                  }`}
                >
                  <FileText className="w-3 h-3 shrink-0" />
                  <span>Notes</span>
                  {history.length > 0 && (
                    <span className="text-[10px] opacity-80 font-mono">{history.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryTab('files')}
                  className={`inline-flex items-center gap-1 whitespace-nowrap px-2.5 py-0.5 rounded-full text-[11px] font-medium transition-all cursor-pointer ${
                    historyTab === 'files'
                      ? 'bg-[#faf3e0] text-[#34180c]'
                      : 'text-[#faf3e0]/75 hover:text-[#faf3e0]'
                  }`}
                >
                  <FolderOpen className="w-3 h-3 shrink-0" />
                  <span>Files</span>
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
                  onClick={() => setShowHistorySheet(false)}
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
                      triggerHaptic();
                      onRestoreClip(item);
                      setShowHistorySheet(false);
                    }}
                    className="p-2.5 bg-black/25 hover:bg-black/35 active:scale-[0.99] rounded-xl cursor-pointer transition-all flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between text-[10px] text-[#faf3e0]/60">
                      <span className="text-[#faf3e0]/85 font-medium truncate max-w-[115px]">{item.device}</span>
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
