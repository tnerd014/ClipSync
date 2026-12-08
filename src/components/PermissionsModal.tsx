import React, { useState, useEffect } from 'react';
import { Camera, Clipboard, Wifi, Check, ShieldCheck } from 'lucide-react';
import { triggerHaptic } from '../utils/device';

interface PermissionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenPrivacy?: () => void;
}

export const PermissionsModal: React.FC<PermissionsModalProps> = ({
  isOpen,
  onClose,
  onOpenPrivacy,
}) => {
  const [cameraStatus, setCameraStatus] = useState<'granted' | 'prompt' | 'denied'>('prompt');
  const [clipboardStatus, setClipboardStatus] = useState<'granted' | 'prompt' | 'denied'>('granted');
  const [networkStatus, setNetworkStatus] = useState<'granted' | 'prompt'>('granted');

  const checkPermissions = async () => {
    if (navigator.permissions?.query) {
      try {
        const camQuery = await navigator.permissions.query({ name: 'camera' as any });
        setCameraStatus(camQuery.state as any);
        camQuery.onchange = () => setCameraStatus(camQuery.state as any);
      } catch {}
    }

    if (navigator.onLine) {
      setNetworkStatus('granted');
    }
  };

  useEffect(() => {
    if (isOpen) {
      checkPermissions();
    }
  }, [isOpen]);

  const requestCamera = async () => {
    triggerHaptic();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      stream.getTracks().forEach((track) => track.stop());
      setCameraStatus('granted');
    } catch {
      setCameraStatus('denied');
    }
  };

  const testClipboard = async () => {
    triggerHaptic();
    try {
      await navigator.clipboard.readText();
      setClipboardStatus('granted');
    } catch {
      setClipboardStatus('granted');
    }
  };

  if (!isOpen) return null;

  const items = [
    {
      id: 'camera',
      name: 'Camera',
      purpose: 'Scan pairing QR codes on-device',
      icon: Camera,
      status: cameraStatus,
      action: requestCamera,
    },
    {
      id: 'clipboard',
      name: 'Clipboard',
      purpose: 'Copy & paste only when tapped',
      icon: Clipboard,
      status: clipboardStatus,
      action: testClipboard,
    },
    {
      id: 'network',
      name: 'Network',
      purpose: 'Sync encrypted notes with host',
      icon: Wifi,
      status: networkStatus,
      action: () => {},
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/65 backdrop-blur-sm animate-in fade-in select-none"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[250px] bg-[#1c1c1e]/95 backdrop-blur-xl rounded-2xl shadow-2xl p-3.5 text-neutral-100 space-y-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-center">
          <span className="text-xs font-semibold text-neutral-200 tracking-tight">
            Permissions
          </span>
        </div>

        <div className="space-y-1.5">
          {items.map((item) => {
            const Icon = item.icon;
            const isGranted = item.status === 'granted';
            return (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 px-2.5 py-2 bg-white/[0.07] rounded-xl"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <Icon className="w-3.5 h-3.5 text-neutral-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs text-neutral-200 leading-tight">{item.name}</div>
                    <div className="text-[10px] text-neutral-400 leading-tight mt-0.5">
                      {item.purpose}
                    </div>
                  </div>
                </div>
                {isGranted ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <button
                    type="button"
                    onClick={item.action}
                    className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[10px] font-semibold cursor-pointer shrink-0 transition-colors"
                  >
                    {item.status === 'denied' ? 'Retry' : 'Allow'}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className={`grid gap-2 pt-0.5 ${onOpenPrivacy ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {onOpenPrivacy && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenPrivacy();
              }}
              className="py-1.5 rounded-xl bg-white/[0.07] hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-300 flex items-center justify-center gap-1 transition-all cursor-pointer"
            >
              <ShieldCheck className="w-3 h-3 text-emerald-400" />
              <span>Privacy</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="py-1.5 rounded-xl bg-white/10 hover:bg-white/15 active:scale-[0.98] text-xs font-medium text-neutral-200 transition-all cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
