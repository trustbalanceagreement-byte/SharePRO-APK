import { Download, Inbox, Loader2, Trash2 } from 'lucide-react';
import type { OfflineInboxItem } from '../types/share';
import { formatBytes, formatRelativeTime } from '../lib/format';
import { FileTypeIcon } from './FileTypeIcon';

interface OfflineInboxCardProps {
  items: OfflineInboxItem[];
  downloadingId: string | 'all' | null;
  onDownloadOne: (item: OfflineInboxItem) => void;
  onDownloadAll: () => void;
  onDismissOne: (item: OfflineInboxItem) => void;
}

export function OfflineInboxCard({
  items,
  downloadingId,
  onDownloadOne,
  onDownloadAll,
  onDismissOne,
}: OfflineInboxCardProps) {
  if (items.length === 0) return null;

  const totalBytes = items.reduce((sum, item) => sum + item.size, 0);
  const busy = downloadingId !== null;

  return (
    <div className="sharepro-paired-enter mx-auto max-w-3xl mb-5 rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3.5 border-b border-[#D6DFE6]">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#B2D902]/25 text-[#3F5200]">
            <Inbox className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-semibold text-[#0F172A] break-words sm:truncate">
              {items.length} {items.length === 1 ? 'file' : 'files'} waiting from{' '}
              {items[0].fromName}
            </h2>
            <p className="text-xs font-mono tabular-nums text-[#4C5B6E]">
              {formatBytes(totalBytes)} · End-to-end encrypted
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onDownloadAll}
          disabled={busy}
          className="inline-flex w-full sm:w-auto min-h-[44px] sm:min-h-[40px] items-center justify-center gap-2 px-4 py-2 text-sm sm:text-xs font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-60 rounded-xl sm:rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {downloadingId === 'all' ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="h-4 w-4" aria-hidden="true" />
          )}
          Download All
        </button>
      </div>

      <ul className="max-h-60 overflow-y-auto divide-y divide-[#E2E8EE]">
        {items.map((item) => {
          const isDownloadingThis = downloadingId === item.inboxId || downloadingId === 'all';
          return (
            <li key={item.messageDocId} className="flex items-center justify-between gap-2.5 py-2.5">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#E2E8EE] text-[#334155]">
                  <FileTypeIcon mime={item.type} name={item.name} />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[#0F172A] truncate">{item.name}</p>
                  <p className="text-xs text-[#4C5B6E]">
                    <span className="font-mono tabular-nums">{formatBytes(item.size)}</span>
                    {' · '}
                    {formatRelativeTime(item.sentAt)}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => onDownloadOne(item)}
                  disabled={busy}
                  aria-label={`Download ${item.name}`}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#3F5200] hover:bg-[#B2D902]/25 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  {isDownloadingThis ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onDismissOne(item)}
                  disabled={busy}
                  aria-label={`Dismiss ${item.name}`}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#4C5B6E] hover:text-red-700 hover:bg-red-50 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
