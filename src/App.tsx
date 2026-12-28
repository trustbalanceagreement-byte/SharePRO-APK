import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppTab,
  EncryptedEnvelope,
  FilePresetCategory,
  HistoryEntry,
  IncomingTransferNotice,
  NetworkRouteKind,
  OfflineInboxItem,
  PairedDevice,
  PairedPresence,
  PeerInfo,
  QueuedFile,
  ReceivedFileBlob,
  ReceiverStatus,
  SenderStatus,
  SharedTextMessage,
  TransferManifest,
  TransferMetrics,
  TransportMode,
} from './types/share';
import {
  CHUNK_SIZE_BYTES,
  base64UrlToBytes,
  bytesToBase64Url,
  computeKeyFingerprint,
  decryptChunkFrame,
  decryptJson,
  derivePassphraseKey,
  encryptJson,
  generateEcdhKeyPair,
  generateRoomKey,
  generateSaltBytes,
  importRoomKey,
  unwrapRoomKeyWithEcdh,
  wrapRoomKeyWithEcdh,
} from './lib/crypto';
import {
  detectDetailedDeviceName,
  detectDeviceLabel,
  detectDeviceType,
  filesToQueuedItems,
  formatBytes,
  getPresetCategory,
  normalizeRoomCode,
  readDroppedFiles,
  sanitizeFilename,
} from './lib/format';
import {
  MAX_OFFLINE_INBOX_BYTES,
  PairRoomClient,
  type PairControlMessage,
} from './lib/pairClient';
import { consumePendingSharedFiles } from './lib/shareTargetStore';
import {
  appendSharedText,
  appendTransferHistory,
  clearPairedDevice,
  clearSharedTexts,
  clearTransferHistory,
  getOrCreateDeviceId,
  loadCustomDeviceName,
  loadPairedDevice,
  loadSharedTexts,
  loadSoundEnabled,
  loadTransferHistory,
  loadTurboEnabled,
  removeHistoryEntry,
  removeSharedText,
  saveCustomDeviceName,
  savePairedDevice,
  saveSoundEnabled,
  saveTurboEnabled,
} from './lib/storage';
import {
  playDeviceConnectedSound,
  playTransferCompleteSound,
  unlockAudio,
} from './lib/sounds';
import {
  notifyAndroidTransferActive,
  requestTransferNotificationPermission,
  sendTransferNotification,
} from './lib/notifications';
import { StreamingSha256 } from './lib/streamingSha256';
import { useScreenWakeLock } from './lib/wakeLock';
import {
  PeerLink,
  ShareSocketClient,
  fetchIceServers,
  generateUniqueRoomCode,
  getAvailableStorageBytes,
  openAndroidDiskWriter,
  openDiskWriter,
  openOpfsWriter,
  streamEncryptedFile,
  type DiskWriterHandle,
  type OpfsWriterHandle,
} from './lib/transferEngine';
import { Header } from './components/Header';
import { PairedDeviceBar } from './components/PairedDeviceBar';
import { OfflineInboxCard } from './components/OfflineInboxCard';
import { SendPanel } from './components/SendPanel';
import { ReceivePanel } from './components/ReceivePanel';
import { HistoryPanel } from './components/HistoryPanel';
import { SecurityPanel } from './components/SecurityPanel';
import { GlobalDropOverlay } from './components/GlobalDropOverlay';
import { CopySendModal } from './components/CopySendModal';

const EMPTY_METRICS: TransferMetrics = {
  bytesTransferred: 0,
  totalBytes: 0,
  speedBytesPerSec: 0,
  etaSeconds: null,
  startedAt: null,
  files: [],
};

function parseIncomingInput(raw: string): { code: string; key: string } {
  const trimmed = raw.trim();
  if (trimmed.includes('room=') || trimmed.includes('#k=')) {
    try {
      const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://local/${trimmed}`);
      const room = normalizeRoomCode(parsed.searchParams.get('room') || '');
      const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
      const key = hashParams.get('k') || '';
      return { code: room, key };
    } catch {
      // Fallback
    }
  }
  return { code: normalizeRoomCode(trimmed), key: '' };
}

