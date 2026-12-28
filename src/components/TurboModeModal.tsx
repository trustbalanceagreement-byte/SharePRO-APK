import { useEffect, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  HardDrive,
  Loader2,
  SunMedium,
  Wifi,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { formatBytes } from '../lib/format';
import {
  readTurboPermissionStatus,
  requestTurboPermissions,
  type CapabilityState,
  type TurboPermissionStatus,
} from '../lib/turboPermissions';

interface TurboModeModalProps {
  open: boolean;
  onClose: () => void;
  turboEnabled: boolean;
  onSetTurboEnabled: (enabled: boolean) => void;
  detectedLargeBytes: number;
}

function stateLabel(state: CapabilityState): string {
  switch (state) {
    case 'granted':
      return 'Allowed';
    case 'prompt':
      return 'Ready';
    case 'denied':
      return 'Blocked';
    default:
      return 'Unavailable';
  }
}

function stateClass(state: CapabilityState): string {
  if (state === 'granted') return 'text-[#3F5200] font-semibold';
  if (state === 'denied') return 'text-red-700 font-medium';
  return 'text-[#4C5B6E] font-medium';
}

export function TurboModeModal({
  open,
  onClose,
  turboEnabled,
  onSetTurboEnabled,
  detectedLargeBytes,
}: TurboModeModalProps) {
  const [status, setStatus] = useState<TurboPermissionStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [doneNotice, setDoneNotice] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDoneNotice(false);
    let cancelled = false;
    void readTurboPermissionStatus().then((res) => {
      if (!cancelled) setStatus(res);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const isLargeFile = detectedLargeBytes >= 100 * 1024 * 1024;

  const handleEnableAndAllow = async () => {
    setRequesting(true);
    try {
      const updated = await requestTurboPermissions();
      setStatus(updated);
      onSetTurboEnabled(true);
      setDoneNotice(true);
    } finally {
      setRequesting(false);
    }
  };

  const rows: Array<{
    key: string;
    icon: typeof Wifi;
    title: string;
    desc: string;
    state: CapabilityState;
  }> = [
    {
      key: 'lan',
      icon: Wifi,
      title: 'Direct LAN Wi-Fi / Hotspot',
      desc: status?.networkHint
        ? `Local peer-to-peer route · ${status.networkHint}`
        : '4x parallel P2P channels over same Wi-Fi or hotspot',
      state: status?.lanReady ?? 'prompt',
    },
    {
      key: 'wakelock',
      icon: SunMedium,
      title: 'Screen Wake Lock',
      desc: 'Prevents phone sleep from cutting big transfers',
      state: status?.wakeLock ?? 'prompt',
    },
    {
      key: 'storage',
      icon: HardDrive,
      title: 'Persistent Storage',
      desc: 'Protects GB-scale downloads from browser cleanup',
      state: status?.persistentStorage ?? 'prompt',
    },
    {
      key: 'notif',
      icon: Bell,
      title: 'Completion Alerts',
      desc: 'Notifies you when a large transfer finishes',
      state: status?.notifications ?? 'prompt',
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#0F172A]/45 backdrop-blur-[2px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="turbo-modal-title"
      onClick={onClose}
    >
      <div
        className="sharepro-panel-enter w-full sm:max-w-lg max-h-[90dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-[#B9C4CF] sm:hidden" aria-hidden="true" />
        <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#D6DFE6]">
          <div className="flex items-start gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#B2D902]/30 text-[#3F5200]">
              <Zap className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="turbo-modal-title"
                className="text-base sm:text-lg font-semibold text-[#0F172A] leading-snug"
              >
                Wi-Fi / Hotspot LAN Turbo
              </h2>
              <p className="mt-0.5 text-xs sm:text-sm text-[#4C5B6E]">
                {isLargeFile
                  ? `${formatBytes(detectedLargeBytes)} queued · Allow permissions for maximum speed`
                  : '4x parallel P2P channels for faster large-file transfers'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Turbo Mode"
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[#4C5B6E] hover:bg-[#DFE6EC] hover:text-[#0F172A] transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <ul className="divide-y divide-[#E2E8EE] my-2">
          {rows.map((row) => {
            const Icon = row.icon;
            return (
              <li key={row.key} className="flex items-center justify-between gap-3 py-3">
                <div className="flex items-start gap-3 min-w-0">
                  <Icon className="h-4 w-4 text-[#3F5200] shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[#0F172A]">{row.title}</p>
                    <p className="text-xs text-[#4C5B6E]">{row.desc}</p>
                  </div>
                </div>

                <span
                  className={`inline-flex items-center gap-1 text-xs whitespace-nowrap shrink-0 ${stateClass(row.state)}`}
                >
                  {row.state === 'granted' && (
                    <CheckCircle2 className="h-3.5 w-3.5 text-[#3F5200]" aria-hidden="true" />
                  )}
                  {row.state === 'denied' && (
                    <XCircle className="h-3.5 w-3.5 text-red-700" aria-hidden="true" />
                  )}
                  {stateLabel(row.state)}
                </span>
              </li>
            );
          })}
        </ul>

        <p className="mt-2 pt-3 border-t border-[#D6DFE6] text-xs leading-relaxed text-[#4C5B6E]">
          Tip: Keep both devices on the same Wi-Fi or turn on a phone hotspot for fastest transfer
          without using mobile data.
        </p>

        {doneNotice && (
          <p className="mt-3 text-xs font-semibold text-[#3F5200]">
            Turbo Mode is active — ready for high-speed 4x parallel transfer.
          </p>
        )}

        <div className="mt-5 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2.5">
          {turboEnabled ? (
            <button
              type="button"
              onClick={() => {
                onSetTurboEnabled(false);
                setDoneNotice(false);
              }}
              className="min-h-[44px] px-4 py-2 text-sm font-medium text-[#334155] hover:bg-[#DFE6EC] rounded-xl transition-colors cursor-pointer"
            >
              Turn Off Turbo
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 text-sm font-medium text-[#4C5B6E] hover:bg-[#DFE6EC] rounded-xl transition-colors cursor-pointer"
            >
              Not now
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleEnableAndAllow()}
            disabled={requesting}
            className="inline-flex min-h-[48px] flex-1 sm:flex-none items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-60 active:scale-[0.98] rounded-xl transition-all whitespace-nowrap shrink-0 cursor-pointer"
          >
            {requesting ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Zap className="h-4 w-4" aria-hidden="true" />
            )}
            {turboEnabled ? 'Re-check & Allow Permissions' : 'Enable Turbo & Allow Permissions'}
          </button>
        </div>
      </div>
    </div>
  );
}
