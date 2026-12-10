import React, { useEffect, useState } from 'react';
import { ArrowDownToLine, CheckCircle2, ExternalLink, RotateCw, X } from 'lucide-react';
import { UpdateReleaseInfo, clearSkippedVersion, isTrustedGitHubUrl } from '../utils/updater';

interface UpdateProgressState {
  state: 'idle' | 'downloading' | 'downloaded' | 'error';
  version: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  error: string;
}

function formatMB(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
  const [progress, setProgress] = useState<UpdateProgressState>({
    state: 'idle',
    version: '',
    percent: 0,
    receivedBytes: 0,
    totalBytes: 0,
    error: '',
  });
  const [installing, setInstalling] = useState(false);

  const electronAPI = typeof window !== 'undefined' ? (window as any).electronAPI : null;
  const hasInAppUpdater = Boolean(
    isElectron &&
      electronAPI?.downloadAppUpdate &&
      electronAPI?.installAppUpdateAndRestart &&
      release?.assetName?.toLowerCase().endsWith('.exe')
  );

  useEffect(() => {
    if (!isOpen || !hasInAppUpdater || !release) return;
    let active = true;

    electronAPI.getAppUpdateStatus?.().then((status: UpdateProgressState) => {
      if (!active || !status) return;
      if (status.version === release.latestVersion) {
        setProgress(status);
      } else {
        setProgress({ state: 'idle', version: release.latestVersion, percent: 0, receivedBytes: 0, totalBytes: 0, error: '' });
      }
    }).catch(() => {});

    const unsub = electronAPI.onAppUpdateProgress?.((data: UpdateProgressState) => {
      if (!active || !data) return;
      if (!data.version || data.version === release.latestVersion) {
        setProgress(data);
      }
    });

    return () => {
      active = false;
      if (typeof unsub === 'function') unsub();
    };
  }, [isOpen, hasInAppUpdater, release, electronAPI]);

  if (!isOpen || !release) return null;

  const safeDownloadUrl = isTrustedGitHubUrl(release.downloadUrl)
    ? release.downloadUrl
    : isTrustedGitHubUrl(release.releaseUrl)
    ? release.releaseUrl
    : '';

  const safeReleaseUrl = isTrustedGitHubUrl(release.releaseUrl) ? release.releaseUrl : '';

  const handleStartInAppDownload = async () => {
    if (!safeDownloadUrl) return;
    if (!hasInAppUpdater) {
      onDownloadStart(release);
      onClose();
      return;
    }
    setInstalling(false);
    clearSkippedVersion();
    setProgress({
      state: 'downloading',
      version: release.latestVersion,
      percent: 0,
      receivedBytes: 0,
      totalBytes: 0,
      error: '',
    });
    const res = await electronAPI.downloadAppUpdate({
      url: safeDownloadUrl,
      version: release.latestVersion,
      assetName: release.assetName || `NoteJotter-Setup-${release.latestVersion}.exe`,
    });
    if (res && !res.ok && res.error) {
      setProgress((prev) => ({ ...prev, state: 'error', error: res.error }));
    }
  };

  const handleCancelDownload = async () => {
    await electronAPI?.cancelAppUpdate?.();
    setProgress({
      state: 'idle',
      version: release.latestVersion,
      percent: 0,
      receivedBytes: 0,
      totalBytes: 0,
      error: '',
    });
  };

  const handleRestartAndInstall = async () => {
    if (!electronAPI?.installAppUpdateAndRestart || installing) return;
    setInstalling(true);
    const res = await electronAPI.installAppUpdateAndRestart();
    if (res && !res.ok) {
      setInstalling(false);
      setProgress((prev) => ({
        ...prev,
        state: 'error',
        error: res.error || 'Could not launch installer',
      }));
    }
  };

  const isDownloading = hasInAppUpdater && progress.state === 'downloading';
  const isDownloaded = hasInAppUpdater && progress.state === 'downloaded';
  const isError = hasInAppUpdater && progress.state === 'error';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in select-none"
      onClick={() => {
        if (!isDownloading && !installing) onClose();
      }}
    >
      <div
        className="w-full max-w-[268px] bg-[#18181b]/96 backdrop-blur-2xl border border-white/[0.08] rounded-2xl shadow-2xl p-4 text-neutral-100 space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Minimalist Title */}
        <div className="flex items-center justify-center gap-1.5">
          {isDownloaded ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          ) : (
            <ArrowDownToLine className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          )}
          <span className="text-xs font-semibold text-neutral-100 tracking-tight">
            {isDownloaded ? 'Ready to Install' : isDownloading ? 'Downloading Update' : 'Update Available'}
          </span>
        </div>

        {/* Version Comparison */}
        <div className="flex flex-col items-center gap-1 bg-white/[0.05] rounded-xl py-2 px-3">
          <div className="font-mono text-[11px] flex items-center gap-1.5">
            <span className="text-neutral-400">v{release.currentVersion}</span>
            <span className="text-neutral-500">→</span>
            <span className="text-emerald-300 font-semibold">v{release.latestVersion}</span>
          </div>
          <span className="text-[10px] text-neutral-400">
            {platform === 'windows' ? 'Windows Setup (.exe)' : 'Android Package (.apk)'}
          </span>
          {release.isSkipped && !isDownloading && !isDownloaded && (
            <span className="text-[9px] text-amber-300/90">Previously skipped</span>
          )}
        </div>

        {/* Concise Release Highlights (hidden while actively downloading/downloaded to keep card compact) */}
        {!isDownloading && !isDownloaded && release.highlights.length > 0 && (
          <ul className="bg-white/[0.04] rounded-xl p-2.5 space-y-1 max-h-24 overflow-y-auto text-[10px] text-neutral-300 leading-snug list-disc pl-5">
            {release.highlights.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        )}

        {/* In-App Download Progress Bar */}
        {isDownloading && (
          <div className="space-y-1.5 py-0.5">
            <div className="w-full h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className="h-full bg-emerald-400 rounded-full transition-all duration-150"
                style={{ width: `${Math.max(4, progress.percent)}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[10px] font-mono text-neutral-400">
              <span>
                {progress.totalBytes > 0
                  ? `${formatMB(progress.receivedBytes)} / ${formatMB(progress.totalBytes)}`
                  : formatMB(progress.receivedBytes)}
              </span>
              <span className="text-emerald-300 font-semibold">{progress.percent}%</span>
            </div>
          </div>
        )}

        {/* Error Feedback */}
        {isError && progress.error && (
          <p className="text-[11px] text-amber-300/90 text-center leading-snug">
            {progress.error}
          </p>
        )}

        {/* Primary Action */}
        {safeDownloadUrl &&
          (isElectron ? (
            isDownloading ? (
              <button
                type="button"
                onClick={handleCancelDownload}
                className="w-full py-1.5 rounded-xl bg-white/[0.08] hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer outline-none"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel Download</span>
              </button>
            ) : isDownloaded ? (
              <button
                type="button"
                disabled={installing}
                onClick={handleRestartAndInstall}
                className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 active:scale-[0.98] text-xs font-semibold text-zinc-950 flex items-center justify-center gap-1.5 transition-all cursor-pointer outline-none shadow-sm"
              >
                <RotateCw className={`w-3.5 h-3.5 ${installing ? 'animate-spin' : ''}`} />
                <span>{installing ? 'Launching Setup...' : 'Restart & Install'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartInAppDownload}
                className="w-full py-2 rounded-xl bg-emerald-500/25 hover:bg-emerald-500/35 active:scale-[0.98] text-xs font-semibold text-emerald-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer outline-none"
              >
                <ArrowDownToLine className="w-3.5 h-3.5" />
                <span>{isError ? 'Retry Download' : 'Download Update'}</span>
              </button>
            )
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

        {/* Secondary Controls */}
        {!isDownloading && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onSkipVersion(release.latestVersion)}
              className="py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-[0.98] text-[11px] font-medium text-neutral-300 transition-all cursor-pointer truncate px-2 outline-none"
              title={`Stop alerts for v${release.latestVersion}`}
            >
              Skip v{release.latestVersion}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-[11px] font-medium text-neutral-200 transition-all cursor-pointer outline-none"
            >
              Later
            </button>
          </div>
        )}

        {/* Optional View Release Notes Link */}
        {!isDownloading && safeReleaseUrl && safeReleaseUrl !== safeDownloadUrl && (
          isElectron ? (
            <button
              type="button"
              onClick={() => {
                (window as any).electronAPI?.openExternal?.(safeReleaseUrl);
              }}
              className="w-full text-center text-[10px] text-neutral-400 hover:text-neutral-200 flex items-center justify-center gap-1 transition-colors cursor-pointer outline-none"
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