function parsePairingUrl(raw: string): {
  linkCode: string;
  sharedKeyBase64: string;
  remoteName: string;
  remoteDeviceId: string;
  remoteType: 'mobile' | 'desktop';
} | null {
  try {
    const parsed = new URL(raw.startsWith('http') ? raw : `https://local/${raw}`);
    const linkCode = normalizeRoomCode(parsed.searchParams.get('pair') || '');
    if (linkCode.length !== 6) return null;
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
    const sharedKeyBase64 = (hashParams.get('pk') || '').trim();
    if (sharedKeyBase64.length < 20) return null;
    const remoteName = (hashParams.get('name') || 'Paired Device').trim().slice(0, 32) || 'Paired Device';
    const remoteDeviceId = (hashParams.get('id') || '').trim().slice(0, 40);
    const rawType = hashParams.get('type');
    const remoteType: 'mobile' | 'desktop' =
      rawType === 'mobile' || rawType === 'desktop' ? rawType : detectDeviceType(remoteName);
    return { linkCode, sharedKeyBase64, remoteName, remoteDeviceId, remoteType };
  } catch {
    return null;
  }
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = sanitizeFilename(filename);
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('send');
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadTransferHistory());
  const [globalDragging, setGlobalDragging] = useState(false);

  // Device identity
  const myDeviceIdRef = useRef<string>(getOrCreateDeviceId());
  const myDeviceTypeRef = useRef<'mobile' | 'desktop'>(detectDeviceType());
  const [myDeviceName, setMyDeviceName] = useState<string>(
    () => loadCustomDeviceName() || detectDeviceLabel()
  );
  const myDeviceNameRef = useRef<string>(myDeviceName);
  myDeviceNameRef.current = myDeviceName;

  // Persistent paired device state
  const [pairedDevice, setPairedDevice] = useState<PairedDevice | null>(() => loadPairedDevice());
  const [pairedPresence, setPairedPresence] = useState<PairedPresence>(() =>
    loadPairedDevice() ? 'connecting' : 'disconnected'
  );
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => loadSoundEnabled());
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const pairedDeviceRef = useRef<PairedDevice | null>(pairedDevice);
  const pairedPresenceRef = useRef<PairedPresence>(pairedPresence);
  const soundEnabledRef = useRef<boolean>(soundEnabled);
  const prevPairedPresenceRef = useRef<PairedPresence>(pairedPresence);
  const prevSenderStatusRef = useRef<SenderStatus>('idle');
  const prevReceiverStatusRef = useRef<ReceiverStatus>('idle');
  const [copySendOpen, setCopySendOpen] = useState(false);
  const [sharedTexts, setSharedTexts] = useState<SharedTextMessage[]>(() => loadSharedTexts());
  const [unreadTextCount, setUnreadTextCount] = useState(0);
  const [pairedPeerCount, setPairedPeerCount] = useState(0);
  const copySendOpenRef = useRef(false);
  const seenInboxIdsRef = useRef<Set<string>>(new Set());
  const seenSharedTextIdsRef = useRef<Set<string>>(new Set());
  copySendOpenRef.current = copySendOpen;
  pairedDeviceRef.current = pairedDevice;
  pairedPresenceRef.current = pairedPresence;
  soundEnabledRef.current = soundEnabled;

  // Unlock Web Audio & request notification permission on first user interaction
  useEffect(() => {
    const onFirstGesture = () => {
      unlockAudio();
      void requestTransferNotificationPermission();
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('keydown', onFirstGesture);
    };
    window.addEventListener('pointerdown', onFirstGesture, { passive: true });
    window.addEventListener('keydown', onFirstGesture, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('keydown', onFirstGesture);
    };
  }, []);

  // Play subtle chime once whenever a paired device transitions to online
  useEffect(() => {
    const prev = prevPairedPresenceRef.current;
    prevPairedPresenceRef.current = pairedPresence;
    if (pairedDevice && prev !== 'online' && pairedPresence === 'online' && soundEnabledRef.current) {
      playDeviceConnectedSound();
    }
  }, [pairedDevice, pairedPresence]);

  const handleToggleSound = useCallback(() => {
    unlockAudio();
    setSoundEnabled((prev) => {
      const next = !prev;
      saveSoundEnabled(next);
      soundEnabledRef.current = next;
      if (next) {
        playDeviceConnectedSound();
      }
      return next;
    });
  }, []);

  const [turboModeEnabled, setTurboModeEnabled] = useState<boolean>(() => loadTurboEnabled());
  const turboModeEnabledRef = useRef(turboModeEnabled);
  turboModeEnabledRef.current = turboModeEnabled;

  const handleSetTurboMode = useCallback((enabled: boolean) => {
    setTurboModeEnabled(enabled);
    turboModeEnabledRef.current = enabled;
    saveTurboEnabled(enabled);
  }, []);

  // Temporary QR pairing session state (before peer scans)
  const [pairQrStatus, setPairQrStatus] = useState<'idle' | 'generating' | 'waiting' | 'error'>('idle');
  const [pairQrCode, setPairQrCode] = useState<string | null>(null);
  const [pairQrUrl, setPairQrUrl] = useState<string | null>(null);
  const [pairQrError, setPairQrError] = useState<string | null>(null);

  // Sender state
  const [queuedFiles, setQueuedFiles] = useState<QueuedFile[]>([]);
  const [usePassphrase, setUsePassphrase] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [senderStatus, setSenderStatus] = useState<SenderStatus>('idle');
  const [senderError, setSenderError] = useState<string | null>(null);
  const [roomCode, setRoomCode] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [senderTransport, setSenderTransport] = useState<TransportMode>('disconnected');
  const [senderRoute, setSenderRoute] = useState<NetworkRouteKind>('unknown');
  const [senderChannels, setSenderChannels] = useState(0);
  const [connectedPeers, setConnectedPeers] = useState<PeerInfo[]>([]);
  const [senderMetrics, setSenderMetrics] = useState<TransferMetrics>(EMPTY_METRICS);
  const [sentViaPairedAuto, setSentViaPairedAuto] = useState(false);
  const [sentViaOfflineInbox, setSentViaOfflineInbox] = useState(false);
  const [offlineInboxItems, setOfflineInboxItems] = useState<OfflineInboxItem[]>([]);
  const [downloadingInboxId, setDownloadingInboxId] = useState<string | 'all' | null>(null);

  // Receiver state
  const [codeInput, setCodeInput] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [receiverStatus, setReceiverStatus] = useState<ReceiverStatus>('idle');
  const [receiverError, setReceiverError] = useState<string | null>(null);
  const [activeReceiveRoom, setActiveReceiveRoom] = useState<string | null>(null);
  const [receiveManifest, setReceiveManifest] = useState<TransferManifest | null>(null);
  const [receiverTransport, setReceiverTransport] = useState<TransportMode>('disconnected');
  const [receiverRoute, setReceiverRoute] = useState<NetworkRouteKind>('unknown');
  const [receiverChannels, setReceiverChannels] = useState(0);
  const [receiverMetrics, setReceiverMetrics] = useState<TransferMetrics>(EMPTY_METRICS);
  const [receivedBlobs, setReceivedBlobs] = useState<ReceivedFileBlob[]>([]);
  const [streamToDiskEnabled, setStreamToDiskEnabled] = useState(false);

  const wakeLockActive = useScreenWakeLock(
    senderStatus === 'transferring' || receiverStatus === 'receiving'
  );

  // Live engine refs
  const pairClientRef = useRef<PairRoomClient | null>(null);
  const pendingPairDraftRef = useRef<{ linkCode: string; sharedKeyBase64: string } | null>(null);
  const senderSocketRef = useRef<ShareSocketClient | null>(null);
  const senderPeerLinksRef = useRef<Map<string, PeerLink>>(new Map());
  const senderKeyRef = useRef<CryptoKey | null>(null);
  const senderRawKeyRef = useRef<string | null>(null);
  const senderEcdhRef = useRef<{ keyPair: CryptoKeyPair; publicKeyJwk: JsonWebKey } | null>(null);
  const senderSaltRef = useRef<string | undefined>(undefined);
  const senderManifestRef = useRef<TransferManifest | null>(null);
  const senderEncryptedManifestRef = useRef<EncryptedEnvelope | null>(null);
  const senderFilesRef = useRef<QueuedFile[]>([]);
  const senderPausedRef = useRef(false);
  const senderCancelRef = useRef(false);
  const senderSendingRef = useRef(false);
  const senderStatusRef = useRef<SenderStatus>('idle');
  const senderRoomCodeRef = useRef<string | null>(null);
  const senderTransportRef = useRef<TransportMode>('disconnected');
  const senderUsePassRef = useRef(false);
  const recentRoomCodesRef = useRef<Set<string>>(new Set());
  const pendingStartPeerIdRef = useRef<string | null>(null);
  const senderFrameCacheRef = useRef<Map<string, Uint8Array>>(new Map());
  const senderFrameCacheBytesRef = useRef<number>(0);

  const receiverSocketRef = useRef<ShareSocketClient | null>(null);
  const receiverLinkRef = useRef<PeerLink | null>(null);
  const receiverSenderIdRef = useRef<string | null>(null);
  const receiverKeyRef = useRef<CryptoKey | null>(null);
  const receiverRoomKeyBase64Ref = useRef<string>('');
  const receiverEcdhRef = useRef<{ keyPair: CryptoKeyPair; publicKeyJwk: JsonWebKey } | null>(null);
  const receiverAutoStartRef = useRef(false);
  const receiverEncryptedManifestRef = useRef<EncryptedEnvelope | null>(null);
  const receiverManifestRef = useRef<TransferManifest | null>(null);
  const receiverChunksRef = useRef<Map<number, Uint8Array[]>>(new Map());
  const receiverNextChunkRef = useRef<Map<number, number>>(new Map());
  const receiverOutOfOrderRef = useRef<Map<number, Map<number, Uint8Array>>>(new Map());
  const receiverCoalescedRef = useRef<
    Map<number, { parts: BlobPart[]; bytes: number; blobs: Blob[] }>
  >(new Map());
  const receiverDiskWritersRef = useRef<Map<number, DiskWriterHandle>>(new Map());
  const receiverOpfsWritersRef = useRef<Map<number, OpfsWriterHandle>>(new Map());
  const receiverBytesByFileRef = useRef<Map<number, number>>(new Map());
  const receiverHashersRef = useRef<Map<number, StreamingSha256>>(new Map());
  const receiverExpectedShaRef = useRef<Map<number, string>>(new Map());
  const receiverGapTimerRef = useRef<Map<number, number>>(new Map());
  const receiverNackCountRef = useRef<Map<string, number>>(new Map());
  const receiverStartTimeRef = useRef<number | null>(null);
  const receiverLastUiTickRef = useRef<number>(0);
  const receiverRoomCodeRef = useRef<string | null>(null);
  const receiverTransportRef = useRef<TransportMode>('disconnected');
  const receiverStreamDiskRef = useRef(false);
  const receiverHistoryLoggedRef = useRef(false);
  const receiverStatusRef = useRef<ReceiverStatus>('idle');
  const receiverDecryptQueueRef = useRef<Promise<void>>(Promise.resolve());
  const receiverPreKeyFramesRef = useRef<Uint8Array[]>([]);
  const receiverPendingFilesRef = useRef<Set<number>>(new Set());
  const androidBgActiveRef = useRef(false);
  const androidBgLastTickRef = useRef(0);
  const processIncomingBinaryFrameRef = useRef<(frame: Uint8Array) => void>(() => {});
  const handleAddFilesRef = useRef<(items: QueuedFile[], autoSendNow?: boolean) => Promise<void>>(
    async () => {}
  );
  const connectReceiverRef = useRef<
    (rawCode?: string, rawKey?: string, autoStart?: boolean) => Promise<void>
  >(async () => {});
  const sentHelloForRemoteRef = useRef<string | null>(null);

  senderFilesRef.current = queuedFiles;
  senderStatusRef.current = senderStatus;
  senderRoomCodeRef.current = roomCode;
  senderTransportRef.current = senderTransport;
  senderUsePassRef.current = usePassphrase;
  receiverStreamDiskRef.current = streamToDiskEnabled;
  receiverTransportRef.current = receiverTransport;
  receiverRoomCodeRef.current = activeReceiveRoom;
  receiverStatusRef.current = receiverStatus;

  // Locked light palette
  useEffect(() => {
    document.documentElement.classList.remove('dark');
  }, []);

  // Refine real/original device name using User-Agent Client Hints when no custom name is saved
  useEffect(() => {
    if (loadCustomDeviceName()) return;
    let cancelled = false;
    void detectDetailedDeviceName().then((detailed) => {
      if (cancelled || !detailed) return;
      setMyDeviceName((prev) => {
        if (prev === detailed) return prev;
        myDeviceNameRef.current = detailed;
        pairClientRef.current?.updateMyName(detailed);
        if (pairClientRef.current?.isPeerOnline) {
          void pairClientRef.current.sendEncrypted({
            kind: 'pair:rename',
            deviceId: myDeviceIdRef.current,
            deviceName: detailed,
            deviceType: myDeviceTypeRef.current,
          });
        }
        return detailed;
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-dismiss transient unpair notice
  useEffect(() => {
    if (!pairNotice) return;
    const t = window.setTimeout(() => setPairNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [pairNotice]);

  // Keep screen awake and warn on refresh during active large transfers
  useEffect(() => {
    const isBusy =
      senderStatus === 'transferring' ||
      senderStatus === 'paused' ||
      receiverStatus === 'receiving';
    const wantWakeLock = isBusy || senderStatus === 'connected';
    if (!wantWakeLock) return;

    let wakeLockSentinel: { release: () => Promise<void> } | null = null;
    let cancelled = false;

    const acquireWakeLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
        };
        if (nav.wakeLock && document.visibilityState === 'visible') {
          const sentinel = await nav.wakeLock.request('screen');
          if (cancelled) {
            await sentinel.release().catch(() => {});
          } else {
            wakeLockSentinel = sentinel;
          }
        }
      } catch {
        // Optional API
      }
    };

    void acquireWakeLock();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && !cancelled) {
        void acquireWakeLock();
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isBusy) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    if (isBusy) window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (wakeLockSentinel) void wakeLockSentinel.release().catch(() => {});
    };
  }, [senderStatus, receiverStatus]);

  // Keep Android foreground data-sync service alive during active sends/receives
  useEffect(() => {
    const sending = senderStatus === 'transferring';
    const receiving = receiverStatus === 'receiving';
    const active = sending || receiving;

    if (active && !androidBgActiveRef.current) {
      androidBgActiveRef.current = true;
      androidBgLastTickRef.current = Date.now();
      notifyAndroidTransferActive(
        true,
        sending ? 'SharePro: Sending files' : 'SharePro: Receiving files',
        'Keeping encrypted transfer active...',
        -1
      );
    } else if (!active && androidBgActiveRef.current) {
      androidBgActiveRef.current = false;
      notifyAndroidTransferActive(false);
    }
  }, [senderStatus, receiverStatus]);

  useEffect(() => {
    if (!androidBgActiveRef.current) return;
    const sending = senderStatus === 'transferring';
    const metrics = sending ? senderMetrics : receiverMetrics;
    if (metrics.totalBytes <= 0) return;
    const now = Date.now();
    if (now - androidBgLastTickRef.current < 1000 && metrics.bytesTransferred < metrics.totalBytes) {
      return;
    }
    androidBgLastTickRef.current = now;
    const pct = Math.min(100, Math.round((metrics.bytesTransferred / metrics.totalBytes) * 100));
    notifyAndroidTransferActive(
      true,
      sending ? `Sending encrypted files (${pct}%)` : `Receiving encrypted files (${pct}%)`,
      `${formatBytes(metrics.bytesTransferred)} / ${formatBytes(metrics.totalBytes)}`,
      pct
    );
  }, [senderStatus, senderMetrics, receiverMetrics]);

  // Global drag-and-drop & paste support
  useEffect(() => {
    let dragDepth = 0;

    const hasFileTransfer = (e: DragEvent): boolean => {
      if (!e.dataTransfer) return false;
      const types = Array.from(e.dataTransfer.types || []);
      if (types.includes('Files')) return true;
      return Array.from(e.dataTransfer.items || []).some((item) => item.kind === 'file');
    };

    const handleDragEnter = (e: DragEvent) => {
      if (!hasFileTransfer(e)) return;
      e.preventDefault();
      dragDepth += 1;
      setGlobalDragging(true);
    };

    const handleDragOver = (e: DragEvent) => {
      if (!hasFileTransfer(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };

    const handleDragLeave = (e: DragEvent) => {
      if (!hasFileTransfer(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setGlobalDragging(false);
    };

    const resetDragState = () => {
      dragDepth = 0;
      setGlobalDragging(false);
    };

    const handleDrop = async (e: DragEvent) => {
      if (!hasFileTransfer(e) && !(e.dataTransfer?.files?.length)) {
        resetDragState();
        return;
      }
      e.preventDefault();
      resetDragState();
      if (
        senderStatusRef.current === 'transferring' ||
        senderStatusRef.current === 'paused'
      ) {
        return;
      }
      if (!e.dataTransfer) return;
      const items = await readDroppedFiles(e.dataTransfer);
      if (items.length > 0) {
        setActiveTab('send');
        void handleAddFilesRef.current(items);
      }
    };

    const handlePaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (files.length === 0) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (
        senderStatusRef.current === 'transferring' ||
        senderStatusRef.current === 'paused'
      ) {
        return;
      }
      setActiveTab('send');
      void handleAddFilesRef.current(filesToQueuedItems(files));
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('paste', handlePaste);

    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
      window.removeEventListener('drop', handleDrop);
      window.removeEventListener('paste', handlePaste);
    };
  }, []);

  const cleanupSender = useCallback(() => {
    senderCancelRef.current = true;
    senderPausedRef.current = false;
    senderSendingRef.current = false;
    pendingStartPeerIdRef.current = null;
    senderFrameCacheRef.current.clear();
    senderFrameCacheBytesRef.current = 0;
    senderPeerLinksRef.current.forEach((link) => link.close());
    senderPeerLinksRef.current.clear();
    if (senderSocketRef.current) {
      senderSocketRef.current.sendJson({ type: 'room:leave' });
      senderSocketRef.current.close();
      senderSocketRef.current = null;
    }
    senderKeyRef.current = null;
    senderRawKeyRef.current = null;
    senderEcdhRef.current = null;
    senderSaltRef.current = undefined;
    senderManifestRef.current = null;
    senderEncryptedManifestRef.current = null;
  }, []);

  const cleanupReceiver = useCallback(() => {
    receiverLinkRef.current?.close();
    receiverLinkRef.current = null;
    if (receiverSocketRef.current) {
      receiverSocketRef.current.sendJson({ type: 'room:leave' });
      receiverSocketRef.current.close();
      receiverSocketRef.current = null;
    }
    receiverGapTimerRef.current.forEach((timerId) => window.clearTimeout(timerId));
    receiverGapTimerRef.current.clear();
    receiverNackCountRef.current.clear();
    receiverHashersRef.current.clear();
    receiverExpectedShaRef.current.clear();
    receiverDiskWritersRef.current.forEach((w) => {
      w.abort().catch(() => {});
    });
    receiverDiskWritersRef.current.clear();
    receiverOpfsWritersRef.current.forEach((w) => {
      w.abort().catch(() => {});
    });
    receiverOpfsWritersRef.current.clear();
    receiverChunksRef.current.clear();
    receiverNextChunkRef.current.clear();
    receiverOutOfOrderRef.current.clear();
    receiverCoalescedRef.current.clear();
    receiverBytesByFileRef.current.clear();
    receiverLastUiTickRef.current = 0;
    receiverSenderIdRef.current = null;
    receiverKeyRef.current = null;
    receiverRoomKeyBase64Ref.current = '';
    receiverEcdhRef.current = null;
    receiverAutoStartRef.current = false;
    receiverEncryptedManifestRef.current = null;
    receiverManifestRef.current = null;
    receiverStartTimeRef.current = null;
    receiverHistoryLoggedRef.current = false;
    receiverPendingFilesRef.current.clear();
    receiverPreKeyFramesRef.current = [];
    receiverDecryptQueueRef.current = Promise.resolve();
  }, []);

  // Wipe local pairing cleanly (used on Disconnect from either device)
  const clearLocalPairing = useCallback(
    (reasonMessage?: string) => {
      if (pairClientRef.current) {
        pairClientRef.current.close();
        pairClientRef.current = null;
      }
      pendingPairDraftRef.current = null;
      sentHelloForRemoteRef.current = null;
      clearPairedDevice();
      setPairedDevice(null);
      setPairedPresence('disconnected');
      setPairedPeerCount(0);
      setPairQrStatus('idle');
      setPairQrCode(null);
      setPairQrUrl(null);
      setPairQrError(null);
      setSentViaPairedAuto(false);
      setSentViaOfflineInbox(false);
      setOfflineInboxItems([]);
      setDownloadingInboxId(null);
      if (receiverStatusRef.current === 'receiving' || receiverStatusRef.current === 'connecting' || receiverStatusRef.current === 'ready') {
        cleanupReceiver();
        setReceiverStatus('idle');
        setReceiveManifest(null);
        setActiveReceiveRoom(null);
        setReceiverMetrics(EMPTY_METRICS);
      }
      if (reasonMessage) {
        setPairNotice(reasonMessage);
      }
    },
    [cleanupReceiver]
  );

  // Start / connect persistent PairRoomClient for a saved or draft pairing
  const openPairChannel = useCallback(
    async (
      config: {
        linkCode: string;
        sharedKeyBase64: string;
        myRole: 'host' | 'guest';
        expectedRemoteDeviceId?: string;
        initialHello?: boolean;
        isFreshRoom?: boolean;
      },
      onReadyClient?: (client: PairRoomClient) => void
    ) => {
      if (pairClientRef.current) {
        pairClientRef.current.close();
        pairClientRef.current = null;
      }
      sentHelloForRemoteRef.current = null;

      const client = new PairRoomClient({
        linkCode: config.linkCode,
        sharedKeyBase64: config.sharedKeyBase64,
        myDeviceId: myDeviceIdRef.current,
        myRole: config.myRole,
        myName: myDeviceNameRef.current,
        myType: myDeviceTypeRef.current,
        expectedRemoteDeviceId: config.expectedRemoteDeviceId,
        isFreshRoom: config.isFreshRoom,
        onInboxChange: (items) => {
          if (pairClientRef.current !== client) return;
          setOfflineInboxItems(items);
          let newest: OfflineInboxItem | null = null;
          for (const item of items) {
            if (!seenInboxIdsRef.current.has(item.inboxId)) {
              seenInboxIdsRef.current.add(item.inboxId);
              if (!newest || item.sentAt > newest.sentAt) {
                newest = item;
              }
            }
          }
          if (newest) {
            if (soundEnabledRef.current) {
              playTransferCompleteSound();
            }
            sendTransferNotification(
              `File received from ${newest.fromName}`,
              `${newest.name} (${formatBytes(newest.size)}) is ready to download.`,
              { forceWhenVisible: false }
            );
          }
        },
        onTextReceived: (textItem) => {
          if (pairClientRef.current !== client) return;
          if (seenSharedTextIdsRef.current.has(textItem.id)) return;
          seenSharedTextIdsRef.current.add(textItem.id);
          if (seenSharedTextIdsRef.current.size > 250) {
            const oldest = seenSharedTextIdsRef.current.values().next().value;
            if (oldest) seenSharedTextIdsRef.current.delete(oldest);
          }
          setSharedTexts(appendSharedText(textItem));
          if (!copySendOpenRef.current) {
            setUnreadTextCount((prev) => prev + 1);
          }
          if (soundEnabledRef.current) {
            playDeviceConnectedSound();
          }
          const snippet =
            textItem.text.length > 90
              ? `${textItem.text.slice(0, 90).replace(/\s+/g, ' ')}…`
              : textItem.text.replace(/\s+/g, ' ');
          sendTransferNotification(
            `Copied text from ${textItem.fromName}`,
            snippet,
            { forceWhenVisible: false }
          );
        },
        onPresenceChange: (presence, remotePeer, peerCount) => {
          if (pairClientRef.current !== client) return;
          setPairedPresence(presence);
          if (typeof peerCount === 'number') {
            setPairedPeerCount(peerCount);
          } else if (presence === 'offline' || presence === 'disconnected') {
            setPairedPeerCount(0);
          }

          if (presence === 'online' && remotePeer) {
            // Update remote label live if peer renamed itself before connecting
            if (pairedDeviceRef.current && remotePeer.label && pairedDeviceRef.current.remoteName !== remotePeer.label) {
              const updated: PairedDevice = {
                ...pairedDeviceRef.current,
                remoteDeviceId: remotePeer.id,
                remoteName: remotePeer.label,
              };
              savePairedDevice(updated);
              setPairedDevice(updated);
            }

            // Guest sends encrypted pair:hello immediately when host is seen online
            if (config.initialHello && sentHelloForRemoteRef.current !== remotePeer.id) {
              sentHelloForRemoteRef.current = remotePeer.id;
              void client.sendEncrypted(
                {
                  kind: 'pair:hello',
                  deviceId: myDeviceIdRef.current,
                  deviceName: myDeviceNameRef.current,
                  deviceType: myDeviceTypeRef.current,
                  pairedAt: Date.now(),
                },
                remotePeer.id
              );
            }
          }
        },
        onMessage: (fromId, msg: PairControlMessage) => {
          if (pairClientRef.current !== client) return;

          if (msg.kind === 'pair:hello') {
            const nextPair: PairedDevice = {
              linkCode: config.linkCode,
              sharedKeyBase64: config.sharedKeyBase64,
              remoteDeviceId: msg.deviceId || fromId,
              remoteName: msg.deviceName.trim().slice(0, 32) || 'Paired Device',
              remoteType: msg.deviceType,
              myRole: config.myRole,
              pairedAt: msg.pairedAt || Date.now(),
            };
            client.setExpectedRemoteDeviceId(nextPair.remoteDeviceId);
            savePairedDevice(nextPair);
            setPairedDevice(nextPair);
            setPairedPresence('online');
            setPairQrStatus('idle');
            setPairQrCode(null);
            setPairQrUrl(null);
            setPairQrError(null);
            pendingPairDraftRef.current = null;
            setPairNotice(null);

            void client.sendEncrypted(
              {
                kind: 'pair:ack',
                deviceId: myDeviceIdRef.current,
                deviceName: myDeviceNameRef.current,
                deviceType: myDeviceTypeRef.current,
                pairedAt: nextPair.pairedAt,
              },
              fromId
            );
            return;
          }

          if (msg.kind === 'pair:ack') {
            const nextPair: PairedDevice = {
              linkCode: config.linkCode,
              sharedKeyBase64: config.sharedKeyBase64,
              remoteDeviceId: msg.deviceId || fromId,
              remoteName: msg.deviceName.trim().slice(0, 32) || 'Paired Device',
              remoteType: msg.deviceType,
              myRole: config.myRole,
              pairedAt: msg.pairedAt || Date.now(),
            };
            client.setExpectedRemoteDeviceId(nextPair.remoteDeviceId);
            savePairedDevice(nextPair);
            setPairedDevice(nextPair);
            setPairedPresence('online');
            setPairQrStatus('idle');
            setPairQrCode(null);
            setPairQrUrl(null);
            setPairNotice(null);
            return;
          }

          if (msg.kind === 'pair:rename') {
            if (pairedDeviceRef.current) {
              const updated: PairedDevice = {
                ...pairedDeviceRef.current,
                remoteName: msg.deviceName.trim().slice(0, 32) || pairedDeviceRef.current.remoteName,
                remoteType: msg.deviceType || pairedDeviceRef.current.remoteType,
              };
              savePairedDevice(updated);
              setPairedDevice(updated);
            }
            return;
          }

          if (msg.kind === 'pair:unpair') {
            const oldName = pairedDeviceRef.current?.remoteName || 'Paired device';
            cleanupSender();
            setSenderStatus('idle');
            setRoomCode(null);
            setShareUrl(null);
            setQueuedFiles([]);
            clearLocalPairing(`${oldName} disconnected. Scan a QR code to reconnect.`);
            return;
          }

          if (msg.kind === 'incoming:transfer' && msg.notice) {
            // Only accept automatic incoming transfers when actively paired
            if (!pairedDeviceRef.current) return;
            const notice = msg.notice;
            if (
              !notice.roomCode ||
              notice.roomCode.length !== 6 ||
              !notice.roomKey ||
              senderStatusRef.current === 'transferring'
            ) {
              return;
            }
            setActiveTab('receive');
            setCodeInput(notice.roomCode);
            setKeyInput(notice.roomKey);
            if (soundEnabledRef.current) {
              playDeviceConnectedSound();
            }
            sendTransferNotification(
              `Incoming file from ${notice.fromName}`,
              `${notice.fileCount === 1 ? notice.previewName : `${notice.fileCount} files`} (${formatBytes(notice.totalBytes)})`,
              { forceWhenVisible: false }
            );
            void connectReceiverRef.current(notice.roomCode, notice.roomKey, true);
          }
        },
        onError: (message) => {
          if (pendingPairDraftRef.current && pairClientRef.current === client) {
            setPairQrError(message);
            setPairQrStatus('error');
          }
        },
      });

      pairClientRef.current = client;
      onReadyClient?.(client);
      await client.connect();
    },
    [clearLocalPairing, cleanupSender]
  );

  // Restore saved pairing automatically on mount + reconnect when coming back online
  useEffect(() => {
    const saved = loadPairedDevice();
    if (saved) {
      void openPairChannel({
        linkCode: saved.linkCode,
        sharedKeyBase64: saved.sharedKeyBase64,
        myRole: saved.myRole,
        expectedRemoteDeviceId: saved.remoteDeviceId || undefined,
      });
    }

    const handleOnline = () => {
      const current = pairedDeviceRef.current;
      if (pairClientRef.current) {
        pairClientRef.current.refreshConnection();
      } else if (current) {
        void openPairChannel({
          linkCode: current.linkCode,
          sharedKeyBase64: current.sharedKeyBase64,
          myRole: current.myRole,
          expectedRemoteDeviceId: current.remoteDeviceId || undefined,
        });
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleOnline();
      }
    };

    const handlePageHide = () => {
      pairClientRef.current?.close();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('sharepro:resume', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('sharepro:resume', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      cleanupSender();
      cleanupReceiver();
      pairClientRef.current?.close();
    };
  }, [cleanupReceiver, cleanupSender, openPairChannel]);

  const handleRenameMyDevice = useCallback((rawName: string) => {
    const saved = saveCustomDeviceName(rawName);
    const nextName = saved || detectDeviceLabel();
    setMyDeviceName(nextName);
    myDeviceNameRef.current = nextName;
    pairClientRef.current?.updateMyName(nextName);
    if (pairClientRef.current?.isPeerOnline) {
      void pairClientRef.current.sendEncrypted({
        kind: 'pair:rename',
        deviceId: myDeviceIdRef.current,
        deviceName: nextName,
        deviceType: myDeviceTypeRef.current,
      });
    }
  }, []);

  const handleDisconnectPairedDevice = useCallback(async () => {
    const client = pairClientRef.current;
    pairClientRef.current = null;
    if (client) {
      await client.unpairAndClose();
    }
    cleanupSender();
    clearLocalPairing('Disconnected. Scan a QR code whenever you want to pair again.');
    setSenderStatus('idle');
    setSentViaPairedAuto(false);
    setRoomCode(null);
    setShareUrl(null);
    setQueuedFiles([]);
  }, [clearLocalPairing, cleanupSender]);

  const handleStopPairQr = useCallback(() => {
    pendingPairDraftRef.current = null;
    if (!pairedDeviceRef.current && pairClientRef.current) {
      pairClientRef.current.close();
      pairClientRef.current = null;
    }
    setPairQrStatus('idle');
    setPairQrCode(null);
    setPairQrUrl(null);
    setPairQrError(null);
  }, []);

  const handleGeneratePairQr = useCallback(async () => {
    setPairQrError(null);
    setPairQrStatus('generating');
    try {
      const linkCode = generateUniqueRoomCode();
      const { rawBase64 } = await generateRoomKey();
      pendingPairDraftRef.current = { linkCode, sharedKeyBase64: rawBase64 };

      const encodedName = encodeURIComponent(myDeviceNameRef.current);
      const url = `${window.location.origin}/?pair=${linkCode}#pk=${rawBase64}&name=${encodedName}&id=${myDeviceIdRef.current}&type=${myDeviceTypeRef.current}`;

      setPairQrCode(linkCode);
      setPairQrUrl(url);
      setPairQrStatus('waiting');

      await openPairChannel({
        linkCode,
        sharedKeyBase64: rawBase64,
        myRole: 'host',
        isFreshRoom: true,
      });
    } catch (err) {
      setPairQrError(err instanceof Error ? err.message : 'Unable to create pairing QR.');
      setPairQrStatus('error');
    }
  }, [openPairChannel]);

  const completeGuestPairing = useCallback(
    async (parsed: {
      linkCode: string;
      sharedKeyBase64: string;
      remoteName: string;
      remoteDeviceId: string;
      remoteType: 'mobile' | 'desktop';
    }) => {
      const nextPair: PairedDevice = {
        linkCode: parsed.linkCode,
        sharedKeyBase64: parsed.sharedKeyBase64,
        remoteDeviceId: parsed.remoteDeviceId,
        remoteName: parsed.remoteName,
        remoteType: parsed.remoteType,
        myRole: 'guest',
        pairedAt: Date.now(),
      };
      savePairedDevice(nextPair);
      setPairedDevice(nextPair);
      setPairedPresence('connecting');
      setPairQrStatus('idle');
      setPairQrCode(null);
      setPairQrUrl(null);
      setPairNotice(null);
      setActiveTab('send');

      await openPairChannel({
        linkCode: parsed.linkCode,
        sharedKeyBase64: parsed.sharedKeyBase64,
        myRole: 'guest',
        expectedRemoteDeviceId: parsed.remoteDeviceId || undefined,
        initialHello: true,
      });
    },
    [openPairChannel]
  );

  // Send files to connected peer
  const sendFilesToPeer = useCallback(async (targetPeerId: string) => {
    const link = senderPeerLinksRef.current.get(targetPeerId);
    const key = senderKeyRef.current;
    const socket = senderSocketRef.current;
    const files = senderFilesRef.current;
    const manifest = senderManifestRef.current;
    if (!link || !key || !socket || !manifest || senderSendingRef.current) return;

    senderSendingRef.current = true;
    senderCancelRef.current = false;
    senderPausedRef.current = false;
    setSenderStatus('transferring');

    const startedAt = Date.now();
    const sentPerFile = new Array<number>(files.length).fill(0);
    const fileStatuses = files.map((f, idx) => ({
      fileIndex: idx,
      name: f.name,
      size: f.size,
      bytesTransferred: 0,
      status: 'pending' as 'pending' | 'active' | 'done' | 'error',
    }));

    const emitMetrics = () => {
      const totalSent = sentPerFile.reduce((a, b) => a + b, 0);
      const elapsedSec = Math.max(0.15, (Date.now() - startedAt) / 1000);
      const speed = totalSent / elapsedSec;
      const remaining = Math.max(0, manifest.totalBytes - totalSent);
      setSenderMetrics({
        bytesTransferred: totalSent,
        totalBytes: manifest.totalBytes,
        speedBytesPerSec: speed,
        etaSeconds: speed > 0 ? remaining / speed : null,
        startedAt,
        files: fileStatuses.map((fs, i) => ({ ...fs, bytesTransferred: sentPerFile[i] })),
      });
    };

    try {
      const isLargeFile = manifest.totalBytes > 25 * 1024 * 1024;
      const activeMode = await link.waitReady(isLargeFile ? 15_000 : 8_000);

      if (activeMode === 'relay' && manifest.totalBytes > 100 * 1024 * 1024) {
        throw new Error(
          'Direct P2P connection could not be established for this large file. Connect both devices to the same Wi-Fi or mobile hotspot and keep both screens awake.'
        );
      }
      if (activeMode === 'disconnected') return;

      let lastUiTick = 0;
      senderFrameCacheRef.current.clear();
      senderFrameCacheBytesRef.current = 0;
      const MAX_FRAME_CACHE_COUNT = 64;
      const MAX_FRAME_CACHE_BYTES = 16 * 1024 * 1024;

      for (let i = 0; i < files.length; i++) {
        fileStatuses[i].status = 'active';
        emitMetrics();

        const { sha256 } = await streamEncryptedFile({
          file: files[i].file,
          fileIndex: i,
          key,
          link,
          turboEnabled: turboModeEnabledRef.current,
          shouldPause: () => senderPausedRef.current,
          shouldCancel: () => senderCancelRef.current,
          onEncryptedFrame: (chunkIndex, frame) => {
            const cacheKey = `${i}:${chunkIndex}`;
            const prev = senderFrameCacheRef.current.get(cacheKey);
            if (prev) senderFrameCacheBytesRef.current -= prev.byteLength;
            senderFrameCacheRef.current.set(cacheKey, frame);
            senderFrameCacheBytesRef.current += frame.byteLength;
            while (
              senderFrameCacheRef.current.size > MAX_FRAME_CACHE_COUNT ||
              senderFrameCacheBytesRef.current > MAX_FRAME_CACHE_BYTES
            ) {
              const oldestKey = senderFrameCacheRef.current.keys().next().value;
              if (oldestKey === undefined) break;
              const oldestFrame = senderFrameCacheRef.current.get(oldestKey);
              if (oldestFrame) senderFrameCacheBytesRef.current -= oldestFrame.byteLength;
              senderFrameCacheRef.current.delete(oldestKey);
            }
          },
          onProgress: (bytesSentForFile) => {
            sentPerFile[i] = bytesSentForFile;
            const now = Date.now();
            if (now - lastUiTick > 80 || bytesSentForFile === files[i].size) {
              lastUiTick = now;
              emitMetrics();
            }
          },
        });

        fileStatuses[i].status = 'done';
        sentPerFile[i] = files[i].size;
        socket.sendJson({
          type: 'control',
          targetId: targetPeerId,
          payload: { kind: 'file:done', fileIndex: i, sha256 },
        });
        emitMetrics();
      }

      socket.sendJson({
        type: 'control',
        targetId: targetPeerId,
        payload: { kind: 'transfer:complete' },
      });

      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      const avgSpeed = manifest.totalBytes / elapsedSec;
      setSenderStatus('completed');

      setHistory(
        appendTransferHistory({
          id: crypto.randomUUID(),
          direction: 'sent',
          roomCode: senderRoomCodeRef.current || '',
          fileNames: files.map((f) => f.name),
          fileCount: files.length,
          totalBytes: manifest.totalBytes,
          transport: senderTransportRef.current === 'p2p' ? 'p2p' : 'relay',
          passphraseProtected: senderUsePassRef.current,
          fingerprint: manifest.fingerprint,
          avgSpeedBytesPerSec: avgSpeed,
          timestamp: Date.now(),
        })
      );
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED') {
        setSenderStatus('waiting');
      } else {
        setSenderError(err instanceof Error ? err.message : 'Transfer stopped unexpectedly.');
        setSenderStatus('error');
      }
    } finally {
      senderSendingRef.current = false;
    }
  }, []);

  const handleDownloadInboxItem = useCallback(async (item: OfflineInboxItem) => {
    const client = pairClientRef.current;
    if (!client) return;
    setDownloadingInboxId(item.inboxId);
    try {
      const blob = await client.downloadOfflineInboxItem(item);
      triggerBrowserDownload(blob, item.name);
      setHistory(
        appendTransferHistory({
          id: crypto.randomUUID(),
          direction: 'received',
          roomCode: pairedDeviceRef.current?.linkCode || '',
          fileNames: [item.name],
          fileCount: 1,
          totalBytes: item.size,
          transport: 'relay',
          passphraseProtected: false,
          fingerprint: 'E2EE',
          avgSpeedBytesPerSec: 0,
          timestamp: Date.now(),
        })
      );
      if (soundEnabledRef.current) {
        playTransferCompleteSound();
      }
    } catch (err) {
      setPairNotice(
        err instanceof Error ? err.message : `Failed to download ${item.name} from inbox.`
      );
    } finally {
      setDownloadingInboxId(null);
    }
  }, []);

  const handleDownloadAllInbox = useCallback(async () => {
    const client = pairClientRef.current;
    if (!client || offlineInboxItems.length === 0) return;
    setDownloadingInboxId('all');
    const itemsToDownload = [...offlineInboxItems];
    const downloadedNames: string[] = [];
    let downloadedBytes = 0;
    let firstError: string | null = null;
    try {
      for (const item of itemsToDownload) {
        try {
          const blob = await client.downloadOfflineInboxItem(item);
          triggerBrowserDownload(blob, item.name);
          downloadedNames.push(item.name);
          downloadedBytes += item.size;
        } catch (err) {
          if (!firstError) {
            firstError =
              err instanceof Error ? err.message : `Failed to download ${item.name}.`;
          }
        }
      }
      if (downloadedNames.length > 0) {
        setHistory(
          appendTransferHistory({
            id: crypto.randomUUID(),
            direction: 'received',
            roomCode: pairedDeviceRef.current?.linkCode || '',
            fileNames: downloadedNames,
            fileCount: downloadedNames.length,
            totalBytes: downloadedBytes,
            transport: 'relay',
            passphraseProtected: false,
            fingerprint: 'E2EE',
            avgSpeedBytesPerSec: 0,
            timestamp: Date.now(),
          })
        );
        if (soundEnabledRef.current) {
          playTransferCompleteSound();
        }
      }
      if (firstError) {
        setPairNotice(firstError);
      }
    } finally {
      setDownloadingInboxId(null);
    }
  }, [offlineInboxItems]);

  const handleDismissInboxItem = useCallback(async (item: OfflineInboxItem) => {
    const client = pairClientRef.current;
    if (!client) return;
    try {
      await client.dismissOfflineInboxItem(item);
    } catch {
      setPairNotice(`Could not remove ${item.name} from inbox.`);
    }
  }, []);

  const handleStartShare = useCallback(
    async (filesOverride?: QueuedFile[]) => {
      const activeFiles = filesOverride ?? senderFilesRef.current;
      if (activeFiles.length === 0) return;
      if (usePassphrase && passphrase.trim().length < 4) {
        setSenderError('Passphrase must be at least 4 characters long.');
        return;
      }

      const totalBytes = activeFiles.reduce((sum, f) => sum + f.size, 0);
      const offlineInboxActive = Boolean(
        pairedDeviceRef.current &&
          pairedPresenceRef.current !== 'online' &&
          pairedDeviceRef.current.remoteDeviceId &&
          pairClientRef.current &&
          !usePassphrase &&
          totalBytes > 0 &&
          totalBytes <= MAX_OFFLINE_INBOX_BYTES
      );

      if (offlineInboxActive && pairClientRef.current && pairedDeviceRef.current) {
        cleanupSender();
        senderCancelRef.current = false;
        setSenderError(null);
        setSentViaPairedAuto(false);
        setSentViaOfflineInbox(true);
        setSenderTransport('relay');
        setSenderStatus('transferring');
        const startedAt = Date.now();
        const targetId = pairedDeviceRef.current.remoteDeviceId;
        const sentPerFile = new Array<number>(activeFiles.length).fill(0);

        const emitInboxMetrics = () => {
          const bytesTransferred = sentPerFile.reduce((acc, n) => acc + n, 0);
          const elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
          const speed = bytesTransferred / elapsed;
          const remaining = Math.max(0, totalBytes - bytesTransferred);
          setSenderMetrics({
            bytesTransferred,
            totalBytes,
            speedBytesPerSec: speed,
            etaSeconds: speed > 0 ? remaining / speed : null,
            startedAt,
            files: activeFiles.map((qf, idx) => ({
              fileIndex: idx,
              name: qf.name,
              size: qf.size,
              bytesTransferred: sentPerFile[idx],
              status:
                sentPerFile[idx] >= qf.size
                  ? 'done'
                  : sentPerFile[idx] > 0
                    ? 'active'
                    : 'pending',
            })),
          });
        };

        emitInboxMetrics();

        try {
          for (let i = 0; i < activeFiles.length; i++) {
            if (senderCancelRef.current) {
              setSenderStatus('idle');
              setSentViaOfflineInbox(false);
              return;
            }
            const ok = await pairClientRef.current.sendFileToOfflineInbox(
              activeFiles[i].file,
              targetId,
              (bytesSent) => {
                sentPerFile[i] = bytesSent;
                emitInboxMetrics();
              }
            );
            if (!ok) {
              throw new Error('Could not deliver file to offline inbox. Try QR share instead.');
            }
            sentPerFile[i] = activeFiles[i].size;
            emitInboxMetrics();
          }

          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          setSenderStatus('completed');
          setHistory(
            appendTransferHistory({
              id: crypto.randomUUID(),
              direction: 'sent',
              roomCode: pairedDeviceRef.current.linkCode,
              fileNames: activeFiles.map((f) => f.name),
              fileCount: activeFiles.length,
              totalBytes,
              transport: 'relay',
              passphraseProtected: false,
              fingerprint: 'E2EE',
              avgSpeedBytesPerSec: totalBytes / elapsedSec,
              timestamp: Date.now(),
            })
          );
          return;
        } catch (err) {
          setSentViaOfflineInbox(false);
          setSenderError(
            err instanceof Error
              ? err.message
              : 'Offline inbox upload failed. Please try generating a QR code.'
          );
          setSenderStatus('error');
          return;
        }
      }

      cleanupSender();
      setSenderError(null);
      setSenderStatus('creating');
      setConnectedPeers([]);
      setSenderTransport('negotiating');
      setSentViaOfflineInbox(false);

      const autoTargetActive = Boolean(
        pairedDeviceRef.current &&
          pairedPresenceRef.current === 'online' &&
          pairClientRef.current?.isPeerOnline &&
          !usePassphrase
      );
      setSentViaPairedAuto(autoTargetActive);

      try {
        const code = generateUniqueRoomCode(recentRoomCodesRef.current);
        if (recentRoomCodesRef.current.size > 500) recentRoomCodesRef.current.clear();
        recentRoomCodesRef.current.add(code);

        const [{ key: baseKey, rawBase64 }, ecdh] = await Promise.all([
          generateRoomKey(),
          generateEcdhKeyPair(),
        ]);

        let activeKey = baseKey;
        let saltBase64: string | undefined;

        if (usePassphrase && passphrase.trim().length >= 4) {
          const saltBytes = generateSaltBytes();
          saltBase64 = bytesToBase64Url(saltBytes);
          activeKey = await derivePassphraseKey(rawBase64, passphrase, saltBytes);
        }

        const keyPrint = await computeKeyFingerprint(activeKey);

        const manifest: TransferManifest = {
          version: 1,
          createdAt: Date.now(),
          totalBytes,
          passphraseProtected: Boolean(saltBase64),
          fingerprint: keyPrint,
          files: activeFiles.map((qf, idx) => ({
            index: idx,
            name: qf.name,
            relativePath: qf.relativePath,
            size: qf.size,
            type: qf.type,
            chunkSize: CHUNK_SIZE_BYTES,
            totalChunks: Math.max(1, Math.ceil(qf.size / CHUNK_SIZE_BYTES)),
          })),
        };

        const encryptedManifest = await encryptJson(activeKey, manifest, saltBase64);

        senderKeyRef.current = activeKey;
        senderRawKeyRef.current = rawBase64;
        senderEcdhRef.current = ecdh;
        senderSaltRef.current = saltBase64;
        senderManifestRef.current = manifest;
        senderEncryptedManifestRef.current = encryptedManifest;

        const url = `${window.location.origin}/?room=${code}#k=${rawBase64}`;
        setFingerprint(keyPrint);
        setRoomCode(code);
        setShareUrl(url);
        setSenderMetrics({
          bytesTransferred: 0,
          totalBytes,
          speedBytesPerSec: 0,
          etaSeconds: null,
          startedAt: null,
          files: manifest.files.map((f) => ({
            fileIndex: f.index,
            name: f.name,
            size: f.size,
            bytesTransferred: 0,
            status: 'pending',
          })),
        });
        setSenderStatus('waiting');

        const iceServersPromise = fetchIceServers();
        const socket = new ShareSocketClient();
        senderSocketRef.current = socket;

        socket.onMessage(async (msg) => {
          if (senderSocketRef.current !== socket) return;

          if (msg.type === 'room:created' && typeof msg.roomCode === 'string') {
            if (autoTargetActive && pairClientRef.current?.isPeerOnline) {
              const notice: IncomingTransferNotice = {
                roomCode: msg.roomCode,
                roomKey: rawBase64,
                fromName: myDeviceNameRef.current,
                fileCount: activeFiles.length,
                totalBytes,
                previewName: activeFiles[0].name,
                sentAt: Date.now(),
              };
              const pushed = await pairClientRef.current.sendEncrypted({
                kind: 'incoming:transfer',
                notice,
              });
              if (!pushed) {
                // Gracefully reveal QR if push failed
                setSentViaPairedAuto(false);
              }
            }
            return;
          }

          if (msg.type === 'room:presence' && Array.isArray(msg.peers)) {
            setConnectedPeers(msg.peers as PeerInfo[]);
            return;
          }

          if (msg.type === 'peer:joined' && msg.peer) {
            const joined = msg.peer as PeerInfo;
            if (joined.role !== 'receiver') return;

            setSenderStatus((prev) => (prev === 'waiting' ? 'connected' : prev));

            const iceServers = await iceServersPromise;
            if (senderSocketRef.current !== socket) return;
            const link = new PeerLink({
              socket,
              remotePeerId: joined.id,
              initiator: true,
              iceServers,
              p2pTimeoutMs: 15_000,
              onTransportChange: (mode) => setSenderTransport(mode),
              onRouteChange: (kind, activeChannels) => {
                setSenderRoute(kind);
                setSenderChannels(activeChannels);
              },
              onBinaryFrame: () => {},
              onPeerClose: () => {
                if (
                  senderSendingRef.current &&
                  senderManifestRef.current &&
                  senderManifestRef.current.totalBytes > 50 * 1024 * 1024
                ) {
                  senderCancelRef.current = true;
                  setSenderError(
                    'Direct P2P connection dropped before the transfer finished. Keep both screens awake on the same Wi-Fi/hotspot and retry.'
                  );
                  setSenderStatus('error');
                }
              },
            });
            senderPeerLinksRef.current.set(joined.id, link);
            await link.start();

            if (senderEncryptedManifestRef.current) {
              socket.sendJson({
                type: 'control',
                targetId: joined.id,
                payload: {
                  kind: 'manifest',
                  envelope: senderEncryptedManifestRef.current,
                  passphraseProtected: Boolean(senderSaltRef.current),
                  salt: senderSaltRef.current ?? null,
                },
              });
            }

            if (pendingStartPeerIdRef.current === joined.id) {
              pendingStartPeerIdRef.current = null;
              void sendFilesToPeer(joined.id);
            }
            return;
          }

          if (msg.type === 'peer:left' && typeof msg.peerId === 'string') {
            const existing = senderPeerLinksRef.current.get(msg.peerId);
            if (existing && existing.isDataChannelOpen && senderSendingRef.current) return;
            if (existing) {
              existing.close();
              senderPeerLinksRef.current.delete(msg.peerId);
            }
            if (senderPeerLinksRef.current.size === 0 && senderStatusRef.current === 'connected') {
              setSenderStatus('waiting');
              setSenderTransport('disconnected');
            }
            return;
          }

          if (msg.type === 'signal' && typeof msg.fromId === 'string' && msg.payload) {
            const link = senderPeerLinksRef.current.get(msg.fromId);
            if (link) await link.handleSignal(msg.payload as Record<string, unknown>);
            return;
          }

          if (msg.type === 'control' && typeof msg.fromId === 'string' && msg.payload) {
            const payload = msg.payload as Record<string, unknown>;
            if (
              payload.kind === 'key:request' &&
              payload.publicKeyJwk &&
              senderEcdhRef.current &&
              senderRawKeyRef.current
            ) {
              try {
                const wrappedKey = await wrapRoomKeyWithEcdh(
                  senderRawKeyRef.current,
                  senderEcdhRef.current.keyPair.privateKey,
                  payload.publicKeyJwk as JsonWebKey
                );
                socket.sendJson({
                  type: 'control',
                  targetId: msg.fromId,
                  payload: {
                    kind: 'key:grant',
                    senderPublicKeyJwk: senderEcdhRef.current.publicKeyJwk,
                    wrappedKey,
                  },
                });
              } catch {
                // Ignore
              }
            } else if (payload.kind === 'request:manifest' && senderEncryptedManifestRef.current) {
              socket.sendJson({
                type: 'control',
                targetId: msg.fromId,
                payload: {
                  kind: 'manifest',
                  envelope: senderEncryptedManifestRef.current,
                  passphraseProtected: Boolean(senderSaltRef.current),
                  salt: senderSaltRef.current ?? null,
                },
              });
            } else if (payload.kind === 'request:start') {
              if (!senderPeerLinksRef.current.has(msg.fromId)) {
                pendingStartPeerIdRef.current = msg.fromId;
              } else {
                void sendFilesToPeer(msg.fromId);
              }
            } else if (
              payload.kind === 'chunk:nack' &&
              typeof payload.fileIndex === 'number' &&
              typeof payload.chunkIndex === 'number'
            ) {
              const cached = senderFrameCacheRef.current.get(
                `${payload.fileIndex}:${payload.chunkIndex}`
              );
              const link = senderPeerLinksRef.current.get(msg.fromId);
              if (cached && link) {
                void link.sendEncryptedFrame(cached).catch(() => {});
              }
            }
            return;
          }

          if (msg.type === 'error' && typeof msg.message === 'string') {
            setSenderError(msg.message);
            setSenderStatus('error');
          }
        });

        const connectedPeerId = await socket.connect();
        if (!connectedPeerId || senderSocketRef.current !== socket) return;
        socket.sendJson({
          type: 'room:create',
          roomCode: code,
          label: myDeviceNameRef.current,
        });
      } catch (err) {
        setSenderError(err instanceof Error ? err.message : 'Unable to start encrypted share.');
        setSenderStatus('error');
      }
    },
    [cleanupSender, passphrase, sendFilesToPeer, usePassphrase]
  );

  const handleAddFilesInstant = useCallback(
    async (items: QueuedFile[], autoSendNow = false) => {
      setGlobalDragging(false);
      if (items.length === 0) return;
      if (
        senderStatusRef.current === 'transferring' ||
        senderStatusRef.current === 'paused'
      ) {
        return;
      }

      if (autoSendNow) {
        senderFilesRef.current = items;
        setQueuedFiles(items);
        if (usePassphrase && passphrase.trim().length < 4) {
          setSenderError('Enter a passphrase (min 4 characters) to send.');
          return;
        }
        await handleStartShare(items);
        return;
      }

      if (senderStatusRef.current === 'completed' || senderStatusRef.current === 'error') {
        cleanupSender();
        setSenderStatus('idle');
        setSenderError(null);
        setRoomCode(null);
        setShareUrl(null);
        setSentViaPairedAuto(false);
        setSentViaOfflineInbox(false);
        senderFilesRef.current = items;
        setQueuedFiles(items);
        return;
      }

      setSenderError(null);
      setQueuedFiles((prev) => {
        const seen = new Set(
          prev.map((q) => `${q.name}|${q.size}|${q.file.lastModified}`)
        );
        const additions = items.filter(
          (item) => !seen.has(`${item.name}|${item.size}|${item.file.lastModified}`)
        );
        const merged = [...prev, ...additions];
        senderFilesRef.current = merged;
        return merged;
      });
    },
    [cleanupSender, handleStartShare, passphrase, usePassphrase]
  );

  handleAddFilesRef.current = handleAddFilesInstant;

  const handlePauseToggle = () => {
    if (senderStatus === 'transferring') {
      senderPausedRef.current = true;
      setSenderStatus('paused');
    } else if (senderStatus === 'paused') {
      senderPausedRef.current = false;
      setSenderStatus('transferring');
    }
  };

  const handleResetSender = useCallback(() => {
    cleanupSender();
    setSenderStatus('idle');
    setSenderError(null);
    setRoomCode(null);
    setShareUrl(null);
    setFingerprint(null);
    setConnectedPeers([]);
    setSenderTransport('disconnected');
    setSenderRoute('unknown');
    setSenderChannels(0);
    setSenderMetrics(EMPTY_METRICS);
    setQueuedFiles([]);
    setPassphrase('');
    setUsePassphrase(false);
    setSentViaPairedAuto(false);
    setSentViaOfflineInbox(false);
  }, [cleanupSender]);

  const finalizeReceivedFile = useCallback(async (fileIndex: number, expectedSha256?: string) => {
    const manifest = receiverManifestRef.current;
    const meta = manifest?.files.find((f) => f.index === fileIndex);
    if (!meta) return;

    const existingGapTimer = receiverGapTimerRef.current.get(fileIndex);
    if (existingGapTimer !== undefined) {
      window.clearTimeout(existingGapTimer);
      receiverGapTimerRef.current.delete(fileIndex);
    }

    let hasher = receiverHashersRef.current.get(fileIndex);
    if (!hasher) {
      hasher = new StreamingSha256();
      receiverHashersRef.current.set(fileIndex, hasher);
    }

    // Drain any remaining buffered chunks in sequence order before closing writers
    const pendingMap = receiverOutOfOrderRef.current.get(fileIndex);
    if (pendingMap && pendingMap.size > 0) {
      const sortedKeys = Array.from(pendingMap.keys()).sort((a, b) => a - b);
      const diskW = receiverDiskWritersRef.current.get(fileIndex);
      const opfsW = receiverOpfsWritersRef.current.get(fileIndex);
      for (const k of sortedKeys) {
        const chunk = pendingMap.get(k);
        if (!chunk) continue;
        hasher.update(chunk);
        if (diskW) {
          await diskW.write(chunk);
        } else if (opfsW) {
          await opfsW.write(chunk);
        } else {
          let entry = receiverCoalescedRef.current.get(fileIndex);
          if (!entry) {
            entry = { parts: [], bytes: 0, blobs: [] };
            receiverCoalescedRef.current.set(fileIndex, entry);
          }
          const partView =
            chunk.byteOffset === 0 &&
            chunk.byteLength === chunk.buffer.byteLength &&
            chunk.buffer instanceof ArrayBuffer
              ? (chunk as Uint8Array<ArrayBuffer>)
              : new Uint8Array(chunk);
          entry.parts.push(partView);
          entry.bytes += chunk.byteLength;
        }
      }
      pendingMap.clear();
    }
    receiverOutOfOrderRef.current.delete(fileIndex);
    receiverNextChunkRef.current.delete(fileIndex);

    const computedSha = hasher.digestHex();
    receiverHashersRef.current.delete(fileIndex);
    const effectiveExpected = expectedSha256 ?? receiverExpectedShaRef.current.get(fileIndex);
    receiverExpectedShaRef.current.delete(fileIndex);

    const hasValidExpected =
      typeof effectiveExpected === 'string' && /^[0-9a-f]{64}$/i.test(effectiveExpected);
    if (hasValidExpected && computedSha.toLowerCase() !== effectiveExpected.toLowerCase()) {
      const badDisk = receiverDiskWritersRef.current.get(fileIndex);
      if (badDisk) {
        receiverDiskWritersRef.current.delete(fileIndex);
        await badDisk.abort().catch(() => {});
      }
      const badOpfs = receiverOpfsWritersRef.current.get(fileIndex);
      if (badOpfs) {
        receiverOpfsWritersRef.current.delete(fileIndex);
        await badOpfs.abort().catch(() => {});
      }
      receiverCoalescedRef.current.delete(fileIndex);
      receiverChunksRef.current.delete(fileIndex);
      throw new Error(
        `SHA256_MISMATCH: Integrity check failed for "${sanitizeFilename(meta.name)}". The corrupted temporary file was discarded.`
      );
    }

    const isVerified = hasValidExpected
      ? computedSha.toLowerCase() === effectiveExpected.toLowerCase()
      : Boolean(computedSha);

    const writer = receiverDiskWritersRef.current.get(fileIndex);
    if (writer) {
      try {
        await writer.close();
      } catch {
        // Ignore
      }
      receiverDiskWritersRef.current.delete(fileIndex);
      setReceivedBlobs((prev) => [
        ...prev.filter((item) => item.fileIndex !== fileIndex),
        {
          fileIndex,
          name: meta.name,
          size: meta.size,
          type: meta.type,
          savedToDisk: true,
          sha256: computedSha,
          verified: isVerified,
        },
      ]);
      return;
    }

    const opfsWriter = receiverOpfsWritersRef.current.get(fileIndex);
    if (opfsWriter) {
      receiverOpfsWritersRef.current.delete(fileIndex);
      try {
        const diskFile = await opfsWriter.close();
        triggerBrowserDownload(diskFile, meta.name);
        setReceivedBlobs((prev) => [
          ...prev.filter((item) => item.fileIndex !== fileIndex),
          {
            fileIndex,
            name: meta.name,
            size: meta.size,
            type: meta.type,
            blob: diskFile,
            sha256: computedSha,
            verified: isVerified,
          },
        ]);
        window.setTimeout(() => {
          void opfsWriter.cleanup();
        }, 60_000);
        return;
      } catch {
        await opfsWriter.abort().catch(() => {});
      }
    }

    const coalesced = receiverCoalescedRef.current.get(fileIndex);
    if (coalesced) {
      receiverCoalescedRef.current.delete(fileIndex);
      if (coalesced.parts.length > 0) {
        coalesced.blobs.push(new Blob(coalesced.parts));
        coalesced.parts = [];
      }
      const blob = new Blob(coalesced.blobs, { type: meta.type || 'application/octet-stream' });
      triggerBrowserDownload(blob, meta.name);
      setReceivedBlobs((prev) => [
        ...prev.filter((item) => item.fileIndex !== fileIndex),
        {
          fileIndex,
          name: meta.name,
          size: meta.size,
          type: meta.type,
          blob,
          sha256: computedSha,
          verified: isVerified,
        },
      ]);
      return;
    }

    const chunks = receiverChunksRef.current.get(fileIndex) || [];
    receiverChunksRef.current.delete(fileIndex);
    const parts: BlobPart[] = chunks.map((chunk) =>
      chunk.byteOffset === 0 &&
      chunk.byteLength === chunk.buffer.byteLength &&
      chunk.buffer instanceof ArrayBuffer
        ? (chunk as Uint8Array<ArrayBuffer>)
        : new Uint8Array(chunk)
    );
    const blob = new Blob(parts, { type: meta.type || 'application/octet-stream' });
    triggerBrowserDownload(blob, meta.name);
    setReceivedBlobs((prev) => [
      ...prev.filter((item) => item.fileIndex !== fileIndex),
      {
        fileIndex,
        name: meta.name,
        size: meta.size,
        type: meta.type,
        blob,
        sha256: computedSha,
        verified: isVerified,
      },
    ]);
  }, []);

  const updateReceiverMetrics = useCallback(() => {
    const manifest = receiverManifestRef.current;
    if (!manifest) return;
    let totalReceived = 0;
    const filesProgress = manifest.files.map((file) => {
      const got = receiverBytesByFileRef.current.get(file.index) || 0;
      totalReceived += got;
      const status: 'pending' | 'active' | 'done' =
        got >= file.size && file.size > 0 ? 'done' : got > 0 ? 'active' : 'pending';
      return {
        fileIndex: file.index,
        name: file.name,
        size: file.size,
        bytesTransferred: got,
        status,
      };
    });

    const startedAt = receiverStartTimeRef.current ?? Date.now();
    const elapsedSec = Math.max(0.15, (Date.now() - startedAt) / 1000);
    const speed = totalReceived / elapsedSec;
    const remaining = Math.max(0, manifest.totalBytes - totalReceived);

    setReceiverMetrics({
      bytesTransferred: totalReceived,
      totalBytes: manifest.totalBytes,
      speedBytesPerSec: speed,
      etaSeconds: speed > 0 ? remaining / speed : null,
      startedAt,
      files: filesProgress,
    });
  }, []);

  const decryptAndApplyManifest = useCallback(async (key: CryptoKey, envelope: EncryptedEnvelope) => {
    const manifest = await decryptJson<TransferManifest>(key, envelope);
    receiverKeyRef.current = key;
    receiverManifestRef.current = manifest;
    setReceiveManifest(manifest);
    setReceiverError(null);
    setReceiverMetrics({
      bytesTransferred: 0,
      totalBytes: manifest.totalBytes,
      speedBytesPerSec: 0,
      etaSeconds: null,
      startedAt: null,
      files: manifest.files.map((f) => ({
        fileIndex: f.index,
        name: f.name,
        size: f.size,
        bytesTransferred: 0,
        status: 'pending',
      })),
    });
    setReceiverStatus('ready');
    if (receiverPreKeyFramesRef.current.length > 0) {
      const queued = receiverPreKeyFramesRef.current.splice(0, receiverPreKeyFramesRef.current.length);
      for (const bufferedFrame of queued) {
        processIncomingBinaryFrameRef.current(bufferedFrame);
      }
    }
  }, []);

  const connectReceiver = useCallback(
    async (rawCodeOverride?: string, rawKeyOverride?: string, autoStart = false) => {
      const parsed = parseIncomingInput(rawCodeOverride ?? codeInput);
      const room = parsed.code;
      const keyStr = (rawKeyOverride ?? (parsed.key || keyInput)).trim();

      if (room.length !== 6) {
        setReceiverError('Enter a valid 6-character transfer code.');
        setReceiverStatus('error');
        return;
      }

      cleanupReceiver();
      setReceiverError(null);
      setReceivedBlobs([]);
      setReceiveManifest(null);
      setActiveReceiveRoom(room);
      setReceiverStatus('connecting');
      setReceiverTransport('negotiating');
      setReceiverRoute('unknown');
      setReceiverChannels(0);
      receiverRoomKeyBase64Ref.current = keyStr;
      receiverAutoStartRef.current = autoStart;

      try {
        if (keyStr) {
          await importRoomKey(keyStr);
        } else {
          receiverEcdhRef.current = await generateEcdhKeyPair();
        }
        const iceServers = await fetchIceServers();
        const socket = new ShareSocketClient();
        receiverSocketRef.current = socket;

        socket.onMessage(async (msg) => {
          if (msg.type === 'room:joined') {
            if (typeof msg.senderId === 'string') {
              receiverSenderIdRef.current = msg.senderId;
              const link = new PeerLink({
                socket,
                remotePeerId: msg.senderId,
                initiator: false,
                iceServers,
                p2pTimeoutMs: 15_000,
                onTransportChange: (mode) => setReceiverTransport(mode),
                onRouteChange: (kind, activeChannels) => {
                  setReceiverRoute(kind);
                  setReceiverChannels(activeChannels);
                },
                onPeerClose: () => {
                  if (
                    receiverManifestRef.current &&
                    receiverStatusRef.current === 'receiving' &&
                    receiverManifestRef.current.totalBytes > 50 * 1024 * 1024
                  ) {
                    setReceiverError(
                      'Direct P2P connection dropped before the transfer finished. Keep both screens awake on the same Wi-Fi/hotspot and retry.'
                    );
                    setReceiverStatus('error');
                  }
                },
                onBinaryFrame: (frame) => {
                  const sendChunkNack = (targetFileIndex: number, targetChunkIndex: number): boolean => {
                    const nackKey = `${targetFileIndex}:${targetChunkIndex}`;
                    const count = receiverNackCountRef.current.get(nackKey) ?? 0;
                    if (count >= 5) return false;
                    const senderId = receiverSenderIdRef.current;
                    if (!senderId) return false;
                    receiverNackCountRef.current.set(nackKey, count + 1);
                    socket.sendJson({
                      type: 'control',
                      targetId: senderId,
                      payload: {
                        kind: 'chunk:nack',
                        fileIndex: targetFileIndex,
                        chunkIndex: targetChunkIndex,
                      },
                    });
                    return true;
                  };

                  const processFrame = (incoming: Uint8Array) => {
                    const activeKey = receiverKeyRef.current;
                    if (!activeKey) {
                      if (receiverPreKeyFramesRef.current.length < 64) {
                        receiverPreKeyFramesRef.current.push(incoming);
                      }
                      return;
                    }
                    receiverDecryptQueueRef.current = receiverDecryptQueueRef.current
                      .then(async () => {
                        let decoded: { fileIndex: number; chunkIndex: number; plaintext: Uint8Array };
                        try {
                          decoded = await decryptChunkFrame(activeKey, incoming);
                        } catch {
                          if (incoming.byteLength >= 8) {
                            const hdr = new DataView(incoming.buffer, incoming.byteOffset, 8);
                            const errFileIdx = hdr.getUint32(0, false);
                            const errChunkIdx = hdr.getUint32(4, false);
                            if (sendChunkNack(errFileIdx, errChunkIdx)) {
                              return;
                            }
                          }
                          throw new Error('CRYPTO_ERROR');
                        }
                        const { fileIndex, chunkIndex, plaintext } = decoded;
                        let expected = receiverNextChunkRef.current.get(fileIndex) ?? 0;
                        if (chunkIndex < expected) return;

                        let pendingMap = receiverOutOfOrderRef.current.get(fileIndex);
                        if (!pendingMap) {
                          pendingMap = new Map<number, Uint8Array>();
                          receiverOutOfOrderRef.current.set(fileIndex, pendingMap);
                        }
                        pendingMap.set(chunkIndex, plaintext);

                        let hasher = receiverHashersRef.current.get(fileIndex);
                        if (!hasher) {
                          hasher = new StreamingSha256();
                          receiverHashersRef.current.set(fileIndex, hasher);
                        }

                        const writer = receiverDiskWritersRef.current.get(fileIndex);
                        const opfsWriter = receiverOpfsWritersRef.current.get(fileIndex);
                        let bytesAdded = 0;

                        while (pendingMap.has(expected)) {
                          const orderedChunk = pendingMap.get(expected)!;
                          pendingMap.delete(expected);
                          expected += 1;
                          hasher.update(orderedChunk);

                          if (writer) {
                            await writer.write(orderedChunk);
                          } else if (opfsWriter) {
                            await opfsWriter.write(orderedChunk);
                          } else {
                            let entry = receiverCoalescedRef.current.get(fileIndex);
                            if (!entry) {
                              entry = { parts: [], bytes: 0, blobs: [] };
                              receiverCoalescedRef.current.set(fileIndex, entry);
                            }
                            const partView =
                              orderedChunk.byteOffset === 0 &&
                              orderedChunk.byteLength === orderedChunk.buffer.byteLength &&
                              orderedChunk.buffer instanceof ArrayBuffer
                                ? (orderedChunk as Uint8Array<ArrayBuffer>)
                                : new Uint8Array(orderedChunk);
                            entry.parts.push(partView);
                            entry.bytes += orderedChunk.byteLength;
                            if (entry.bytes >= 8 * 1024 * 1024) {
                              entry.blobs.push(new Blob(entry.parts));
                              entry.parts = [];
                              entry.bytes = 0;
                            }
                          }
                          bytesAdded += orderedChunk.byteLength;
                        }

                        receiverNextChunkRef.current.set(fileIndex, expected);

                        const prevGapTimer = receiverGapTimerRef.current.get(fileIndex);
                        if (pendingMap.size === 0) {
                          if (prevGapTimer !== undefined) {
                            window.clearTimeout(prevGapTimer);
                            receiverGapTimerRef.current.delete(fileIndex);
                          }
                        } else if (prevGapTimer === undefined) {
                          const missingIdx = expected;
                          const timerId = window.setTimeout(() => {
                            receiverGapTimerRef.current.delete(fileIndex);
                            const currentExpected = receiverNextChunkRef.current.get(fileIndex) ?? 0;
                            const currentPending = receiverOutOfOrderRef.current.get(fileIndex);
                            if (
                              currentPending &&
                              currentPending.size > 0 &&
                              currentExpected === missingIdx
                            ) {
                              sendChunkNack(fileIndex, missingIdx);
                            }
                          }, 2500);
                          receiverGapTimerRef.current.set(fileIndex, timerId);
                        }

                        if (bytesAdded === 0) return;

                        const prevBytes = receiverBytesByFileRef.current.get(fileIndex) || 0;
                        const nextBytes = prevBytes + bytesAdded;
                        receiverBytesByFileRef.current.set(fileIndex, nextBytes);

                        const meta = receiverManifestRef.current?.files.find((f) => f.index === fileIndex);
                        const isFinished = Boolean(
                          meta && receiverPendingFilesRef.current.has(fileIndex) && nextBytes >= meta.size
                        );

                        const nowTick = Date.now();
                        if (isFinished || nowTick - receiverLastUiTickRef.current >= 80) {
                          receiverLastUiTickRef.current = nowTick;
                          updateReceiverMetrics();
                        }

                        if (isFinished && meta) {
                          receiverPendingFilesRef.current.delete(fileIndex);
                          await finalizeReceivedFile(
                            fileIndex,
                            receiverExpectedShaRef.current.get(fileIndex)
                          );
                          updateReceiverMetrics();
                        }
                      })
                      .catch((err) => {
                        if (err instanceof Error && err.message.startsWith('SHA256_MISMATCH:')) {
                          setReceiverError(err.message.replace(/^SHA256_MISMATCH:\s*/, ''));
                        } else if (err instanceof Error && err.message === 'CRYPTO_ERROR') {
                          setReceiverError('Integrity check failed while decrypting an incoming chunk.');
                        } else if (err instanceof Error && err.name === 'QuotaExceededError') {
                          setReceiverError(
                            'Not enough browser storage space to save this large file.'
                          );
                        } else {
                          setReceiverError(
                            err instanceof Error && err.message
                              ? `Could not write file data: ${err.message}`
                              : 'Could not save incoming file data on this device.'
                          );
                        }
                        setReceiverStatus('error');
                      });
                  };
                  processIncomingBinaryFrameRef.current = processFrame;
                  processFrame(frame);
                },
              });
              receiverLinkRef.current = link;
              await link.start();

              if (receiverEcdhRef.current && !receiverRoomKeyBase64Ref.current) {
                socket.sendJson({
                  type: 'control',
                  targetId: msg.senderId,
                  payload: {
                    kind: 'key:request',
                    publicKeyJwk: receiverEcdhRef.current.publicKeyJwk,
                  },
                });
              }

              socket.sendJson({
                type: 'control',
                targetId: msg.senderId,
                payload: { kind: 'request:manifest' },
              });
            }
            return;
          }

          if (msg.type === 'signal' && msg.payload && receiverLinkRef.current) {
            await receiverLinkRef.current.handleSignal(msg.payload as Record<string, unknown>);
            return;
          }

          if (msg.type === 'control' && msg.payload) {
            const payload = msg.payload as Record<string, unknown>;

            const triggerAutoStartIfNeeded = async () => {
              if (!receiverAutoStartRef.current) return;
              receiverAutoStartRef.current = false;
              const senderId = receiverSenderIdRef.current;
              const activeManifest = receiverManifestRef.current;
              if (!senderId || !activeManifest || receiverStreamDiskRef.current) return;
              receiverGapTimerRef.current.forEach((timerId) => window.clearTimeout(timerId));
              receiverGapTimerRef.current.clear();
              receiverNackCountRef.current.clear();
              receiverHashersRef.current.clear();
              receiverExpectedShaRef.current.clear();
              receiverChunksRef.current.clear();
              receiverNextChunkRef.current.clear();
              receiverOutOfOrderRef.current.clear();
              receiverCoalescedRef.current.clear();
              receiverBytesByFileRef.current.clear();
              receiverDiskWritersRef.current.clear();
              receiverOpfsWritersRef.current.clear();
              receiverLastUiTickRef.current = 0;
              receiverHistoryLoggedRef.current = false;

              for (const f of activeManifest.files) {
                const androidWriter = openAndroidDiskWriter(
                  sanitizeFilename(f.name),
                  f.type || 'application/octet-stream'
                );
                if (androidWriter) {
                  receiverDiskWritersRef.current.set(f.index, androidWriter);
                }
              }

              const availableBytes = await getAvailableStorageBytes();
              const canUseOpfs =
                availableBytes === null || availableBytes > activeManifest.totalBytes * 1.05;
              if (canUseOpfs) {
                for (const f of activeManifest.files) {
                  if (receiverDiskWritersRef.current.has(f.index)) continue;
                  const opfsWriter = await openOpfsWriter(sanitizeFilename(f.name));
                  if (opfsWriter) {
                    receiverOpfsWritersRef.current.set(f.index, opfsWriter);
                  }
                }
              }

              receiverStartTimeRef.current = Date.now();
              setReceiverError(null);
              setReceiverStatus('receiving');
              socket.sendJson({
                type: 'control',
                targetId: senderId,
                payload: { kind: 'request:start' },
              });
            };

            if (
              payload.kind === 'key:grant' &&
              payload.senderPublicKeyJwk &&
              payload.wrappedKey &&
              receiverEcdhRef.current
            ) {
              try {
                const unwrapped = await unwrapRoomKeyWithEcdh(
                  payload.wrappedKey as EncryptedEnvelope,
                  receiverEcdhRef.current.keyPair.privateKey,
                  payload.senderPublicKeyJwk as JsonWebKey
                );
                receiverRoomKeyBase64Ref.current = unwrapped;
                setKeyInput(unwrapped);

                const envelope = receiverEncryptedManifestRef.current;
                if (envelope && !envelope.salt) {
                  const imported = await importRoomKey(unwrapped);
                  await decryptAndApplyManifest(imported, envelope);
                  await triggerAutoStartIfNeeded();
                } else if (envelope && envelope.salt) {
                  setReceiverStatus('awaiting-passphrase');
                }
              } catch {
                setReceiverError('Could not complete secure pairing with the sender.');
                setReceiverStatus('error');
              }
              return;
            }

            if (payload.kind === 'manifest' && payload.envelope) {
              const envelope = payload.envelope as EncryptedEnvelope;
              receiverEncryptedManifestRef.current = envelope;

              if (payload.passphraseProtected || envelope.salt) {
                if (receiverRoomKeyBase64Ref.current) setReceiverStatus('awaiting-passphrase');
                return;
              }
              if (!receiverRoomKeyBase64Ref.current) return;

              try {
                const imported = await importRoomKey(receiverRoomKeyBase64Ref.current);
                await decryptAndApplyManifest(imported, envelope);
                await triggerAutoStartIfNeeded();
              } catch {
                setReceiverError('Decryption key does not match this transfer.');
                setReceiverStatus('error');
              }
              return;
            }

            if (payload.kind === 'file:done' && typeof payload.fileIndex === 'number') {
              const targetIdx = payload.fileIndex;
              const expectedSha =
                typeof payload.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(payload.sha256)
                  ? payload.sha256.toLowerCase()
                  : undefined;
              if (expectedSha) {
                receiverExpectedShaRef.current.set(targetIdx, expectedSha);
              }
              receiverDecryptQueueRef.current = receiverDecryptQueueRef.current
                .then(async () => {
                  const meta = receiverManifestRef.current?.files.find((f) => f.index === targetIdx);
                  const got = receiverBytesByFileRef.current.get(targetIdx) || 0;
                  if (meta && got < meta.size) {
                    receiverPendingFilesRef.current.add(targetIdx);
                    return;
                  }
                  await finalizeReceivedFile(targetIdx, expectedSha);
                  updateReceiverMetrics();
                })
                .catch((err) => {
                  setReceiverError(
                    err instanceof Error
                      ? err.message.replace(/^SHA256_MISMATCH:\s*/, '')
                      : 'Integrity verification failed.'
                  );
                  setReceiverStatus('error');
                });
              return;
            }

            if (payload.kind === 'transfer:complete') {
              receiverDecryptQueueRef.current = receiverDecryptQueueRef.current
                .then(async () => {
                  const manifest = receiverManifestRef.current;
                  if (manifest) {
                    for (const pendingIdx of Array.from(receiverPendingFilesRef.current)) {
                      receiverPendingFilesRef.current.delete(pendingIdx);
                      await finalizeReceivedFile(
                        pendingIdx,
                        receiverExpectedShaRef.current.get(pendingIdx)
                      );
                    }
                  }
                  if (receiverStatusRef.current === 'error') return;
                  updateReceiverMetrics();
                  setReceiverStatus('completed');

                  if (manifest && !receiverHistoryLoggedRef.current) {
                    receiverHistoryLoggedRef.current = true;
                    const startedAt = receiverStartTimeRef.current ?? Date.now();
                    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
                    setHistory(
                      appendTransferHistory({
                        id: crypto.randomUUID(),
                        direction: 'received',
                        roomCode: receiverRoomCodeRef.current || '',
                        fileNames: manifest.files.map((f) => f.name),
                        fileCount: manifest.files.length,
                        totalBytes: manifest.totalBytes,
                        transport: receiverTransportRef.current === 'p2p' ? 'p2p' : 'relay',
                        passphraseProtected: manifest.passphraseProtected,
                        fingerprint: manifest.fingerprint,
                        avgSpeedBytesPerSec: manifest.totalBytes / elapsedSec,
                        timestamp: Date.now(),
                      })
                    );
                  }
                })
                .catch((err) => {
                  setReceiverError(
                    err instanceof Error
                      ? err.message.replace(/^SHA256_MISMATCH:\s*/, '')
                      : 'Integrity verification failed.'
                  );
                  setReceiverStatus('error');
                });
              return;
            }
          }

          if (msg.type === 'peer:left' && msg.role === 'sender') {
            if (
              receiverLinkRef.current?.isDataChannelOpen &&
              receiverStatusRef.current === 'receiving'
            ) {
              return;
            }
            if (receiverManifestRef.current && receiverStatusRef.current !== 'completed') {
              setReceiverError('The sender disconnected before the transfer finished.');
              setReceiverStatus('error');
            }
            return;
          }

          if (msg.type === 'error' && typeof msg.message === 'string') {
            setReceiverError(msg.message);
            setReceiverStatus('error');
          }
        });

        const connectedPeerId = await socket.connect();
        if (!connectedPeerId || receiverSocketRef.current !== socket) return;
        socket.sendJson({
          type: 'room:join',
          roomCode: room,
          label: myDeviceNameRef.current,
        });
      } catch (err) {
        setReceiverError(err instanceof Error ? err.message : 'Unable to connect to this transfer.');
        setReceiverStatus('error');
      }
    },
    [
      cleanupReceiver,
      codeInput,
      decryptAndApplyManifest,
      finalizeReceivedFile,
      keyInput,
      updateReceiverMetrics,
    ]
  );

  connectReceiverRef.current = connectReceiver;

  // Handle incoming URLs: ?pair=CODE#pk=..., ?room=CODE#k=..., and PWA Share Target ?shared=1
  const autoJoinedRef = useRef(false);
  useEffect(() => {
    if (autoJoinedRef.current) return;
    const params = new URLSearchParams(window.location.search);

    if (params.get('pair')) {
      const pairing = parsePairingUrl(window.location.href);
      if (pairing) {
        autoJoinedRef.current = true;
        window.history.replaceState({}, '', window.location.pathname);
        void completeGuestPairing(pairing);
        return;
      }
    }

    if (params.get('shared') === '1') {
      autoJoinedRef.current = true;
      window.history.replaceState({}, '', window.location.pathname);
      setActiveTab('send');
      void consumePendingSharedFiles().then(async (files) => {
        if (files.length === 0) return;
        // Wait briefly for saved pairing presence to come online before choosing auto-send vs QR
        if (pairedDeviceRef.current && pairedPresenceRef.current === 'connecting') {
          const started = Date.now();
          while (pairedPresenceRef.current === 'connecting' && Date.now() - started < 3500) {
            await new Promise((r) => window.setTimeout(r, 150));
          }
        }
        void handleAddFilesRef.current(filesToQueuedItems(files), true);
      });
      return;
    }

    const roomParam = normalizeRoomCode(params.get('room') || '');
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const keyParam = hashParams.get('k') || '';
    if (roomParam.length === 6) {
      autoJoinedRef.current = true;
      setActiveTab('receive');
      setCodeInput(roomParam);
      if (keyParam) {
        setKeyInput(keyParam);
        void connectReceiver(roomParam, keyParam, true);
      }
    }
  }, [completeGuestPairing, connectReceiver]);

  const handleSubmitPassphrase = async (passphraseAttempt: string) => {
    const envelope = receiverEncryptedManifestRef.current;
    if (!envelope || !envelope.salt) {
      setReceiverError('Missing encryption salt for this transfer.');
      return;
    }
    try {
      const saltBytes = base64UrlToBytes(envelope.salt);
      const derivedKey = await derivePassphraseKey(
        receiverRoomKeyBase64Ref.current,
        passphraseAttempt,
        saltBytes
      );
      await decryptAndApplyManifest(derivedKey, envelope);
    } catch {
      setReceiverError('Incorrect passphrase. Please try again.');
    }
  };

  const handleStartDownload = async () => {
    const manifest = receiverManifestRef.current;
    const socket = receiverSocketRef.current;
    const senderId = receiverSenderIdRef.current;
    if (!manifest || !socket || !senderId) return;

    receiverGapTimerRef.current.forEach((timerId) => window.clearTimeout(timerId));
    receiverGapTimerRef.current.clear();
    receiverNackCountRef.current.clear();
    receiverHashersRef.current.clear();
    receiverExpectedShaRef.current.clear();
    receiverChunksRef.current.clear();
    receiverNextChunkRef.current.clear();
    receiverOutOfOrderRef.current.clear();
    receiverCoalescedRef.current.clear();
    receiverBytesByFileRef.current.clear();
    receiverDiskWritersRef.current.clear();
    receiverOpfsWritersRef.current.clear();
    receiverLastUiTickRef.current = 0;
    receiverHistoryLoggedRef.current = false;

    for (const f of manifest.files) {
      const androidWriter = openAndroidDiskWriter(
        sanitizeFilename(f.name),
        f.type || 'application/octet-stream'
      );
      if (androidWriter) {
        receiverDiskWritersRef.current.set(f.index, androidWriter);
      }
    }

    if (
      receiverStreamDiskRef.current &&
      manifest.files.length === 1 &&
      !receiverDiskWritersRef.current.has(manifest.files[0].index)
    ) {
      const writer = await openDiskWriter(sanitizeFilename(manifest.files[0].name));
      if (writer) {
        receiverDiskWritersRef.current.set(manifest.files[0].index, writer);
      }
    }

    const availableBytes = await getAvailableStorageBytes();
    const canUseOpfs = availableBytes === null || availableBytes > manifest.totalBytes * 1.05;
    if (canUseOpfs) {
      for (const f of manifest.files) {
        if (receiverDiskWritersRef.current.has(f.index)) continue;
        const opfsWriter = await openOpfsWriter(sanitizeFilename(f.name));
        if (opfsWriter) {
          receiverOpfsWritersRef.current.set(f.index, opfsWriter);
        }
      }
    }

    receiverStartTimeRef.current = Date.now();
    setReceiverError(null);
    setReceiverStatus('receiving');

    socket.sendJson({
      type: 'control',
      targetId: senderId,
      payload: { kind: 'request:start' },
    });
  };

  const handleDisconnectReceiver = useCallback(() => {
    cleanupReceiver();
    setReceiverStatus('idle');
    setReceiverError(null);
    setActiveReceiveRoom(null);
    setReceiveManifest(null);
    setReceivedBlobs([]);
    setReceiverMetrics(EMPTY_METRICS);
    setReceiverTransport('disconnected');
    setReceiverRoute('unknown');
    setReceiverChannels(0);
    setCodeInput('');
    setKeyInput('');
    if (window.location.search || window.location.hash) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [cleanupReceiver]);

  const handleScannedQr = useCallback(
    (decodedText: string): boolean => {
      const trimmed = decodedText.trim();
      if (!trimmed) return false;

      // Persistent pairing QR (?pair=CODE#pk=...)
      if (trimmed.includes('pair=')) {
        const pairing = parsePairingUrl(trimmed);
        if (pairing) {
          void completeGuestPairing(pairing);
          return true;
        }
      }

      // One-time file transfer URL (?room=CODE#k=...) or 6-character code
      try {
        const url = new URL(trimmed);
        const roomParam = normalizeRoomCode(url.searchParams.get('room') || '');
        const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
        const keyParam = hashParams.get('k') || '';
        if (roomParam.length === 6) {
          setCodeInput(roomParam);
          setKeyInput(keyParam);
          setActiveTab('receive');
          void connectReceiver(roomParam, keyParam, true);
          return true;
        }
      } catch {
        // Fall through to code parsing
      }

      const parsed = parseIncomingInput(trimmed);
      if (parsed.code.length === 6) {
        setCodeInput(parsed.code);
        setKeyInput(parsed.key || '');
        setActiveTab('receive');
        void connectReceiver(parsed.code, parsed.key || '', true);
        return true;
      }

      return false;
    },
    [completeGuestPairing, connectReceiver]
  );

  const handleOpenCopySend = useCallback(() => {
    setCopySendOpen(true);
    setUnreadTextCount(0);
  }, []);

  const handleSendSharedText = useCallback(async (rawText: string): Promise<boolean> => {
    const client = pairClientRef.current;
    const paired = pairedDeviceRef.current;
    if (!client || !paired) return false;
    const sent = await client.sendTextToPairedDevice(
      rawText,
      client.onlineRemotePeerId || paired.remoteDeviceId,
      paired.remoteName
    );
    if (!sent) return false;
    setSharedTexts(appendSharedText(sent));
    return true;
  }, []);

  // Play subtle completion chime & send background / lock-screen notification
  useEffect(() => {
    const prev = prevSenderStatusRef.current;
    prevSenderStatusRef.current = senderStatus;
    if (prev !== 'completed' && senderStatus === 'completed') {
      if (soundEnabledRef.current) {
        playTransferCompleteSound();
      }
      sendTransferNotification(
        'SharePro transfer complete',
        'Your files finished sending securely.'
      );
    }
  }, [senderStatus]);

  useEffect(() => {
    const prev = prevReceiverStatusRef.current;
    prevReceiverStatusRef.current = receiverStatus;
    if (prev !== 'completed' && receiverStatus === 'completed') {
      if (soundEnabledRef.current) {
        playTransferCompleteSound();
      }
      const firstName = receivedBlobs[0]?.name || receiveManifest?.files[0]?.name || 'Your files';
      const totalFiles = receivedBlobs.length || receiveManifest?.files.length || 1;
      const body =
        totalFiles === 1
          ? `${firstName} has been received on your device.`
          : `${totalFiles} files (${firstName} and more) have been received.`;
      sendTransferNotification('File received — SharePro', body);
    }
  }, [receiverStatus, receivedBlobs, receiveManifest]);

  return (
    <div className="min-h-[100dvh] flex flex-col bg-[#C1CAD2] text-[#1E293B] transition-colors duration-200">
      <GlobalDropOverlay visible={globalDragging} />

      <Header
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenCopySend={handleOpenCopySend}
        unreadTextCount={unreadTextCount}
        soundEnabled={soundEnabled}
        onToggleSound={handleToggleSound}
      />

      <main className="flex-1 w-full mx-auto max-w-5xl px-3 sm:px-6 lg:px-8 pt-4 sm:pt-9 pb-24 md:pb-14">
        {pairNotice && (
          <div className="sharepro-paired-enter mx-auto w-full max-w-3xl mb-4 sm:mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-4 rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] px-4 py-3.5 sm:px-6 sm:py-4 text-sm font-medium text-[#334155] shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
            <span className="leading-relaxed">{pairNotice}</span>
            <button
              type="button"
              onClick={() => setPairNotice(null)}
              className="self-end sm:self-auto min-h-[42px] px-3.5 py-1.5 rounded-lg text-sm font-semibold text-[#334155] hover:bg-[#DFE6EC] hover:text-[#0F172A] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {(activeTab === 'send' || activeTab === 'receive') && pairedDevice && (
          <PairedDeviceBar
            pairedDevice={pairedDevice}
            presence={pairedPresence}
            myDeviceName={myDeviceName}
            onRenameMyDevice={handleRenameMyDevice}
            onDisconnect={() => void handleDisconnectPairedDevice()}
          />
        )}

        {(activeTab === 'send' || activeTab === 'receive') &&
          pairedDevice &&
          offlineInboxItems.length > 0 && (
            <OfflineInboxCard
              items={offlineInboxItems}
              downloadingId={downloadingInboxId}
              onDownloadOne={(item) => void handleDownloadInboxItem(item)}
              onDownloadAll={() => void handleDownloadAllInbox()}
              onDismissOne={(item) => void handleDismissInboxItem(item)}
            />
          )}

        {activeTab === 'send' && (
          <SendPanel
            queuedFiles={queuedFiles}
            onAddFiles={(items) => void handleAddFilesInstant(items)}
            onRemoveFile={(id) => setQueuedFiles((prev) => prev.filter((item) => item.id !== id))}
            onRemoveCategory={(category: FilePresetCategory) =>
              setQueuedFiles((prev) =>
                prev.filter((item) => getPresetCategory(item.type, item.name) !== category)
              )
            }
            onClearFiles={() => setQueuedFiles([])}
            passphrase={passphrase}
            usePassphrase={usePassphrase}
            onTogglePassphrase={setUsePassphrase}
            onChangePassphrase={setPassphrase}
            status={senderStatus}
            errorMessage={senderError}
            roomCode={roomCode}
            shareUrl={shareUrl}
            fingerprint={fingerprint}
            transportMode={senderTransport}
            routeKind={senderRoute}
            activeChannels={senderChannels}
            wakeLockActive={wakeLockActive && senderStatus === 'transferring'}
            connectedPeers={connectedPeers}
            metrics={senderMetrics}
            onStartShare={() => void handleStartShare()}
            onPauseToggle={handlePauseToggle}
            onCancelShare={handleResetSender}
            onResetSession={handleResetSender}
            onOpenPairing={() => setActiveTab('receive')}
            pairedDevice={pairedDevice}
            pairedPresence={pairedPresence}
            sentViaPairedAuto={sentViaPairedAuto}
            sentViaOfflineInbox={sentViaOfflineInbox}
            turboModeEnabled={turboModeEnabled}
            onSetTurboMode={handleSetTurboMode}
          />
        )}

        {activeTab === 'receive' && (
          <ReceivePanel
            codeInput={codeInput}
            keyInput={keyInput}
            onChangeCodeInput={(val) => {
              const parsed = parseIncomingInput(val);
              if (val.includes('room=') || val.includes('#k=')) {
                setCodeInput(parsed.code || val);
                if (parsed.key) setKeyInput(parsed.key);
              } else {
                setCodeInput(val);
              }
            }}
            onChangeKeyInput={setKeyInput}
            status={receiverStatus}
            errorMessage={receiverError}
            activeRoomCode={activeReceiveRoom}
            manifest={receiveManifest}
            transportMode={receiverTransport}
            routeKind={receiverRoute}
            activeChannels={receiverChannels}
            wakeLockActive={wakeLockActive && receiverStatus === 'receiving'}
            metrics={receiverMetrics}
            receivedBlobs={receivedBlobs}
            streamToDiskEnabled={streamToDiskEnabled}
            onToggleStreamToDisk={setStreamToDiskEnabled}
            onConnect={() => void connectReceiver(undefined, undefined, true)}
            onSubmitPassphrase={handleSubmitPassphrase}
            onStartDownload={handleStartDownload}
            onDisconnect={handleDisconnectReceiver}
            onSaveBlob={(item) => {
              if (item.blob) triggerBrowserDownload(item.blob, item.name);
            }}
            pairQrStatus={pairQrStatus}
            pairQrCode={pairQrCode}
            pairQrUrl={pairQrUrl}
            pairQrError={pairQrError}
            myDeviceName={myDeviceName}
            onGeneratePairQr={() => void handleGeneratePairQr()}
            onStopPairQr={handleStopPairQr}
            onScannedQr={handleScannedQr}
            pairedDevice={pairedDevice}
            pairedPresence={pairedPresence}
          />
        )}

        {activeTab === 'history' && (
          <HistoryPanel
            history={history}
            onRemoveEntry={(id) => setHistory(removeHistoryEntry(id))}
            onClearAll={() => {
              clearTransferHistory();
              setHistory([]);
            }}
            onGoToSend={() => setActiveTab('send')}
          />
        )}

        {activeTab === 'security' && <SecurityPanel />}
      </main>

      <footer className="hidden md:block border-t border-[#9BA8B5]">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 sm:px-6 lg:px-8 py-4 text-xs text-[#4C5B6E]">
          <span>SharePro · End-to-end encrypted browser transfers</span>
          <span>{myDeviceName}</span>
        </div>
      </footer>

      <CopySendModal
        open={copySendOpen}
        onClose={() => setCopySendOpen(false)}
        pairedDevice={pairedDevice}
        pairedPresence={pairedPresence}
        connectedPeerCount={pairedPeerCount}
        texts={sharedTexts}
        onSendText={handleSendSharedText}
        onDeleteText={(id) => setSharedTexts(removeSharedText(id))}
        onClearTexts={() => {
          clearSharedTexts();
          setSharedTexts([]);
        }}
        onOpenPairing={() => setActiveTab('receive')}
      />
    </div>
  );
}
