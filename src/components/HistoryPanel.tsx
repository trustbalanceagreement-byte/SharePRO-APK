import { useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Search, Trash2, X } from 'lucide-react';
import type { HistoryEntry } from '../types/share';
import { formatBytes, formatRelativeTime, formatRoomCode, formatSpeed } from '../lib/format';

interface HistoryPanelProps {
  history: HistoryEntry[];
  onRemoveEntry: (id: string) => void;
  onClearAll: () => void;
  onGoToSend: () => void;
}

type DirectionFilter = 'all' | 'sent' | 'received';

export function HistoryPanel({
  history,
  onRemoveEntry,
  onClearAll,
  onGoToSend,
}: HistoryPanelProps) {
  const [filter, setFilter] = useState<DirectionFilter>('all');
  const [query, setQuery] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((item) => {
      if (filter !== 'all' && item.direction !== filter) return false;
      if (!q) return true;
      return (
        item.roomCode.toLowerCase().includes(q) ||
        item.fingerprint.toLowerCase().includes(q) ||
        item.fileNames.some((name) => name.toLowerCase().includes(q))
      );
    });
  }, [history, filter, query]);

  const totals = useMemo(() => {
    return history.reduce(
      (acc, entry) => {
        acc.bytes += entry.totalBytes;
        acc.files += entry.fileCount;
        return acc;
      },
      { bytes: 0, files: 0 }
    );
  }, [history]);

  return (
    <section className="space-y-6">
      {history.length > 0 && (
        <div className="flex items-center justify-end gap-3">
          {confirmClear ? (
            <>
              <button
                type="button"
                onClick={() => {
                  onClearAll();
                  setConfirmClear(false);
                }}
                className="min-h-[40px] px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Confirm Clear
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="min-h-[40px] px-3 py-2 text-xs font-medium text-[#334155] hover:text-[#0F172A] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="inline-flex min-h-[40px] items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#1E293B] hover:text-red-700 border border-[#96A5B3] bg-[#F1F4F6]/80 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              Clear History
            </button>
          )}
        </div>
      )}

      {/* Flat unboxed summary metrics */}
      {history.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-6 sm:gap-x-8 gap-y-2 border-y border-[#9BA8B5] py-3.5 sm:py-4 text-sm">
          <div>
            <span className="text-[#334155]">Transfers: </span>
            <span className="font-mono font-semibold tabular-nums text-[#0F172A]">
              {history.length}
            </span>
          </div>
          <div>
            <span className="text-[#334155]">Files Moved: </span>
            <span className="font-mono font-semibold tabular-nums text-[#0F172A]">
              {totals.files}
            </span>
          </div>
          <div>
            <span className="text-[#334155]">Total Volume: </span>
            <span className="font-mono font-semibold tabular-nums text-[#0F172A]">
              {formatBytes(totals.bytes)}
            </span>
          </div>
        </div>
      )}

      {/* Search & segmented filter */}
      {history.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="grid grid-cols-3 w-full sm:w-auto sm:inline-flex items-center gap-1 p-1 bg-[#AEB8C2] rounded-xl">
            {(['all', 'sent', 'received'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`min-h-[40px] px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  filter === tab
                    ? 'bg-[#F1F4F6] text-[#0F172A] shadow-sm'
                    : 'text-[#334155] hover:text-[#0F172A]'
                }`}
              >
                {tab === 'all' ? 'All' : tab === 'sent' ? 'Sent' : 'Received'}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search filename or code..."
              aria-label="Search transfer history"
              className="w-full min-h-[44px] pl-9 pr-3 py-2 text-base sm:text-sm bg-[#F1F4F6] border border-[#96A5B3] rounded-xl text-slate-900 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
            />
          </div>
        </div>
      )}

      {/* Content table / empty state */}
      {history.length === 0 ? (
        <div className="rounded-xl border border-[#AEBAC5] bg-[#F1F4F6] px-6 py-16 text-center">
          <h2 className="text-base font-semibold text-slate-900">
            No transfers recorded yet
          </h2>
          <p className="mt-1.5 text-sm text-slate-600 max-w-sm mx-auto">
            Completed encrypted sends and downloads will appear here automatically so you can review sizes and speeds.
          </p>
          <button
            type="button"
            onClick={onGoToSend}
            className="mt-6 min-h-[44px] px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-lg transition-colors cursor-pointer"
          >
            Send Your First File
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-[#AEBAC5] bg-[#F1F4F6] px-6 py-12 text-center">
          <p className="text-sm text-slate-600">
            No transfers match your current filter.
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-[#AEBAC5] bg-[#F1F4F6] overflow-hidden">
          <div className="divide-y divide-[#D6DFE6]">
            {filtered.map((entry) => {
              const title =
                entry.fileNames.length === 1
                  ? entry.fileNames[0]
                  : `${entry.fileNames[0]} + ${entry.fileCount - 1} more`;
              const isSent = entry.direction === 'sent';
              return (
                <div
                  key={entry.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 sm:px-5 py-4 hover:bg-[#E7ECF0]/70 transition-colors"
                >
                  <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                    <div
                      className={`mt-0.5 sm:mt-0 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                        isSent
                          ? 'bg-[#B2D902]/25 text-[#3F5200]'
                          : 'bg-emerald-50 text-emerald-700'
                      }`}
                    >
                      {isSent ? (
                        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ArrowDownLeft className="h-4 w-4" aria-hidden="true" />
                      )}
                    </div>

                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#0F172A] truncate">
                        {title}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#4C5B6E]">
                        <span>{isSent ? 'Sent' : 'Received'}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatRoomCode(entry.roomCode)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{entry.transport === 'p2p' ? 'Direct P2P' : 'Encrypted Relay'}</span>
                        {entry.passphraseProtected && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Passphrase Locked</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>{formatRelativeTime(entry.timestamp)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between sm:justify-end gap-4 pl-[54px] sm:pl-0 shrink-0">
                    <div className="text-left sm:text-right">
                      <p className="font-mono text-sm font-semibold tabular-nums text-[#0F172A]">
                        {formatBytes(entry.totalBytes)}
                      </p>
                      <p className="font-mono text-xs tabular-nums text-[#4C5B6E]">
                        {entry.avgSpeedBytesPerSec > 0
                          ? `avg ${formatSpeed(entry.avgSpeedBytesPerSec)}`
                          : `${entry.fileCount} ${entry.fileCount === 1 ? 'file' : 'files'}`}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => onRemoveEntry(entry.id)}
                      aria-label={`Remove ${title} from history`}
                      className="flex h-11 w-11 items-center justify-center rounded-xl text-[#4C5B6E] hover:text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
