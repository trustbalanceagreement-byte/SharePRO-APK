import { useState } from 'react';
import { ClipboardCopy, Clock, Download, Plus, Share, ShieldCheck, Smartphone, Upload, Volume2, VolumeX, X } from 'lucide-react';
import type { AppTab } from '../types/share';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface HeaderProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  onOpenCopySend: () => void;
  unreadTextCount: number;
  soundEnabled: boolean;
  onToggleSound: () => void;
}

const NAV_ITEMS: Array<{ id: AppTab; label: string; icon: typeof Upload }> = [
  { id: 'send', label: 'Send', icon: Upload },
  { id: 'receive', label: 'Receive', icon: Download },
  { id: 'history', label: 'History', icon: Clock },
  { id: 'security', label: 'Security', icon: ShieldCheck },
];

export function Header({
  activeTab,
  onSelectTab,
  onOpenCopySend,
  unreadTextCount,
  soundEnabled,
  onToggleSound,
}: HeaderProps) {
  const { showInstallAction, isIOS, canInstallNative, promptInstall } = usePWAInstall();
  const [iosGuideOpen, setIosGuideOpen] = useState(false);

  const handleInstallClick = () => {
    if (canInstallNative) {
      void promptInstall();
    } else if (isIOS) {
      setIosGuideOpen(true);
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 pt-safe border-b border-[#9BA8B5] bg-[#C1CAD2]/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 md:h-16 max-w-5xl items-center justify-between gap-2.5 sm:gap-8 px-3 sm:px-6 lg:px-8">
          <button
            type="button"
            onClick={() => onSelectTab('send')}
            aria-label="SharePro Home"
            className="inline-flex items-center justify-center shrink-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#526700] focus-visible:ring-offset-2 focus-visible:ring-offset-[#C1CAD2] cursor-pointer transition-colors"
          >
            <span className="block relative h-9 w-[92px] sm:h-11 sm:w-[114px] overflow-hidden">
              <img
                src="/assets/aistudio/1797780266232_9c5efe68.png"
                alt="SharePro"
                className="h-full w-full object-cover object-center scale-[1.06] select-none pointer-events-none"
                draggable={false}
              />
            </span>
          </button>

          <nav className="hidden md:flex items-center gap-7" aria-label="Primary navigation">
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  className={`relative py-2 text-sm font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#526700] rounded-md ${
                    isActive
                      ? 'text-[#0F172A]'
                      : 'text-[#334155] hover:text-[#0F172A]'
                  }`}
                >
                  {item.label}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-[#B2D902]"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleSound}
              aria-label={soundEnabled ? 'Mute sound notifications' : 'Enable sound notifications'}
              aria-pressed={soundEnabled}
              title={soundEnabled ? 'Sound on' : 'Sound muted'}
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#334155] hover:bg-[#AEBAC5]/55 hover:text-[#0F172A] transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#526700]"
            >
              {soundEnabled ? (
                <Volume2 className="hidden h-[18px] w-[18px]" aria-hidden="true" />
              ) : (
                <VolumeX className="hidden h-[18px] w-[18px]" aria-hidden="true" />
              )}
            </button>

            {showInstallAction && (
              <button
                type="button"
                onClick={handleInstallClick}
                aria-label="Install SharePro app"
                className="inline-flex h-10 min-w-[40px] items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-[#1E293B] hover:bg-[#AEBAC5]/55 border border-[#96A5B3] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Smartphone className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Install App</span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenCopySend}
              className="relative inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] active:scale-[0.98] rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#526700] focus-visible:ring-offset-2 focus-visible:ring-offset-[#C1CAD2]"
            >
              <ClipboardCopy className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" aria-hidden="true" />
              <span>Copy Send</span>
              {unreadTextCount > 0 && (
                <span
                  aria-label={`${unreadTextCount} unread text`}
                  className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-[#0F172A] px-1.5 text-[10px] font-bold leading-none text-[#B2D902] tabular-nums"
                >
                  {unreadTextCount > 9 ? '9+' : unreadTextCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile bottom thumb-zone tab bar */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 inset-x-0 z-40 md:hidden border-t border-[#9BA8B5] bg-[#C1CAD2]/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-4 h-[60px]">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`relative flex flex-col items-center justify-center min-h-[48px] gap-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#526700] ${
                  isActive
                    ? 'text-[#3F5200]'
                    : 'text-[#334155] hover:text-[#0F172A]'
                }`}
              >
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute top-0 inset-x-4 h-[2.5px] rounded-b-full bg-[#B2D902]"
                  />
                )}
                <Icon className="h-5 w-5" strokeWidth={isActive ? 2.25 : 1.75} aria-hidden="true" />
                <span className={`text-[11px] leading-none tracking-tight whitespace-nowrap ${isActive ? 'font-semibold' : 'font-medium'}`}>
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* iOS Add to Home Screen guide */}
      {iosGuideOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#0F172A]/60 backdrop-blur-sm p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ios-install-title"
          onClick={() => setIosGuideOpen(false)}
        >
          <div
            className="sharepro-panel-enter w-full sm:max-w-sm rounded-t-3xl sm:rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-6 pb-8 sm:pb-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-[#AEBAC5]">
              <h2 id="ios-install-title" className="text-base font-semibold text-[#0F172A]">
                Add SharePro to Home Screen
              </h2>
              <button
                type="button"
                onClick={() => setIosGuideOpen(false)}
                aria-label="Close"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#4C5B6E] hover:bg-[#DFE6EC] cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <ol className="mt-4 space-y-3 text-sm text-[#334155]">
              <li className="flex items-center gap-2.5">
                <span className="font-mono text-xs font-semibold text-[#3F5200]">1.</span>
                <span>Tap <Share className="inline h-4 w-4 mx-0.5 text-[#0F172A]" aria-hidden="true" /> Share in Safari.</span>
              </li>
              <li className="flex items-center gap-2.5">
                <span className="font-mono text-xs font-semibold text-[#3F5200]">2.</span>
                <span>Select <Plus className="inline h-4 w-4 mx-0.5 text-[#0F172A]" aria-hidden="true" /> Add to Home Screen.</span>
              </li>
              <li className="flex items-center gap-2.5">
                <span className="font-mono text-xs font-semibold text-[#3F5200]">3.</span>
                <span>Tap <strong>Add</strong> to launch SharePro instantly.</span>
              </li>
            </ol>
            <button
              type="button"
              onClick={() => setIosGuideOpen(false)}
              className="mt-5 w-full min-h-[42px] px-4 py-2 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl cursor-pointer"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
}
