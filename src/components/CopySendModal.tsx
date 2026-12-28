import { useState } from 'react';
import {
  Check,
  ClipboardCopy,
  ClipboardPaste,
  Link2,
  Loader2,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type { PairedDevice, PairedPresence, SharedTextMessage } from '../types/share';
import { MAX_SHARED_TEXT_CHARS } from '../lib/pairClient';
import { formatRelativeTime } from '../lib/format';

interface CopySendModalProps {
  open: boolean;
  onClose: () => void;
  pairedDevice: PairedDevice | null;
  pairedPresence: PairedPresence;
  connectedPeerCount?: number;
  texts: SharedTextMessage[];
  onSendText: (text: string) => Promise<boolean>;
  onDeleteText: (id: string) => void;
  onClearTexts: () => void;
  onOpenPairing: () => void;
}

async function copyToClipboardSafe(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to legacy textarea fallback
  }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function CopySendModal({
  open,
  onClose,
  pairedDevice,
  pairedPresence,
  connectedPeerCount = 0,
  texts,
  onSendText,
  onDeleteText,
  onClearTexts,
  onOpenPairing,
}: CopySendModalProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (!open) return null;

  const byteCount = new TextEncoder().encode(draft).byteLength;
  const tooLarge = byteCount > 80_000;
  const canSend = Boolean(pairedDevice && draft.trim().length > 0 && !tooLarge && !sending);

  const handlePaste = async () => {
    setFeedback(null);
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        setDraft((prev) => (prev ? `${prev}\n${clip}` : clip).slice(0, MAX_SHARED_TEXT_CHARS));
      } else {
        setFeedback({ kind: 'err', text: 'Clipboard is empty.' });
      }
    } catch {
      setFeedback({ kind: 'err', text: 'Paste directly into the box below.' });
    }
  };

  const handleSubmit = async () => {
    if (!canSend || !pairedDevice) return;
    setSending(true);
    setFeedback(null);
    const ok = await onSendText(draft);
    setSending(false);
    if (ok) {
      setDraft('');
      setFeedback({
        kind: 'ok',
        text:
          connectedPeerCount > 1
            ? `Broadcasted encrypted text to ${connectedPeerCount} connected devices.`
            : `Sent encrypted text to ${pairedDevice.remoteName}.`,
      });
    } else {
      setFeedback({
        kind: 'err',
        text: 'Could not send text. Make sure your devices are paired and online.',
      });
    }
  };

  const handleCopyItem = async (item: SharedTextMessage) => {
    const ok = await copyToClipboardSafe(item.text);
    if (ok) {
      setCopiedId(item.id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === item.id ? null : prev));
      }, 1800);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#0F172A]/60 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="copy-send-title"
      onClick={onClose}
    >
      <div
        className="sharepro-panel-enter w-full sm:max-w-lg max-h-[88dvh] flex flex-col rounded-t-3xl sm:rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] shadow-xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-[#D6DFE6]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#B2D902]/30 text-[#3F5200]">
              <ClipboardCopy className="h-[18px] w-[18px]" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="copy-send-title" className="text-base font-semibold text-[#0F172A] truncate">
                Copy Send
              </h2>
              <p className="text-xs text-[#4C5B6E] truncate">
                {pairedDevice
                  ? connectedPeerCount > 1
                    ? `${connectedPeerCount} devices connected · Instant sync`
                    : `${pairedDevice.remoteName} · ${pairedPresence === 'online' ? 'Instant sync' : 'Will deliver when online'}`
                  : 'Send encrypted copied text between paired devices'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Copy Send"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#4C5B6E] hover:bg-[#DFE6EC] hover:text-[#0F172A] transition-colors shrink-0 cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {!pairedDevice ? (
            <div className="rounded-xl border border-dashed border-[#96A5B3] bg-[#E8EDF1]/70 p-4 text-center space-y-3">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-[#DFE6EC] text-[#334155]">
                <Link2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <p className="text-sm font-semibold text-[#0F172A]">Pair a device first</p>
                <p className="mt-1 text-xs text-[#4C5B6E]">
                  Scan a pairing QR code on Receive to send and copy text instantly across your phone and PC.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenPairing();
                }}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-lg transition-colors cursor-pointer"
              >
                Open Pairing
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="copy-send-input" className="text-xs font-semibold text-[#334155]">
                  Paste or type text to send
                </label>
                <button
                  type="button"
                  onClick={() => void handlePaste()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-[#334155] hover:text-[#0F172A] bg-[#E2E8EE] hover:bg-[#D5DDE5] rounded-md transition-colors cursor-pointer"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
                  Paste
                </button>
              </div>

              <textarea
                id="copy-send-input"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value.slice(0, MAX_SHARED_TEXT_CHARS));
                  if (feedback) setFeedback(null);
                }}
                placeholder="Paste copied text, links, notes, or codes here..."
                rows={4}
                className="w-full resize-none rounded-xl border border-[#AEBAC5] bg-white px-3.5 py-2.5 text-sm text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#526700] focus:border-[#526700]"
              />

              <div className="flex items-center justify-between gap-3">
                <span className={`text-xs font-mono tabular-nums ${tooLarge ? 'text-red-700 font-semibold' : 'text-[#4C5B6E]'}`}>
                  {tooLarge
                    ? 'Text is too large for one message'
                    : `${draft.length.toLocaleString()} chars · E2E encrypted`}
                </span>
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={!canSend}
                  className="inline-flex min-h-[40px] items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {sending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Send Text
                </button>
              </div>

              {feedback && (
                <p
                  className={`text-xs font-medium ${
                    feedback.kind === 'ok' ? 'text-[#3F5200]' : 'text-red-700'
                  }`}
                >
                  {feedback.text}
                </p>
              )}
            </div>
          )}

          <div className="pt-3 border-t border-[#D6DFE6] space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[#4C5B6E]">
                Copied Texts ({texts.length})
              </h3>
              {texts.length > 0 && (
                <button
                  type="button"
                  onClick={onClearTexts}
                  className="text-xs font-medium text-[#4C5B6E] hover:text-red-700 transition-colors cursor-pointer"
                >
                  Clear all
                </button>
              )}
            </div>

            {texts.length === 0 ? (
              <p className="text-xs text-[#64748B] py-4 text-center">
                No copied texts yet. Text sent from your paired device will appear here ready to copy.
              </p>
            ) : (
              <ul className="space-y-2.5">
                {texts.map((item) => {
                  const isCopied = copiedId === item.id;
                  const isReceived = item.direction === 'received';
                  return (
                    <li
                      key={item.id}
                      className={`rounded-xl border p-3 space-y-2 ${
                        isReceived
                          ? 'border-[#B2D902]/60 bg-white'
                          : 'border-[#CFD8E0] bg-[#E8EDF1]/80'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-[#334155] truncate">
                          {isReceived ? `From ${item.fromName}` : `Sent${item.toName ? ` to ${item.toName}` : ''}`}
                          {' · '}
                          <span className="font-normal text-[#64748B]">{formatRelativeTime(item.sentAt)}</span>
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleCopyItem(item)}
                            className="inline-flex h-8 items-center gap-1 px-2.5 rounded-md text-xs font-semibold text-[#0F172A] bg-[#B2D902]/30 hover:bg-[#B2D902]/55 transition-colors cursor-pointer"
                          >
                            {isCopied ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-[#3F5200]" aria-hidden="true" />
                                Copied
                              </>
                            ) : (
                              <>
                                <ClipboardCopy className="h-3.5 w-3.5" aria-hidden="true" />
                                Copy
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteText(item.id)}
                            aria-label="Delete copied text"
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[#64748B] hover:text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                      <pre className="whitespace-pre-wrap break-words font-sans text-sm text-[#0F172A] max-h-40 overflow-y-auto leading-relaxed">
                        {item.text}
                      </pre>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
