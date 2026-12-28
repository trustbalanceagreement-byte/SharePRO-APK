import { useState } from 'react';
import { Check, Laptop, Pencil, Smartphone, Unlink, X } from 'lucide-react';
import type { PairedDevice, PairedPresence } from '../types/share';

interface PairedDeviceBarProps {
  pairedDevice: PairedDevice;
  presence: PairedPresence;
  myDeviceName: string;
  onRenameMyDevice: (name: string) => void;
  onDisconnect: () => void;
}

export function PairedDeviceBar({
  pairedDevice,
  presence,
  myDeviceName,
  onRenameMyDevice,
  onDisconnect,
}: PairedDeviceBarProps) {
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(myDeviceName);
  const [disconnecting, setDisconnecting] = useState(false);

  const isOnline = presence === 'online';
  const isConnecting = presence === 'connecting';
  const Icon = pairedDevice.remoteType === 'mobile' ? Smartphone : Laptop;

  const statusText = isOnline
    ? 'Online · Auto-send & auto-download ready'
    : isConnecting
      ? 'Reconnecting...'
      : 'Offline · Open SharePro there to auto-send';

  const handleSaveName = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftName.trim();
    if (trimmed) {
      onRenameMyDevice(trimmed);
    }
    setEditing(false);
  };

  const handleDisconnectClick = async () => {
    setDisconnecting(true);
    try {
      await Promise.resolve(onDisconnect());
    } finally {
      setDisconnecting(false);
    }
  };

  return (
    <div className="sharepro-paired-enter mx-auto w-full max-w-3xl mb-5 rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-4 sm:px-6 sm:py-5 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3.5 sm:gap-4">
        <div className="flex items-start sm:items-center gap-3.5 min-w-0">
          <div
            className={`flex h-11 w-11 sm:h-12 sm:w-12 shrink-0 items-center justify-center rounded-xl transition-colors duration-200 ${
              isOnline
                ? 'bg-[#B2D902]/25 text-[#3F5200]'
                : 'bg-[#E2E7EC] text-[#4C5B6E]'
            }`}
          >
            <Icon className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
              <p className="text-[15px] sm:text-base font-semibold leading-snug text-[#0F172A] break-words sm:truncate">
                {pairedDevice.remoteName}
              </p>
              <span
                className={`text-xs sm:text-[13px] font-semibold whitespace-nowrap shrink-0 ${
                  isOnline
                    ? 'text-[#3F5200]'
                    : isConnecting
                      ? 'text-[#4C5B6E]'
                      : 'text-[#64748B]'
                }`}
              >
                {isOnline ? 'Connected' : isConnecting ? 'Syncing' : 'Offline'}
              </span>
            </div>
            <p className="mt-0.5 text-xs sm:text-sm leading-relaxed text-[#4C5B6E]">
              {statusText}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 pt-3 sm:pt-0 border-t border-[#D6DFE6] sm:border-t-0 shrink-0">
          <button
            type="button"
            onClick={() => {
              setDraftName(myDeviceName);
              setEditing((prev) => !prev);
            }}
            aria-label="Rename this device"
            title={`This device: ${myDeviceName} (click to rename)`}
            className="inline-flex min-h-[42px] sm:h-10 sm:w-10 items-center justify-center gap-1.5 px-3.5 sm:px-0 rounded-xl border border-[#C6CFD8] sm:border-transparent text-sm sm:text-xs font-medium text-[#334155] sm:text-[#4C5B6E] hover:bg-[#DFE6EC] hover:text-[#0F172A] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Pencil className="h-4 w-4" aria-hidden="true" />
            <span className="sm:hidden">Rename</span>
          </button>

          <button
            type="button"
            onClick={() => void handleDisconnectClick()}
            disabled={disconnecting}
            className="inline-flex flex-1 sm:flex-none min-h-[42px] sm:min-h-[40px] items-center justify-center gap-2 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 active:scale-[0.98] border border-red-200/90 rounded-xl transition-all whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
          >
            <Unlink className="h-4 w-4" aria-hidden="true" />
            Disconnect
          </button>
        </div>
      </div>

      {editing && (
        <form
          onSubmit={handleSaveName}
          className="sharepro-panel-enter mt-4 pt-3.5 border-t border-[#D3DCE3] flex flex-col sm:flex-row sm:items-center gap-2.5"
        >
          <label
            htmlFor="my-device-name-input"
            className="text-xs sm:text-sm font-medium text-[#4C5B6E] shrink-0"
          >
            This device:
          </label>
          <div className="flex flex-1 items-center gap-2 min-w-0">
            <input
              id="my-device-name-input"
              type="text"
              value={draftName}
              maxLength={32}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder="e.g. My Laptop or Pixel 8"
              autoFocus
              className="min-w-0 flex-1 min-h-[42px] px-3.5 text-base sm:text-sm bg-white border border-[#AEBAC5] rounded-xl text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
            />
            <button
              type="submit"
              aria-label="Save device name"
              className="inline-flex h-[42px] w-[42px] items-center justify-center rounded-xl bg-[#B2D902] hover:bg-[#9EC200] text-[#0F172A] shrink-0 cursor-pointer"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              aria-label="Cancel rename"
              className="inline-flex h-[42px] w-[42px] items-center justify-center rounded-xl text-[#4C5B6E] hover:bg-[#DFE6EC] shrink-0 cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
