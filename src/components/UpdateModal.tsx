import React from 'react';
import { ArrowDownToLine, ExternalLink } from 'lucide-react';
import { UpdateReleaseInfo, isTrustedGitHubUrl } from '../utils/updater';

interface UpdateModalProps {
  isOpen: boolean;
  release: UpdateReleaseInfo | null;
  platform: 'windows' | 'android';
  isElectron: boolean;
  onClose: () => void;
  onSkipVersion: (version: string) => void;
  onDownloadStart: (release: UpdateReleaseInfo) => void;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  isOpen,
  release,
  platform,
  isElectron,
  onClose,
  onSkipVersion,
  onDownloadStart,
}) => {
  if (!isOpen || !release) return null;

  const safeDownloadUrl = isTrustedGitHubUrl(release.downloadUrl)
    ? release.downloadUrl
    : isTrustedGitHubUrl(release.releaseUrl)
    ? release.releaseUrl
    : '';

  const safeReleaseUrl = isTrustedGitHubUrl(release.releaseUrl) ? release.releaseUrl : '';

  const handleElectronDownload = () => {
    if (!safeDownloadUrl) return;
    onDownloadStart(release);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in select-none"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[260px] bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl p-3.5 text-neutral-100 space-y-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Minimalist Title */}
        <div className="flex items-center justify-center gap-1.5">
          <ArrowDownToLine className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-xs font-semibold text-neutral-100 tracking-tight">
            Update Available
          </span>
        </div>

        {/* Version Comparison */}
        <div className="flex flex-col items-center gap-1 bg-white/[0.06] rounded-xl py-2 px-3">
          <div className="font-mono text-[11px] flex items-center gap-1.5">
            <span className="text-neutral-400">v{release.currentVersion}</span>
            <span className="text-neutral-500">→</span>
            <span className="text-emerald-300 font-semibold">v{release.latestVersion}</span>
          </div>
          <span className="text-[10px] text-neutral-400">
            {platform === 'windows' ? 'Windows Setup (.exe)' : 'Android Package (.apk)'}
          </span>
          {release.isSkipped && (
            <span className="text-[9px] text-amber-300/90">Previously skipped</span>
          )}
        </div>

        {/* Concise Release Highlights */}
        {release.highlights.length > 0 && (
          <ul className="bg-white/[0.04] rounded-xl p-2.5 space-y-1 max-h-24 overflow-y-auto text-[10px] text-neutral-300 leading-snug list-disc pl-5">
            {release.highlights.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        )}

        {/* Primary Download Action */}
        {safeDownloadUrl &&
          (isElectron ? (
            <button
              type="button"
              onClick={handleElectronDownload}
              className="w-full py-1.5 rounded-xl bg-emerald-500/25 hover:bg-emerald-500/35 active:scale-[0.98] text-xs font-semibold text-emerald-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              <span>Update Now</span>
            </button>
          ) : (
            <a
              href={safeDownloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                onDownloadStart(release);
                onClose();
              }}
              className="w-full py-1.5 rounded-xl bg-emerald-500/25 hover:bg-emerald-500/35 active:scale-[0.98] text-xs font-semibold text-emerald-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              <span>Download Update</span>
            </a>
          ))}

        {/* Secondary SwiftUI Controls: Skip this version | Later */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => onSkipVersion(release.latestVersion)}
            className="py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-[0.98] text-[11px] font-medium text-neutral-300 transition-all cursor-pointer truncate px-2"
            title={`Stop alerts for v${release.latestVersion}`}
          >
            Skip v{release.latestVersion}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-[11px] font-medium text-neutral-200 transition-all cursor-pointer"
          >
            Later
          </button>
        </div>

        {/* Optional View Release Notes Link */}
        {safeReleaseUrl && safeReleaseUrl !== safeDownloadUrl && (
          isElectron ? (
            <button
              type="button"
              onClick={() => {
                (window as any).electronAPI?.openExternal?.(safeReleaseUrl);
              }}
              className="w-full text-center text-[10px] text-neutral-400 hover:text-neutral-200 flex items-center justify-center gap-1 transition-colors cursor-pointer"
            >
              <span>Release Notes</span>
              <ExternalLink className="w-2.5 h-2.5" />
            </button>
          ) : (
            <a
              href={safeReleaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full text-center text-[10px] text-neutral-400 hover:text-neutral-200 flex items-center justify-center gap-1 transition-colors"
            >
              <span>Release Notes</span>
              <ExternalLink className="w-2.5 h-2.5" />
            </a>
          )
        )}
      </div>
    </div>
  );
};
