import React, { useState, useEffect } from 'react';
import {
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Lock,
  Eye,
  EyeOff,
  ArrowDownToLine,
} from 'lucide-react';
import {
  IS_PLAY_STORE_BUILD,
  UpdateCheckResult,
  getConfiguredGitHubRepo,
  setConfiguredGitHubRepo,
  parseGitHubRepo,
} from '../utils/updater';

interface TroubleshootModalProps {
  isOpen: boolean;
  onClose: () => void;
  lanIp: string;
  lanPort: number;
  pin: string;
  e2eeKey?: string;
  e2eeEnabled?: boolean;
  onUpdateTarget?: (ip: string, port: number, pin: string, e2eeKey?: string) => void;
  onOpenPrivacy?: () => void;
  appVersion?: string;
  skippedVersion?: string;
  onCheckForUpdates?: (repoOverride?: string) => Promise<UpdateCheckResult>;
}

function buildHealthCheckUrl(rawHost: string, rawPort: string): string | null {
  const trimmed = rawHost.trim();
  if (!trimmed) return null;

  try {
    if (/^(https?|wss?):\/\//i.test(trimmed)) {
      const httpLike = trimmed.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
      const parsed = new URL(httpLike);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return `${parsed.origin}/api/health`;
    }

    const parsedPort = parseInt(rawPort.trim(), 10) || 8432;
    const protocol = parsedPort === 443 ? 'https' : 'http';
    const parsed = new URL(`${protocol}://${trimmed}:${parsedPort}/api/health`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const TroubleshootModal: React.FC<TroubleshootModalProps> = ({
  isOpen,
  onClose,
  lanIp,
  lanPort,
  pin,
  e2eeKey = '',
  e2eeEnabled = false,
  onUpdateTarget,
  onOpenPrivacy,
  appVersion = '1.0.0',
  skippedVersion = '',
  onCheckForUpdates,
}) => {
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  const [editIp, setEditIp] = useState(lanIp);
  const [editPort, setEditPort] = useState(String(lanPort));
  const [editPin, setEditPin] = useState(pin);
  const [editKey, setEditKey] = useState(e2eeKey);
  const [showKey, setShowKey] = useState(false);

  // Manual GitHub update checker state (disabled on Play Store builds)
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<{ text: string; tone: 'muted' | 'ok' | 'warn' } | null>(
    null
  );
  const [showRepoInput, setShowRepoInput] = useState(false);
  const [repoInput, setRepoInput] = useState('');

  useEffect(() => {
    if (isOpen) {
      setEditIp(lanIp);
      setEditPort(String(lanPort));
      setEditPin(pin);
      setEditKey(e2eeKey);
      setShowKey(false);
      setTestStatus('idle');
      setUpdateMsg(null);
      setCheckingUpdate(false);
      if (!IS_PLAY_STORE_BUILD) {
        const existingRepo = getConfiguredGitHubRepo();
        setRepoInput(existingRepo);
        setShowRepoInput(false);
      }
    }
  }, [isOpen, lanIp, lanPort, pin, e2eeKey]);

  if (!isOpen) return null;

  const isUrlMode = /^(https?|wss?):\/\//i.test(editIp.trim());

  const runNetworkDiagnostic = async () => {
    const healthUrl = buildHealthCheckUrl(editIp, editPort);
    if (!healthUrl) {
      setTestStatus('failed');
      return;
    }

    setTestStatus('testing');
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(healthUrl, {
        mode: 'cors',
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      setTestStatus(res.ok ? 'success' : 'failed');
    } catch {
      setTestStatus('failed');
    }
  };

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    if (onUpdateTarget) {
      const cleanIp = editIp.trim();
      const defaultPort = /^(https|wss):\/\//i.test(cleanIp) ? 443 : 8432;
      const cleanPort = parseInt(editPort.trim(), 10) || defaultPort;
      onUpdateTarget(cleanIp, cleanPort, editPin.trim(), editKey.trim());
      onClose();
    }
  };

  const handleManualUpdateCheck = async () => {
    if (IS_PLAY_STORE_BUILD || !onCheckForUpdates) return;

    let repoToCheck = getConfiguredGitHubRepo();
    if (showRepoInput && repoInput.trim()) {
      const parsed = parseGitHubRepo(repoInput.trim());
      if (!parsed) {
        setUpdateMsg({ text: 'Enter owner/repo or GitHub URL', tone: 'warn' });
        return;
      }
      setConfiguredGitHubRepo(parsed);
      setRepoInput(parsed);
      repoToCheck = parsed;
      setShowRepoInput(false);
    }

    if (!repoToCheck) {
      setShowRepoInput(true);
      setUpdateMsg({ text: 'Paste your GitHub repo link', tone: 'muted' });
      return;
    }

    setCheckingUpdate(true);
    setUpdateMsg(null);
    const result = await onCheckForUpdates(repoToCheck);
    setCheckingUpdate(false);

    if (result.status === 'update-available') {
      onClose();
    } else if (result.status === 'up-to-date') {
      setUpdateMsg({ text: `Up to date (v${result.currentVersion})`, tone: 'ok' });
    } else if (result.status === 'offline') {
      setUpdateMsg({ text: 'Offline — check when connected', tone: 'muted' });
    } else if (result.status === 'unconfigured') {
      setShowRepoInput(true);
      setUpdateMsg({ text: 'Paste your GitHub repo link', tone: 'muted' });
    } else if (result.status === 'error') {
      setUpdateMsg({ text: result.message, tone: 'warn' });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[260px] max-h-[90vh] overflow-y-auto bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl p-3.5 text-neutral-100 space-y-2.5 select-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-center gap-1.5">
          <span className="text-xs font-semibold text-neutral-200 tracking-tight">
            Connection
          </span>
          {e2eeEnabled && <Lock className="w-3 h-3 text-emerald-400" />}
        </div>

        <form onSubmit={handleSaveSettings} className="space-y-2">
          <div className="grid grid-cols-3 gap-1.5">
            <input
              type="text"
              value={editIp}
              onChange={(e) => setEditIp(e.target.value)}
              placeholder="IP or https://"
              autoComplete="off"
              spellCheck={false}
              className="col-span-2 px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[11px] text-white outline-none placeholder:text-neutral-500"
            />
            <input
              type="text"
              value={editPort}
              onChange={(e) => setEditPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
              placeholder={isUrlMode ? '443' : '8432'}
              disabled={isUrlMode}
              className="col-span-1 px-2 py-1.5 bg-white/[0.07] disabled:opacity-40 rounded-xl font-mono text-[11px] text-white text-center outline-none placeholder:text-neutral-500"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={editPin}
              onChange={(e) => setEditPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="PIN"
              autoComplete="off"
              className="w-20 px-2 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[11px] text-amber-300 font-bold tracking-widest text-center outline-none placeholder:text-neutral-500"
            />
            <button
              type="button"
              onClick={runNetworkDiagnostic}
              disabled={testStatus === 'testing' || !editIp.trim()}
              className="flex-1 py-1.5 bg-white/[0.07] hover:bg-white/15 disabled:opacity-40 active:scale-[0.98] text-neutral-200 rounded-xl text-xs font-medium flex items-center justify-center gap-1 cursor-pointer transition-all"
            >
              <RefreshCw className={`w-3 h-3 ${testStatus === 'testing' ? 'animate-spin' : ''}`} />
              <span>Ping</span>
            </button>
          </div>

          {/* Optional E2EE Key Row */}
          <div className="space-y-1">
            <div className="flex items-center justify-between px-0.5">
              <span className="flex items-center gap-1 text-[10px] text-neutral-400">
                <Lock className="w-2.5 h-2.5 text-emerald-400" />
                <span>E2EE Key</span>
              </span>
              {editKey && (
                <button
                  type="button"
                  onClick={() => setEditKey('')}
                  className="text-[10px] text-neutral-400 hover:text-neutral-200 transition-colors cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
            <div className="flex items-center bg-white/[0.07] rounded-xl px-2.5 py-1.5 gap-1.5">
              <input
                type={showKey ? 'text' : 'password'}
                value={editKey}
                onChange={(e) => setEditKey(e.target.value)}
                placeholder="Optional key or passphrase"
                autoComplete="off"
                spellCheck={false}
                className="flex-1 min-w-0 bg-transparent font-mono text-[11px] text-white outline-none placeholder:text-neutral-500"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                title={showKey ? 'Hide key' : 'Show key'}
                className="text-neutral-400 hover:text-white transition-colors cursor-pointer shrink-0"
              >
                {showKey ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {testStatus === 'success' && (
            <div className="flex items-center justify-center gap-1 text-[11px] text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>Reachable</span>
            </div>
          )}
          {testStatus === 'failed' && (
            <div className="flex items-center justify-center gap-1 text-[10px] text-red-400">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Blocked by Firewall or Wi-Fi</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2 pt-0.5">
            <button
              type="button"
              onClick={onClose}
              className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 transition-all cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              className="py-1.5 rounded-xl bg-white/15 hover:bg-white/25 active:scale-[0.98] text-xs font-medium text-white transition-all cursor-pointer"
            >
              Save
            </button>
          </div>
        </form>

        {/* Manual Update Checker (Windows PC & direct GitHub APK only — stripped on Play Store AAB) */}
        {!IS_PLAY_STORE_BUILD && onCheckForUpdates && (
          <div className="pt-2 border-t border-white/[0.08] space-y-1.5">
            <div className="flex items-center justify-between px-0.5 text-[10px] text-neutral-400">
              <span>Version v{appVersion}</span>
              {skippedVersion ? (
                <span className="text-amber-300/80">Skipped v{skippedVersion}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowRepoInput((v) => !v)}
                  className="hover:text-neutral-200 transition-colors cursor-pointer"
                >
                  {showRepoInput ? 'Hide repo' : 'Source'}
                </button>
              )}
            </div>

            {showRepoInput && (
              <input
                type="text"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                placeholder="owner/repo or GitHub URL"
                autoComplete="off"
                spellCheck={false}
                className="w-full px-2.5 py-1.5 bg-white/[0.07] rounded-xl font-mono text-[10px] text-white outline-none placeholder:text-neutral-500"
              />
            )}

            <button
              type="button"
              onClick={handleManualUpdateCheck}
              disabled={checkingUpdate}
              className="w-full py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 disabled:opacity-40 active:scale-[0.98] text-[11px] font-medium text-neutral-200 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
            >
              {checkingUpdate ? (
                <RefreshCw className="w-3 h-3 animate-spin" />
              ) : (
                <ArrowDownToLine className="w-3 h-3 text-emerald-400" />
              )}
              <span>{checkingUpdate ? 'Checking...' : 'Check for Updates'}</span>
            </button>

            {updateMsg && (
              <p
                className={`text-[10px] text-center leading-snug ${
                  updateMsg.tone === 'ok'
                    ? 'text-emerald-400'
                    : updateMsg.tone === 'warn'
                    ? 'text-amber-300/90'
                    : 'text-neutral-400'
                }`}
              >
                {updateMsg.text}
              </p>
            )}
          </div>
        )}

        {/* Footer Version (Play Store) & Privacy Policy Link */}
        <div className="flex items-center justify-center gap-2 pt-0.5 text-[10px] text-neutral-400">
          {IS_PLAY_STORE_BUILD && <span>v{appVersion}</span>}
          {IS_PLAY_STORE_BUILD && onOpenPrivacy && <span>·</span>}
          {onOpenPrivacy && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenPrivacy();
              }}
              className="hover:text-neutral-200 transition-colors cursor-pointer"
            >
              Privacy Policy
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
