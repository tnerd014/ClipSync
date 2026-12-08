import React from 'react';
import { ShieldCheck } from 'lucide-react';

interface PrivacyPolicyModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const PrivacyPolicyModal: React.FC<PrivacyPolicyModalProps> = ({
  isOpen,
  onClose,
}) => {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in select-none"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[270px] max-h-[85vh] flex flex-col bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl p-3.5 text-neutral-100 space-y-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-center gap-1.5 shrink-0">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
          <span className="text-xs font-semibold text-neutral-200 tracking-tight">
            Privacy Policy
          </span>
        </div>

        <div className="overflow-y-auto space-y-2 pr-0.5 text-[11px] leading-relaxed text-neutral-300 select-text">
          <p className="text-neutral-400 text-[10px]">
            No accounts, no ads, and no third-party analytics or trackers.
          </p>

          <div className="bg-white/[0.05] rounded-xl p-2 space-y-1">
            <div className="text-[11px] font-semibold text-neutral-100">Local Storage</div>
            <p className="text-[10px] text-neutral-300">
              Notes, clip history, pairing PINs, and encryption keys stay on your device. Android
              cloud backups are disabled to keep your keys private.
            </p>
          </div>

          <div className="bg-white/[0.05] rounded-xl p-2 space-y-1">
            <div className="text-[11px] font-semibold text-neutral-100">Encrypted Sync &amp; P2P Files</div>
            <p className="text-[10px] text-neutral-300">
              When paired, notes travel over encrypted connections (HTTPS/WSS). Attached files
              stream directly device-to-device (WebRTC) with zero server storage and save locally to
              Downloads/NoteJotter on Android. With AES-256-GCM E2EE enabled, notes, filenames, and
              file chunks are encrypted with your shared key, which is never sent to servers.
            </p>
          </div>

          <div className="bg-white/[0.05] rounded-xl p-2 space-y-1">
            <div className="text-[11px] font-semibold text-neutral-100">Permissions</div>
            <p className="text-[10px] text-neutral-300">
              <strong>Camera:</strong> On-device QR scanning only; no images are saved or uploaded.
              <br />
              <strong>Clipboard:</strong> Accessed only when you tap Copy or Paste.
              <br />
              <strong>Network:</strong> Used strictly to sync with your chosen device or room.
            </p>
          </div>

          <div className="bg-white/[0.05] rounded-xl p-2 space-y-1">
            <div className="text-[11px] font-semibold text-neutral-100">Data Deletion</div>
            <p className="text-[10px] text-neutral-300">
              Delete notes or clear history anytime inside the app. Uninstalling removes all local
              notes, PINs, and encryption keys.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          className="w-full py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 transition-all cursor-pointer shrink-0"
        >
          Close
        </button>
      </div>
    </div>
  );
};
