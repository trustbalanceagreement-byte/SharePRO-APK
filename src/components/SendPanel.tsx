import { useEffect, useMemo, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Archive,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Film,
  FolderUp,
  Globe,
  Image as ImageIcon,
  Link2,
  Lock,
  Music,
  Pause,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck,
  UploadCloud,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import type {
  FilePresetCategory,
  NetworkRouteKind,
  PairedDevice,
  PairedPresence,
  PeerInfo,
  QueuedFile,
  SenderStatus,
  TransferMetrics,
  TransportMode,
} from '../types/share';
import {
  PRESET_CATEGORIES,
  formatBytes,
  formatEta,
  formatRoomCode,
  formatSpeed,
  getPresetCategory,
  readDroppedFiles,
} from '../lib/format';
import { MAX_OFFLINE_INBOX_BYTES } from '../lib/pairClient';
import { FileTypeIcon } from './FileTypeIcon';
import { TurboModeModal } from './TurboModeModal';

const CATEGORY_ICONS: Record<FilePresetCategory, typeof ImageIcon> = {
  photos: ImageIcon,
  videos: Film,
  documents: FileText,
  archives: Archive,
  audio: Music,
  other: FolderUp,
};

interface SendPanelProps {
  queuedFiles: QueuedFile[];
  onAddFiles: (files: QueuedFile[]) => void;
  onRemoveFile: (id: string) => void;
  onRemoveCategory: (category: FilePresetCategory) => void;
  onClearFiles: () => void;
  passphrase: string;
  usePassphrase: boolean;
  onTogglePassphrase: (enabled: boolean) => void;
  onChangePassphrase: (value: string) => void;
  status: SenderStatus;
  errorMessage: string | null;
  roomCode: string | null;
  shareUrl: string | null;
  fingerprint: string | null;
  transportMode: TransportMode;
  routeKind?: NetworkRouteKind;
  activeChannels?: number;
  wakeLockActive?: boolean;
  connectedPeers: PeerInfo[];
  metrics: TransferMetrics;
  onStartShare: () => void;
  onPauseToggle: () => void;
  onCancelShare: () => void;
  onResetSession: () => void;
  onOpenPairing: () => void;
  pairedDevice: PairedDevice | null;
  pairedPresence: PairedPresence;
  sentViaPairedAuto: boolean;
  sentViaOfflineInbox: boolean;
  turboModeEnabled: boolean;
  onSetTurboMode: (enabled: boolean) => void;
}

export function SendPanel({
  queuedFiles,
  onAddFiles,
  onRemoveFile,
  onRemoveCategory,
  onClearFiles,
  passphrase,
  usePassphrase,
  onTogglePassphrase,
  onChangePassphrase,
  status,
  errorMessage,
  roomCode,
  shareUrl,
  fingerprint,
  transportMode,
  routeKind = 'unknown',
  activeChannels = 0,
  wakeLockActive = false,
  connectedPeers,
  metrics,
  onStartShare,
  onPauseToggle,
  onCancelShare,
  onResetSession,
  onOpenPairing,
  pairedDevice,
  pairedPresence,
  sentViaPairedAuto,
  sentViaOfflineInbox,
  turboModeEnabled,
  onSetTurboMode,
}: SendPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const presetInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);

  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [presetAccept, setPresetAccept] = useState('*/*');
  const [activeCategory, setActiveCategory] = useState<'all' | FilePresetCategory>('all');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [copiedField, setCopiedField] = useState<'link' | 'code' | null>(null);
  const [autoResetSeconds, setAutoResetSeconds] = useState<number | null>(null);
  const [turboModalOpen, setTurboModalOpen] = useState(false);
  const onResetSessionRef = useRef(onResetSession);
  onResetSessionRef.current = onResetSession;

  // Automatically reset to clean Send view 3s after sending completes
  useEffect(() => {
    if (status !== 'completed') {
      setAutoResetSeconds(null);
      return;
    }
    setAutoResetSeconds(3);
    const interval = window.setInterval(() => {
      setAutoResetSeconds((prev) => {
        if (prev === null) return null;
        return prev <= 1 ? 0 : prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [status]);

  useEffect(() => {
    if (autoResetSeconds === 0) {
      setAutoResetSeconds(null);
      onResetSessionRef.current();
    }
  }, [autoResetSeconds]);

  // Group queued files by preset category
  const categoryStats = useMemo(() => {
    const map = new Map<FilePresetCategory, { count: number; bytes: number; items: QueuedFile[] }>();
    for (const file of queuedFiles) {
      const cat = getPresetCategory(file.type, file.name);
      const entry = map.get(cat) ?? { count: 0, bytes: 0, items: [] };
      entry.count += 1;
      entry.bytes += file.size;
      entry.items.push(file);
      map.set(cat, entry);
    }
    return map;
  }, [queuedFiles]);

  // Reset active filter if that category becomes empty
  useEffect(() => {
    if (activeCategory !== 'all' && !categoryStats.has(activeCategory)) {
      setActiveCategory('all');
    }
  }, [activeCategory, categoryStats]);

  const visibleFiles = useMemo(() => {
    if (activeCategory === 'all') return queuedFiles;
    return categoryStats.get(activeCategory)?.items ?? [];
  }, [activeCategory, categoryStats, queuedFiles]);

  const totalQueuedBytes = useMemo(
    () => queuedFiles.reduce((sum, f) => sum + f.size, 0),
    [queuedFiles]
  );

  const isSessionActive =
    status === 'waiting' ||
    status === 'connected' ||
    status === 'transferring' ||
    status === 'paused' ||
    status === 'completed';

  const progressRatio =
    metrics.totalBytes > 0 ? Math.min(1, metrics.bytesTransferred / metrics.totalBytes) : 0;
  const progressPercent = Math.round(progressRatio * 100);

  const isPairedOnline = Boolean(pairedDevice && pairedPresence === 'online');
  const canSendOfflineInbox = Boolean(
    pairedDevice &&
      !isPairedOnline &&
      pairedDevice.remoteDeviceId &&
      !usePassphrase &&
      totalQueuedBytes > 0 &&
      totalQueuedBytes <= MAX_OFFLINE_INBOX_BYTES
  );
  const receiverPeers = connectedPeers.filter((p) => p.role === 'receiver');
  const showQrColumn =
    isSessionActive && roomCode && shareUrl && !sentViaPairedAuto && !sentViaOfflineInbox;

  const openPresetPicker = (accept: string) => {
    setPresetAccept(accept);
    // Defer click until React flushes accept attribute on the input
    window.requestAnimationFrame(() => {
      presetInputRef.current?.click();
    });
  };

  const handleCopy = async (value: string, field: 'link' | 'code') => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const input = document.createElement('textarea');
      input.value = value;
      input.setAttribute('readonly', '');
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
    }
    setCopiedField(field);
    window.setTimeout(() => {
      setCopiedField((prev) => (prev === field ? null : prev));
    }, 2000);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingOver(false);
    if (status === 'transferring' || status === 'paused') return;
    const dropped = await readDroppedFiles(e.dataTransfer);
    if (dropped.length > 0) {
      onAddFiles(dropped);
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    if (selected.length > 0) {
      const items: QueuedFile[] = selected.map((file) => ({
        id: `${file.name}-${file.size}-${file.lastModified}-${crypto.randomUUID().slice(0, 8)}`,
        file,
        name: file.name,
        relativePath:
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
      }));
      onAddFiles(items);
    }
    e.target.value = '';
  };

  const showLargeFileLanTip = totalQueuedBytes >= 100 * 1024 * 1024;

  const isLanRoute = !sentViaOfflineInbox && transportMode === 'p2p' && routeKind === 'lan';
  const isWanRoute = !sentViaOfflineInbox && transportMode === 'p2p' && routeKind !== 'lan';
  const turboSuffix =
    !sentViaOfflineInbox && transportMode === 'p2p' && activeChannels > 1
      ? ` · ${activeChannels}x Turbo`
      : '';

  const transportLabel = sentViaOfflineInbox
    ? `Encrypted Inbox · ${pairedDevice?.remoteName ?? 'Paired device'}`
    : isLanRoute
      ? `LAN Wi-Fi · Direct${turboSuffix}`
      : isWanRoute
        ? `Internet P2P · Direct${turboSuffix}`
        : transportMode === 'relay'
          ? 'Encrypted Relay'
          : transportMode === 'negotiating'
            ? 'Connecting...'
            : sentViaPairedAuto
              ? `Sending to ${pairedDevice?.remoteName ?? 'paired device'}`
              : 'Waiting for scan';

  const primaryCtaLabel = isPairedOnline
    ? `Send to ${pairedDevice?.remoteName}`
    : canSendOfflineInbox
      ? `Send to ${pairedDevice?.remoteName}'s Inbox`
      : 'Generate Share QR';

  return (
    <section className="sharepro-panel-enter">
      {/* Hidden native inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInput}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        className="hidden"
        onChange={handleFileInput}
      />
      <input
        ref={presetInputRef}
        type="file"
        multiple
        accept={presetAccept}
        className="hidden"
        onChange={handleFileInput}
      />

      {!isSessionActive ? (
        <div className="mx-auto mt-[41px] max-w-3xl">
          <div className="mt-[41px] rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-4 sm:p-6 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
            {/* Always-visible Wi-Fi / Hotspot Direct LAN Turbo button */}
            <div className="mb-3.5 flex items-center justify-between gap-2.5">
              <span className="text-xs font-medium text-[#4C5B6E] truncate">
                {showLargeFileLanTip
                  ? `${formatBytes(totalQueuedBytes)} large transfer ready`
                  : turboModeEnabled
                    ? '4x parallel LAN Turbo active'
                    : 'Direct encrypted transfer'}
              </span>

              <button
                type="button"
                onClick={() => setTurboModalOpen(true)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-xl border transition-all whitespace-nowrap shrink-0 cursor-pointer active:scale-[0.98] ${
                  turboModeEnabled
                    ? 'bg-[#B2D902]/25 border-[#8CAE00]/70 text-[#3F5200] hover:bg-[#B2D902]/35'
                    : showLargeFileLanTip
                      ? 'bg-[#B2D902] border-[#8CAE00] text-[#0F172A] hover:bg-[#9EC200]'
                      : 'bg-[#E8EDF1] border-[#AEBAC5] text-[#1E293B] hover:bg-[#DCE3E9]'
                }`}
              >
                {turboModeEnabled ? (
                  <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                {turboModeEnabled ? 'LAN Turbo On' : 'Wi-Fi LAN Turbo'}
              </button>
            </div>

            {/* Auto-appearing prominent button when 100 MB+ / GB file is detected */}
            {showLargeFileLanTip && !turboModeEnabled && (
              <button
                type="button"
                onClick={() => setTurboModalOpen(true)}
                className="sharepro-paired-enter mb-4 w-full flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3 rounded-xl border border-[#8CAE00]/80 bg-[#B2D902]/20 hover:bg-[#B2D902]/30 px-4 py-3 text-left transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#B2D902] text-[#0F172A]">
                    <Zap className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#0F172A]">
                      Enable Wi-Fi / Hotspot LAN Turbo Mode
                    </p>
                    <p className="text-xs text-[#3F5200]">
                      Large file ({formatBytes(totalQueuedBytes)}) detected — tap to allow speed permissions
                    </p>
                  </div>
                </div>
                <span className="text-xs font-semibold text-[#3F5200] self-end sm:self-auto whitespace-nowrap shrink-0">
                  Enable →
                </span>
              </button>
            )}

            {/* Compact tactile dropzone */}
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                e.stopPropagation();
                dragCounterRef.current += 1;
                setIsDraggingOver(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'copy';
                if (!isDraggingOver) setIsDraggingOver(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
                if (dragCounterRef.current === 0) setIsDraggingOver(false);
              }}
              onDrop={handleDrop}
              className={`group relative overflow-hidden flex flex-col items-center justify-center rounded-xl border border-dashed px-4 sm:px-6 text-center transition-all duration-200 ease-out cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8DAD00] focus-visible:ring-offset-2 focus-visible:ring-offset-[#F1F4F6] ${
                queuedFiles.length > 0 ? 'py-6 sm:py-7' : 'min-h-[196px] sm:min-h-[250px] py-7 sm:py-10'
              } ${
                isDraggingOver
                  ? 'scale-[1.008] border-[#7D9900] bg-[#B2D902]/20 shadow-[0_0_0_5px_rgba(178,217,2,0.2)]'
                  : 'border-[#96A5B3] bg-[#E8EDF1]/65 hover:border-[#7D9900] hover:bg-[#DFE6EC]/80'
              }`}
            >
              {status === 'creating' && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 h-1 overflow-hidden bg-[#B2D902]/25"
                >
                  <div className="sharepro-shimmer h-full w-2/5 rounded-full bg-[#B2D902]" />
                </div>
              )}

              <div className="relative mb-4 flex h-12 w-12 items-center justify-center">
                {(isDraggingOver || status === 'creating') && (
                  <span
                    aria-hidden="true"
                    className="sharepro-drop-ring pointer-events-none absolute inset-0 rounded-xl border-2 border-[#B2D902]/70"
                  />
                )}
                <div
                  className={`flex h-12 w-12 items-center justify-center rounded-xl transition-all duration-200 ${
                    isDraggingOver
                      ? 'scale-110 bg-[#B2D902] text-[#0F172A] shadow-md sharepro-float-fast'
                      : status === 'creating'
                        ? 'bg-[#B2D902] text-[#0F172A]'
                        : 'bg-[#B2D902]/25 text-[#3F5200] group-hover:scale-105 group-hover:bg-[#B2D902]/40'
                  }`}
                >
                  {status === 'creating' ? (
                    <RefreshCw className="h-5 w-5 animate-spin" aria-hidden="true" />
                  ) : (
                    <UploadCloud className="h-5 w-5" aria-hidden="true" />
                  )}
                </div>
              </div>

              <h1 className="text-lg font-semibold tracking-tight text-[#0F172A]">
                {status === 'creating'
                  ? 'Sending securely...'
                  : isDraggingOver
                    ? 'Release to add files'
                    : isPairedOnline
                      ? `Send to ${pairedDevice?.remoteName}`
                      : 'Drop files or folders'}
              </h1>

              <p className="mt-1 text-xs sm:text-sm text-[#4C5B6E]">
                {isPairedOnline
                  ? 'Transfers directly and auto-downloads on arrival'
                  : pairedDevice
                    ? `${pairedDevice.remoteName} is offline · Up to 15 MB goes to Inbox`
                    : 'Organize by category below before sending'}
              </p>

              <div
                className="mt-5 flex w-full sm:w-auto items-center justify-center gap-2.5"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-1 sm:flex-none inline-flex min-h-[44px] items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl sm:rounded-lg transition-all active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add Files
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="flex-1 sm:flex-none inline-flex min-h-[44px] items-center justify-center gap-1.5 px-3.5 py-2 text-sm font-medium text-[#1E293B] bg-[#D5DCE3] hover:bg-[#C5CFD8] rounded-xl sm:rounded-lg transition-all active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <FolderUp className="h-4 w-4" aria-hidden="true" />
                  Folder
                </button>
              </div>
            </div>

            {/* Clean preset category quick-pick bar (swipeable single row on mobile) */}
            <div className="mt-4 pt-3.5 border-t border-[#D6DFE6] flex items-center justify-between gap-2">
              <div className="flex flex-nowrap sm:flex-wrap items-center gap-1.5 overflow-x-auto no-scrollbar min-w-0">
                {PRESET_CATEGORIES.slice(0, 4).map((preset) => {
                  const Icon = CATEGORY_ICONS[preset.id];
                  const count = categoryStats.get(preset.id)?.count ?? 0;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => openPresetPicker(preset.accept)}
                      className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[#334155] hover:text-[#0F172A] hover:bg-[#E2E8EE] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Icon className="h-3.5 w-3.5 text-[#3F5200]" aria-hidden="true" />
                      {preset.label}
                      {count > 0 && (
                        <span className="font-mono text-[11px] font-semibold tabular-nums text-[#3F5200]">
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {!pairedDevice && queuedFiles.length === 0 && (
                <button
                  type="button"
                  onClick={onOpenPairing}
                  className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-[#3F5200] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Pair Device</span>
                  <span className="sm:hidden">Pair</span>
                </button>
              )}
            </div>

            {/* Organized queue grouped & filterable by preset category */}
            {queuedFiles.length > 0 && (
              <div className="sharepro-panel-enter mt-5 pt-4 sm:pt-5 border-t border-[#D6DFE6]">
                {/* Category filter tabs + Clear */}
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-3 border-b border-[#D6DFE6]">
                  <div
                    className="flex flex-nowrap sm:flex-wrap items-center gap-1 overflow-x-auto no-scrollbar min-w-0"
                    role="tablist"
                    aria-label="File categories"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeCategory === 'all'}
                      onClick={() => setActiveCategory('all')}
                      className={`min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        activeCategory === 'all'
                          ? 'bg-[#0F172A] text-[#F1F4F6]'
                          : 'text-[#4C5B6E] hover:bg-[#E2E8EE] hover:text-[#0F172A]'
                      }`}
                    >
                      All ({queuedFiles.length})
                    </button>
                    {PRESET_CATEGORIES.map((preset) => {
                      const stats = categoryStats.get(preset.id);
                      if (!stats) return null;
                      const isActive = activeCategory === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          onClick={() => setActiveCategory(preset.id)}
                          className={`min-h-[32px] px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            isActive
                              ? 'bg-[#0F172A] text-[#F1F4F6]'
                              : 'text-[#4C5B6E] hover:bg-[#E2E8EE] hover:text-[#0F172A]'
                          }`}
                        >
                          {preset.label} ({stats.count})
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-3">
                    {activeCategory !== 'all' && (
                      <button
                        type="button"
                        onClick={() => onRemoveCategory(activeCategory)}
                        className="text-xs font-medium text-[#4C5B6E] hover:text-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Remove group
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onClearFiles}
                      className="text-xs font-medium text-[#4C5B6E] hover:text-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                {/* Hairline-divided queued file rows */}
                <ul className="max-h-60 overflow-y-auto divide-y divide-[#E2E8EE]">
                  {visibleFiles.map((item) => {
                    const presetCat = getPresetCategory(item.type, item.name);
                    const catLabel =
                      PRESET_CATEGORIES.find((p) => p.id === presetCat)?.label ?? 'Other';
                    return (
                      <li key={item.id} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#E2E8EE] text-[#334155]">
                            <FileTypeIcon mime={item.type} name={item.name} />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-[#0F172A] truncate">
                              {item.relativePath !== item.name ? item.relativePath : item.name}
                            </p>
                            <p className="text-xs text-[#4C5B6E]">
                              {catLabel} ·{' '}
                              <span className="font-mono tabular-nums">{formatBytes(item.size)}</span>
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => onRemoveFile(item.id)}
                          aria-label={`Remove ${item.name}`}
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[#4C5B6E] hover:text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>

                {/* Optional passphrase row */}
                {!isPairedOnline && !canSendOfflineInbox && (
                  <div className="mt-3 pt-3 border-t border-[#D6DFE6] space-y-2.5">
                    <label className="flex items-center justify-between gap-4 cursor-pointer min-h-[40px]">
                      <span className="flex items-center gap-2 text-xs sm:text-sm font-medium text-[#334155]">
                        <Lock className="h-3.5 w-3.5 text-[#4C5B6E]" aria-hidden="true" />
                        Protect with passphrase
                      </span>
                      <input
                        type="checkbox"
                        checked={usePassphrase}
                        onChange={(e) => onTogglePassphrase(e.target.checked)}
                        className="h-5 w-5 sm:h-4 sm:w-4 accent-[#8CAE00] rounded cursor-pointer"
                      />
                    </label>

                    {usePassphrase && (
                      <div className="relative">
                        <input
                          type={showPassphrase ? 'text' : 'password'}
                          value={passphrase}
                          onChange={(e) => onChangePassphrase(e.target.value)}
                          placeholder="Min 4 characters"
                          aria-label="Encryption passphrase"
                          autoComplete="new-password"
                          className="w-full min-h-[44px] pl-3.5 pr-11 py-2 text-base sm:text-sm bg-white border border-[#AEBAC5] rounded-xl text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassphrase((v) => !v)}
                          aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                          className="absolute right-1 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-[#4C5B6E] hover:text-[#0F172A] cursor-pointer"
                        >
                          {showPassphrase ? (
                            <EyeOff className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {errorMessage && (
                  <p className="mt-3 text-xs text-red-700" role="alert">
                    {errorMessage}
                  </p>
                )}

                {/* Queue footer: total + single clear Send CTA (full-width on mobile) */}
                <div className="mt-4 pt-4 border-t border-[#D6DFE6] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div className="text-xs sm:text-sm text-[#4C5B6E]">
                    <span className="font-semibold text-[#0F172A] font-mono tabular-nums">
                      {queuedFiles.length}
                    </span>{' '}
                    {queuedFiles.length === 1 ? 'file' : 'files'} ·{' '}
                    <span className="font-semibold text-[#0F172A] font-mono tabular-nums">
                      {formatBytes(totalQueuedBytes)}
                    </span>
                    {pairedDevice && !isPairedOnline && totalQueuedBytes > MAX_OFFLINE_INBOX_BYTES && (
                      <span className="block text-[11px] text-[#526277] mt-0.5">
                        Over 15 MB while offline — share via QR code for direct P2P
                      </span>
                    )}
                    {showLargeFileLanTip && (
                      <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#3F5200]">
                        <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        Keep both devices on the same Wi-Fi or hotspot for fastest LAN speed
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={onStartShare}
                    disabled={
                      status === 'creating' || (usePassphrase && passphrase.trim().length < 4)
                    }
                    className="w-full sm:w-auto inline-flex min-h-[48px] sm:min-h-[44px] items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-45 active:scale-[0.98] rounded-xl transition-all whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {isPairedOnline || canSendOfflineInbox ? (
                      <Send className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <QrCode className="h-4 w-4" aria-hidden="true" />
                    )}
                    {primaryCtaLabel}
                  </button>
                </div>
              </div>
            )}

            {queuedFiles.length === 0 && errorMessage && (
              <p className="mt-4 text-center text-xs text-red-700" role="alert">
                {errorMessage}
              </p>
            )}
          </div>
        </div>
      ) : (
        /* Active transfer view */
        <div
          className={`mx-auto ${
            showQrColumn ? 'max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch' : 'max-w-2xl'
          }`}
        >
          <div className={`${showQrColumn ? 'lg:col-span-7' : ''} flex flex-col`}>
            <div className="flex flex-1 flex-col justify-between gap-6 rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-5 sm:p-6 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
              <div>
                <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#D6DFE6]">
                  <div className="flex items-start gap-3">
                    {status === 'completed' && (
                      <CheckCircle2
                        className="sharepro-check-pop h-6 w-6 text-emerald-600 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                    )}
                    <div>
                      <h2 className="text-lg font-semibold text-[#0F172A]">
                        {status === 'completed'
                          ? sentViaOfflineInbox
                            ? `Sent to ${pairedDevice?.remoteName}'s Inbox`
                            : 'Transfer Complete'
                          : status === 'transferring'
                            ? sentViaOfflineInbox
                              ? `Uploading to Inbox`
                              : sentViaPairedAuto && pairedDevice
                                ? `Sending to ${pairedDevice.remoteName}`
                                : 'Sending Files'
                            : status === 'paused'
                              ? 'Paused'
                              : status === 'connected'
                                ? 'Device Connected'
                                : sentViaPairedAuto && pairedDevice
                                  ? `Opening on ${pairedDevice.remoteName}...`
                                  : 'Ready to Scan'}
                      </h2>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[#4C5B6E]">
                        {isLanRoute ? (
                          <Wifi className="h-3.5 w-3.5 text-[#3F5200] shrink-0" aria-hidden="true" />
                        ) : isWanRoute ? (
                          <Globe className="h-3.5 w-3.5 text-[#334155] shrink-0" aria-hidden="true" />
                        ) : null}
                        <span className={isLanRoute ? 'font-semibold text-[#3F5200]' : 'font-medium text-[#334155]'}>
                          {transportLabel}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>AES-256-GCM</span>
                        {wakeLockActive && status === 'transferring' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Screen awake</span>
                          </>
                        )}
                      </p>
                    </div>
                  </div>

                  <span className="font-mono text-xl font-semibold tabular-nums text-[#0F172A]">
                    {progressPercent}%
                  </span>
                </div>

                <div className="mt-5 h-2 w-full overflow-hidden rounded-full bg-[#DCE3E9]">
                  <div
                    className={`h-full w-full origin-left transition-transform duration-150 ${
                      status === 'completed' ? 'bg-emerald-600' : 'bg-[#B2D902]'
                    }`}
                    style={{ transform: `scaleX(${progressRatio})` }}
                  />
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-[#4C5B6E]">
                  <span>
                    {formatBytes(metrics.bytesTransferred)} / {formatBytes(metrics.totalBytes)}
                  </span>
                  {status === 'transferring' && (
                    <span>
                      {formatSpeed(metrics.speedBytesPerSec)} · ETA {formatEta(metrics.etaSeconds)}
                    </span>
                  )}
                  {status === 'completed' && (
                    <span className="font-sans font-medium text-emerald-700">
                      {sentViaOfflineInbox ? 'Ready for 1-click download' : 'Delivered & verified'}
                    </span>
                  )}
                </div>

                <ul className="mt-5 max-h-60 overflow-y-auto divide-y divide-[#E2E8EE]">
                  {metrics.files.map((fp) => {
                    const pct = fp.size > 0 ? Math.min(100, Math.round((fp.bytesTransferred / fp.size) * 100)) : 100;
                    const matchFile = queuedFiles[fp.fileIndex];
                    return (
                      <li key={`${fp.fileIndex}-${fp.name}`} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#E2E8EE] text-[#334155]">
                            <FileTypeIcon mime={matchFile?.type ?? ''} name={fp.name} />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-[#0F172A] truncate">{fp.name}</p>
                            <p className="font-mono text-xs tabular-nums text-[#4C5B6E]">
                              {formatBytes(fp.size)}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`text-xs font-mono font-medium tabular-nums shrink-0 ${
                            fp.status === 'done'
                              ? 'text-emerald-700'
                              : fp.status === 'active'
                                ? 'text-[#3F5200]'
                                : 'text-[#64748B]'
                          }`}
                        >
                          {fp.status === 'done' ? 'Done' : fp.status === 'active' ? `${pct}%` : 'Queued'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div className="pt-4 border-t border-[#D6DFE6] flex flex-wrap items-center justify-between gap-3">
                {fingerprint && (
                  <div className="flex items-center gap-1.5 text-xs text-[#4C5B6E]">
                    <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                    <span className="font-mono tabular-nums text-[#1E293B]">{fingerprint}</span>
                  </div>
                )}

                <div className="flex items-center gap-2.5 ml-auto">
                  {!sentViaOfflineInbox && (status === 'transferring' || status === 'paused') && (
                    <button
                      type="button"
                      onClick={onPauseToggle}
                      className="inline-flex min-h-[40px] items-center gap-1.5 px-4 py-2 text-sm font-medium text-[#0F172A] bg-[#D5DCE3] hover:bg-[#C5CFD8] rounded-lg transition-colors cursor-pointer"
                    >
                      {status === 'paused' ? (
                        <>
                          <Play className="h-4 w-4" aria-hidden="true" />
                          Resume
                        </>
                      ) : (
                        <>
                          <Pause className="h-4 w-4" aria-hidden="true" />
                          Pause
                        </>
                      )}
                    </button>
                  )}

                  {status === 'completed' ? (
                    <>
                      {autoResetSeconds !== null && (
                        <div className="flex items-center gap-1.5 text-xs text-[#4C5B6E]">
                          <span className="font-mono tabular-nums">Resetting in {autoResetSeconds}s</span>
                          <span aria-hidden="true">·</span>
                          <button
                            type="button"
                            onClick={() => setAutoResetSeconds(null)}
                            className="font-medium text-[#3F5200] hover:underline cursor-pointer"
                          >
                            Stay
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={onResetSession}
                        className="inline-flex min-h-[40px] items-center gap-1.5 px-4 py-2 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-lg transition-colors cursor-pointer"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        Send More
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={onCancelShare}
                      className="inline-flex min-h-[40px] items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-red-700 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {showQrColumn && (
            <div className="lg:col-span-5 flex flex-col">
              <div className="sharepro-qr-reveal flex flex-1 flex-col items-center justify-between gap-5 rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-5 sm:p-6 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
                <div className="w-full flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs text-[#4C5B6E]">Transfer code</p>
                    <p className="mt-0.5 font-mono text-2xl font-semibold tracking-wider tabular-nums text-[#0F172A]">
                      {formatRoomCode(roomCode)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopy(roomCode, 'code')}
                    className="inline-flex min-h-[38px] items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1E293B] border border-[#AEBAC5] hover:bg-[#E5EBEF] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedField === 'code' ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        Copy
                      </>
                    )}
                  </button>
                </div>

                <div className="rounded-xl bg-white p-4 border border-[#AEBAC5] shadow-sm">
                  <QRCodeSVG
                    value={shareUrl}
                    size={212}
                    level="M"
                    bgColor="#FFFFFF"
                    fgColor="#0F172A"
                    className="w-full h-auto max-w-[216px]"
                    title={`SharePro QR code for transfer ${formatRoomCode(roomCode)}`}
                  />
                </div>

                <div className="w-full space-y-2.5">
                  <button
                    type="button"
                    onClick={() => void handleCopy(shareUrl, 'link')}
                    className="w-full inline-flex min-h-[44px] items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl transition-colors cursor-pointer"
                  >
                    {copiedField === 'link' ? (
                      <>
                        <Check className="h-4 w-4" aria-hidden="true" />
                        Link Copied
                      </>
                    ) : (
                      <>
                        <Link2 className="h-4 w-4" aria-hidden="true" />
                        Copy Share Link
                      </>
                    )}
                  </button>
                  <p className="text-center text-xs text-[#4C5B6E]">
                    {receiverPeers.length === 0
                      ? 'Scan to receive automatically'
                      : `Connected: ${receiverPeers.map((p) => p.label).join(', ')}`}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <TurboModeModal
        open={turboModalOpen}
        onClose={() => setTurboModalOpen(false)}
        turboEnabled={turboModeEnabled}
        onSetTurboEnabled={onSetTurboMode}
        detectedLargeBytes={totalQueuedBytes}
      />
    </section>
  );
}
