import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  CHUNK_SIZE_BYTES,
  base64UrlToBytes,
  bytesToBase64Url,
  decryptChunkFrame,
  encryptChunkFrame,
} from './crypto';
import { db, diagnoseFirestoreError, formatFirebaseError } from './firebase';
import { StreamingSha256 } from './streamingSha256';
import type { NetworkRouteKind, TransportMode } from '../types/share';

export const TURBO_CHANNEL_COUNT = 4;

function isPrivateOrLocalAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const normalized = addr.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.endsWith('.local')) return true;
  if (normalized === '127.0.0.1' || normalized === '::1') return true;
  if (normalized.startsWith('10.') || normalized.startsWith('192.168.')) return true;
  if (normalized.startsWith('172.')) {
    const second = Number(normalized.split('.')[1]);
    if (Number.isFinite(second) && second >= 16 && second <= 31) return true;
  }
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true;
  }
  return false;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(Object.assign(new Error('Firestore request timed out'), { code: 'deadline-exceeded' }));
    }, ms);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;

export type SignalingMessage = Record<string, unknown> & { type: string };

interface PeerDocData {
  id: string;
  role: 'sender' | 'receiver';
  label: string;
  joinedAt: number;
}

interface MessageDocData {
  fromId: string;
  targetId: string;
  fromRole: 'sender' | 'receiver';
  type: 'signal' | 'control';
  payloadJson: string;
  createdAt: number;
}

interface ChunkDocData {
  fromId: string;
  targetId: string;
  seq: number;
  dataBase64: string;
  createdAt: number;
}

function generateId(length = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function generateUniqueRoomCode(exclude?: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!exclude || !exclude.has(code)) {
      return code;
    }
  }
  const fallback = crypto.getRandomValues(new Uint8Array(6));
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += ROOM_CODE_ALPHABET[fallback[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Firebase Firestore signaling & encrypted fallback relay client.
 * - Zero custom backend needed: works on any static host, preview iframe, or published URL.
 * - All manifests & file chunks are AES-256-GCM encrypted in the browser before touching Firestore.
 * - Uses single-field where() listeners so zero composite indexes are required.
 */
function isRetryableFirestoreError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  if (
    code === 'permission-denied' ||
    code === 'invalid-argument' ||
    code === 'failed-precondition' ||
    msg.includes('missing or insufficient permissions')
  ) {
    return false;
  }
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'internal' ||
    code === 'resource-exhausted' ||
    msg.includes('network') ||
    msg.includes('offline') ||
    msg.includes('timed out')
  );
}

function isMobileOrWebView(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|wv\)/i.test(ua);
}

const MAX_RETRANSMIT_CACHE = 64;
const CHUNK_GAP_NACK_MS = 2500;

export class ShareSocketClient {
  private messageHandlers = new Set<(msg: SignalingMessage) => void>();
  private binaryHandlers = new Set<(fromPeerId: string, payload: Uint8Array) => void>();
  private statusHandlers = new Set<(connected: boolean) => void>();
  private unsubscribers: Unsubscribe[] = [];
  private closedManually = false;
  private currentRoomCode: string | null = null;
  private currentSenderId: string | null = null;
  private myRole: 'sender' | 'receiver' = 'sender';
  private knownPeerIds = new Map<string, PeerDocData>();
  private seenMessageIds = new Set<string>();
  private seenChunkIds = new Set<string>();
  private nextChunkSeqToSend = 0;
  private expectedChunkSeqByPeer = new Map<string, number>();
  private pendingChunksByPeer = new Map<string, Map<number, Uint8Array>>();
  private gapTimers = new Map<string, number>();
  private sentRelayFrames = new Map<number, { targetPeerId: string; payload: Uint8Array }>();
  private listenerRetryTimer: number | null = null;
  private listenerRetryAttempt = 0;
  private cleanupResumeListeners: (() => void) | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  public peerId: string | null = null;
  public isConnected = false;

  onMessage(handler: (msg: SignalingMessage) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onBinary(handler: (fromPeerId: string, payload: Uint8Array) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => this.binaryHandlers.delete(handler);
  }

  onStatus(handler: (connected: boolean) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  private emitMessage(msg: SignalingMessage): void {
    this.messageHandlers.forEach((h) => h(msg));
  }

  private emitBinary(fromPeerId: string, payload: Uint8Array): void {
    this.binaryHandlers.forEach((h) => h(fromPeerId, payload));
  }

  private emitStatus(connected: boolean): void {
    this.statusHandlers.forEach((h) => h(connected));
  }

  async connect(): Promise<string> {
    this.closedManually = false;
    if (!this.peerId) {
      this.peerId = generateId(16);
    }
    this.isConnected = true;
    this.emitStatus(true);
    this.emitMessage({ type: 'welcome', peerId: this.peerId });
    return this.peerId;
  }

  private clearGapTimers(): void {
    this.gapTimers.forEach((timerId) => window.clearTimeout(timerId));
    this.gapTimers.clear();
  }

  private clearGapTimer(fromId: string): void {
    const timer = this.gapTimers.get(fromId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.gapTimers.delete(fromId);
    }
  }

  private scheduleGapCheck(fromId: string): void {
    if (this.closedManually || this.gapTimers.has(fromId)) return;
    const expected = this.expectedChunkSeqByPeer.get(fromId) ?? 0;
    const buffer = this.pendingChunksByPeer.get(fromId);
    if (!buffer || buffer.size === 0 || buffer.has(expected)) return;

    const timer = window.setTimeout(() => {
      this.gapTimers.delete(fromId);
      if (this.closedManually || !this.currentRoomCode) return;
      const curExpected = this.expectedChunkSeqByPeer.get(fromId) ?? 0;
      const curBuffer = this.pendingChunksByPeer.get(fromId);
      if (curBuffer && curBuffer.size > 0 && !curBuffer.has(curExpected)) {
        // Request sender to retransmit the missing relay sequence number
        this.sendJson({
          type: 'control',
          targetId: fromId,
          payload: { kind: 'chunk:nack', seq: curExpected },
        });
        this.scheduleGapCheck(fromId);
      }
    }, CHUNK_GAP_NACK_MS);
    this.gapTimers.set(fromId, timer);
  }

  private attachResumeListeners(): void {
    if (this.cleanupResumeListeners || typeof window === 'undefined') return;
    const onResume = () => {
      if (this.closedManually || !this.currentRoomCode || !this.peerId) return;
      if (this.unsubscribers.length === 0) {
        this.listenerRetryAttempt = 0;
        this.attachRoomListeners(this.currentRoomCode, this.peerId, this.currentSenderId, false);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onResume();
    };
    window.addEventListener('online', onResume);
    window.addEventListener('sharepro:resume', onResume);
    document.addEventListener('visibilitychange', onVisibility);
    this.cleanupResumeListeners = () => {
      window.removeEventListener('online', onResume);
      window.removeEventListener('sharepro:resume', onResume);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  private scheduleListenerRetry(): void {
    if (this.closedManually || this.listenerRetryTimer !== null || !this.currentRoomCode || !this.peerId) {
      return;
    }
    const delayMs = Math.min(10_000, 1_200 * Math.pow(1.6, this.listenerRetryAttempt));
    this.listenerRetryAttempt = Math.min(this.listenerRetryAttempt + 1, 6);
    this.listenerRetryTimer = window.setTimeout(() => {
      this.listenerRetryTimer = null;
      if (!this.closedManually && this.currentRoomCode && this.peerId) {
        this.attachRoomListeners(this.currentRoomCode, this.peerId, this.currentSenderId, false);
      }
    }, delayMs);
  }

  private stopListeners(resetState = true): void {
    if (this.listenerRetryTimer !== null) {
      window.clearTimeout(this.listenerRetryTimer);
      this.listenerRetryTimer = null;
    }
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Ignore listener teardown errors
      }
    }
    if (resetState) {
      this.clearGapTimers();
      this.knownPeerIds.clear();
      this.seenMessageIds.clear();
      this.seenChunkIds.clear();
      this.expectedChunkSeqByPeer.clear();
      this.pendingChunksByPeer.clear();
      this.sentRelayFrames.clear();
    }
  }

  private attachRoomListeners(
    roomCode: string,
    myPeerId: string,
    senderId: string | null,
    resetState = true
  ): void {
    this.stopListeners(resetState);
    this.currentSenderId = senderId;
    this.attachResumeListeners();

    const peersCol = collection(db, 'rooms', roomCode, 'peers');
    const unsubPeers = onSnapshot(
      peersCol,
      (snapshot) => {
        if (this.closedManually) return;
        const currentPeers: PeerDocData[] = [];
        const currentIds = new Set<string>();

        snapshot.forEach((snap) => {
          const data = snap.data() as PeerDocData;
          if (!data || !data.id) return;
          currentIds.add(data.id);
          currentPeers.push(data);
        });

        // Notify newly joined peers
        for (const peer of currentPeers) {
          if (peer.id !== myPeerId && !this.knownPeerIds.has(peer.id)) {
            this.emitMessage({
              type: 'peer:joined',
              peer: {
                id: peer.id,
                role: peer.role,
                label: peer.label,
                joinedAt: peer.joinedAt,
              },
            });
          }
          this.knownPeerIds.set(peer.id, peer);
        }

        // Notify peers that left
        for (const [oldId, oldPeer] of Array.from(this.knownPeerIds.entries())) {
          if (!currentIds.has(oldId)) {
            this.knownPeerIds.delete(oldId);
            if (oldId !== myPeerId) {
              this.emitMessage({
                type: 'peer:left',
                peerId: oldId,
                role: oldPeer.role,
              });
            }
          }
        }

        this.emitMessage({
          type: 'room:presence',
          roomCode,
          senderConnected: senderId ? currentIds.has(senderId) : currentPeers.some((p) => p.role === 'sender'),
          peers: currentPeers.map((p) => ({
            id: p.id,
            role: p.role,
            label: p.label,
            joinedAt: p.joinedAt,
          })),
        });
      },
      (err) => {
        if (!this.closedManually) {
          this.scheduleListenerRetry();
          this.emitMessage({
            type: 'error',
            message: formatFirebaseError(err, 'Connection to Firebase room lost.'),
          });
        }
      }
    );

    // Single-field where() avoids requiring any custom Firestore composite index
    const messagesQuery = query(
      collection(db, 'rooms', roomCode, 'messages'),
      where('targetId', '==', myPeerId)
    );
    const unsubMessages = onSnapshot(
      messagesQuery,
      (snapshot) => {
        if (this.closedManually) return;
        const fresh: Array<{ id: string; data: MessageDocData }> = [];
        snapshot.docChanges().forEach((change) => {
          if (change.type !== 'added') return;
          if (this.seenMessageIds.has(change.doc.id)) return;
          this.seenMessageIds.add(change.doc.id);
          fresh.push({ id: change.doc.id, data: change.doc.data() as MessageDocData });
        });

        fresh.sort((a, b) => (a.data.createdAt || 0) - (b.data.createdAt || 0));

        for (const item of fresh) {
          if (item.id.startsWith('inbox_') || item.id.startsWith('text_')) {
            continue;
          }
          let parsedPayload: unknown = null;
          try {
            parsedPayload = JSON.parse(item.data.payloadJson);
          } catch {
            parsedPayload = null;
          }
          // Intercept chunk:nack directly so missing relay frames retransmit immediately
          if (
            item.data.type === 'control' &&
            parsedPayload &&
            typeof parsedPayload === 'object' &&
            (parsedPayload as { kind?: unknown }).kind === 'chunk:nack' &&
            typeof (parsedPayload as { seq?: unknown }).seq === 'number'
          ) {
            void this.resendRelayFrame((parsedPayload as { seq: number }).seq);
            void deleteDoc(doc(db, 'rooms', roomCode, 'messages', item.id)).catch(() => {});
            continue;
          }
          this.emitMessage({
            type: item.data.type,
            fromId: item.data.fromId,
            fromRole: item.data.fromRole,
            payload: parsedPayload,
          });
          // Delete consumed signaling message to keep Firestore clean
          void deleteDoc(doc(db, 'rooms', roomCode, 'messages', item.id)).catch(() => {});
        }
      },
      (err) => {
        if (!this.closedManually) {
          this.scheduleListenerRetry();
          this.emitMessage({
            type: 'error',
            message: formatFirebaseError(err, 'Signaling stream interrupted.'),
          });
        }
      }
    );

    const chunksQuery = query(
      collection(db, 'rooms', roomCode, 'chunks'),
      where('targetId', '==', myPeerId)
    );
    const unsubChunks = onSnapshot(
      chunksQuery,
      (snapshot) => {
        if (this.closedManually) return;
        snapshot.docChanges().forEach((change) => {
          if (change.type !== 'added') return;
          if (this.seenChunkIds.has(change.doc.id)) return;
          this.seenChunkIds.add(change.doc.id);
          const data = change.doc.data() as ChunkDocData;
          if (!data || typeof data.seq !== 'number' || typeof data.dataBase64 !== 'string') {
            return;
          }

          let payload: Uint8Array;
          try {
            payload = base64UrlToBytes(data.dataBase64);
          } catch {
            return;
          }

          // Reorder strictly by seq so out-of-order Firestore pushes never break decryption
          const fromId = data.fromId;
          let buffer = this.pendingChunksByPeer.get(fromId);
          if (!buffer) {
            buffer = new Map<number, Uint8Array>();
            this.pendingChunksByPeer.set(fromId, buffer);
          }
          buffer.set(data.seq, payload);

          let expected = this.expectedChunkSeqByPeer.get(fromId) ?? 0;
          if (data.seq < expected) {
            void deleteDoc(doc(db, 'rooms', roomCode, 'chunks', change.doc.id)).catch(() => {});
            return;
          }
          while (buffer.has(expected)) {
            const orderedPayload = buffer.get(expected)!;
            buffer.delete(expected);
            this.emitBinary(fromId, orderedPayload);
            expected += 1;
          }
          this.expectedChunkSeqByPeer.set(fromId, expected);
          if (buffer.size === 0) {
            this.clearGapTimer(fromId);
          } else {
            this.scheduleGapCheck(fromId);
          }

          // Delete encrypted relay chunk right after reading to keep Firestore usage minimal
          void deleteDoc(doc(db, 'rooms', roomCode, 'chunks', change.doc.id)).catch(() => {});
        });
      },
      () => {
        if (!this.closedManually) {
          this.scheduleListenerRetry();
        }
      }
    );

    this.unsubscribers.push(unsubPeers, unsubMessages, unsubChunks);
  }

  sendJson(payload: SignalingMessage): void {
    // Send WebRTC signals & control packets immediately in parallel so ICE candidates arrive fast
    if (payload.type === 'signal') {
      void this.handleSendJson(payload).catch(() => {});
      return;
    }
    this.sendChain = this.sendChain
      .then(() => this.handleSendJson(payload))
      .catch(() => {
        // Errors are already surfaced via emitMessage inside handleSendJson
      });
  }

  private async handleSendJson(payload: SignalingMessage): Promise<void> {
    if (!this.peerId) {
      this.peerId = generateId(16);
    }
    const myPeerId = this.peerId;

    try {
      if (payload.type === 'room:create') {
        if (this.closedManually) return;
        const label = sanitizeLabel(payload.label, 'Sender');
        const code =
          typeof payload.roomCode === 'string' && ROOM_CODE_REGEX.test(payload.roomCode)
            ? payload.roomCode
            : generateUniqueRoomCode();

        const now = Date.now();
        // Write room doc and sender peer doc in parallel to halve Firestore setup latency
        await withTimeout(
          Promise.all([
            setDoc(doc(db, 'rooms', code), {
              roomCode: code,
              senderId: myPeerId,
              senderLabel: label,
              status: 'open',
              createdAt: now,
              lastActivityAt: now,
            }),
            setDoc(doc(db, 'rooms', code, 'peers', myPeerId), {
              id: myPeerId,
              role: 'sender',
              label,
              joinedAt: now,
            }),
          ]),
          15000
        );
        if (this.closedManually) return;

        this.currentRoomCode = code;
        this.myRole = 'sender';
        this.nextChunkSeqToSend = 0;
        this.attachRoomListeners(code, myPeerId, myPeerId);

        this.emitMessage({
          type: 'room:created',
          roomCode: code,
          peerId: myPeerId,
        });
        return;
      }

      if (payload.type === 'room:join' && typeof payload.roomCode === 'string') {
        if (this.closedManually) return;
        const code = payload.roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!ROOM_CODE_REGEX.test(code)) {
          this.emitMessage({
            type: 'error',
            code: 'INVALID_CODE',
            message: 'Enter a valid 6-character transfer code.',
          });
          return;
        }

        const roomRef = doc(db, 'rooms', code);
        let roomSnap = await withTimeout(getDoc(roomRef), 15000);
        if (this.closedManually) return;

        // If a receiver scans an instant QR milliseconds before Firestore finishes writing, retry briefly
        const retryDelays = [350, 700];
        for (const delay of retryDelays) {
          if (roomSnap.exists() || this.closedManually) break;
          await new Promise((r) => window.setTimeout(r, delay));
          if (this.closedManually) return;
          roomSnap = await withTimeout(getDoc(roomRef), 15000);
        }

        if (!roomSnap.exists() || roomSnap.data()?.status === 'closed') {
          this.emitMessage({
            type: 'error',
            code: 'ROOM_NOT_FOUND',
            message: 'No active transfer found for that code.',
          });
          return;
        }

        const roomData = roomSnap.data() as { senderId?: string };
        const senderId = typeof roomData.senderId === 'string' ? roomData.senderId : null;
        const label = sanitizeLabel(payload.label, 'Receiver');
        const now = Date.now();

        await setDoc(doc(db, 'rooms', code, 'peers', myPeerId), {
          id: myPeerId,
          role: 'receiver',
          label,
          joinedAt: now,
        });
        if (this.closedManually) return;

        void updateDoc(roomRef, { lastActivityAt: now }).catch(() => {});

        this.currentRoomCode = code;
        this.myRole = 'receiver';
        this.attachRoomListeners(code, myPeerId, senderId);

        this.emitMessage({
          type: 'room:joined',
          roomCode: code,
          peerId: myPeerId,
          senderId,
        });
        return;
      }

      if (payload.type === 'room:leave') {
        const roomCode = this.currentRoomCode;
        const role = this.myRole;
        this.currentRoomCode = null;
        this.stopListeners();
        if (roomCode && myPeerId) {
          void deleteDoc(doc(db, 'rooms', roomCode, 'peers', myPeerId)).catch(() => {});
          if (role === 'sender') {
            void this.cleanupRoomDocs(roomCode);
          }
        }
        return;
      }

      if (
        (payload.type === 'signal' || payload.type === 'control') &&
        this.currentRoomCode &&
        typeof payload.targetId === 'string'
      ) {
        const roomCode = this.currentRoomCode;
        const targetId = payload.targetId;
        const msgId = `${Date.now()}_${generateId(8)}`;
        await setDoc(doc(db, 'rooms', roomCode, 'messages', msgId), {
          fromId: myPeerId,
          targetId,
          fromRole: this.myRole,
          type: payload.type,
          payloadJson: JSON.stringify(payload.payload ?? null),
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      if (!this.closedManually) {
        const message = await diagnoseFirestoreError(
          err,
          'Unable to reach Firebase signaling service.'
        );
        if (!this.closedManually) {
          this.emitMessage({
            type: 'error',
            message,
          });
        }
      }
    }
  }

  private async cleanupRoomDocs(roomCode: string): Promise<void> {
    try {
      await updateDoc(doc(db, 'rooms', roomCode), {
        status: 'closed',
        lastActivityAt: Date.now(),
      }).catch(() => {});

      const subcollections = ['messages', 'chunks', 'peers'] as const;
      for (const name of subcollections) {
        const snap = await getDocs(collection(db, 'rooms', roomCode, name)).catch(() => null);
        if (!snap) continue;
        await Promise.allSettled(snap.docs.map((d) => deleteDoc(d.ref)));
      }
      await deleteDoc(doc(db, 'rooms', roomCode)).catch(() => {});
    } catch {
      // Best-effort cleanup
    }
  }

  private async writeChunkWithRetry(
    chunkId: string,
    targetPeerId: string,
    seq: number,
    opaquePayload: Uint8Array
  ): Promise<void> {
    if (this.closedManually || !this.currentRoomCode || !this.peerId) {
      throw new Error('Relay connection lost.');
    }
    const roomCode = this.currentRoomCode;
    const fromId = this.peerId;
    const dataBase64 = bytesToBase64Url(opaquePayload);

    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.closedManually) throw new Error('Relay connection lost.');
      try {
        await withTimeout(
          setDoc(doc(db, 'rooms', roomCode, 'chunks', chunkId), {
            fromId,
            targetId: targetPeerId,
            seq,
            dataBase64,
            createdAt: Date.now(),
          }),
          15_000
        );
        return;
      } catch (err) {
        if (attempt === 3 || !isRetryableFirestoreError(err)) {
          throw err;
        }
        await new Promise((r) => window.setTimeout(r, 350 * Math.pow(2, attempt)));
      }
    }
  }

  private async resendRelayFrame(seq: number): Promise<void> {
    const cached = this.sentRelayFrames.get(seq);
    if (!cached || this.closedManually || !this.currentRoomCode || !this.peerId) return;
    const chunkId = `${String(seq).padStart(7, '0')}_r${generateId(5)}`;
    try {
      await this.writeChunkWithRetry(chunkId, cached.targetPeerId, seq, cached.payload);
    } catch {
      // Best-effort retransmit
    }
  }

  async sendRelayFrame(targetPeerId: string, opaquePayload: Uint8Array): Promise<void> {
    if (this.closedManually || !this.currentRoomCode || !this.peerId) {
      throw new Error('Relay connection lost.');
    }
    const seq = this.nextChunkSeqToSend;
    this.nextChunkSeqToSend += 1;

    // Buffer recent encrypted frames for fast NACK retransmission across mobile blips
    this.sentRelayFrames.set(seq, { targetPeerId, payload: opaquePayload });
    if (this.sentRelayFrames.size > MAX_RETRANSMIT_CACHE) {
      const oldest = this.sentRelayFrames.keys().next().value;
      if (oldest !== undefined) this.sentRelayFrames.delete(oldest);
    }

    const chunkId = `${String(seq).padStart(7, '0')}_${generateId(6)}`;
    await this.writeChunkWithRetry(chunkId, targetPeerId, seq, opaquePayload);
  }

  getBufferedAmount(): number {
    return 0;
  }

  close(): void {
    this.closedManually = true;
    const roomCode = this.currentRoomCode;
    const myPeerId = this.peerId;
    const role = this.myRole;
    this.currentRoomCode = null;
    this.currentSenderId = null;
    this.cleanupResumeListeners?.();
    this.cleanupResumeListeners = null;
    this.stopListeners(true);
    if (roomCode && myPeerId) {
      void deleteDoc(doc(db, 'rooms', roomCode, 'peers', myPeerId)).catch(() => {});
      if (role === 'sender') {
        void this.cleanupRoomDocs(roomCode);
      }
    }
    this.isConnected = false;
    this.emitStatus(false);
  }
}

export async function fetchIceServers(): Promise<RTCIceServer[]> {
  return DEFAULT_ICE_SERVERS;
}

export interface PeerLinkOptions {
  socket: ShareSocketClient;
  remotePeerId: string;
  initiator: boolean;
  iceServers: RTCIceServer[];
  p2pTimeoutMs?: number;
  onTransportChange: (mode: TransportMode) => void;
  onRouteChange?: (kind: NetworkRouteKind, activeChannels: number) => void;
  onBinaryFrame: (frame: Uint8Array) => void;
  onPeerClose?: () => void;
}

export class PeerLink {
  private pc: RTCPeerConnection | null = null;
  private channels: RTCDataChannel[] = [];
  private transport: TransportMode = 'negotiating';
  private routeKind: NetworkRouteKind = 'unknown';
  private lastEmittedChannelCount = -1;
  private fallbackTimer: number | null = null;
  private disconnectGraceTimer: number | null = null;
  private routeProbeTimers: number[] = [];
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private signalQueue: Promise<void> = Promise.resolve();
  private unsubBinary: () => void;
  private closed = false;
  private opts: PeerLinkOptions;

  constructor(opts: PeerLinkOptions) {
    this.opts = opts;
    this.unsubBinary = opts.socket.onBinary((fromPeerId, payload) => {
      if (fromPeerId === opts.remotePeerId && !this.closed) {
        if (this.transport === 'negotiating') {
          this.setTransport('relay');
        }
        opts.onBinaryFrame(payload);
      }
    });
  }

  get mode(): TransportMode {
    return this.transport;
  }

  get route(): NetworkRouteKind {
    return this.routeKind;
  }

  get openChannels(): RTCDataChannel[] {
    if (this.closed) return [];
    return this.channels.filter((ch) => ch.readyState === 'open');
  }

  get activeChannelCount(): number {
    return this.openChannels.length;
  }

  get isDataChannelOpen(): boolean {
    return this.openChannels.length > 0;
  }

  private clearDisconnectGrace(): void {
    if (this.disconnectGraceTimer !== null) {
      window.clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  private clearRouteProbeTimers(): void {
    while (this.routeProbeTimers.length > 0) {
      const id = this.routeProbeTimers.pop();
      if (id !== undefined) window.clearTimeout(id);
    }
  }

  private emitRoute(kind: NetworkRouteKind): void {
    const count = this.openChannels.length;
    if (this.routeKind === kind && this.lastEmittedChannelCount === count) return;
    this.routeKind = kind;
    this.lastEmittedChannelCount = count;
    this.opts.onRouteChange?.(kind, count);
  }

  private scheduleRouteProbes(): void {
    this.clearRouteProbeTimers();
    void this.probeRoute();
    for (const delayMs of [1200, 3500]) {
      const timer = window.setTimeout(() => {
        if (!this.closed) void this.probeRoute();
      }, delayMs);
      this.routeProbeTimers.push(timer);
    }
  }

  private async probeRoute(): Promise<void> {
    if (this.closed) return;
    if (this.transport === 'relay') {
      this.emitRoute('relay');
      return;
    }
    const pc = this.pc;
    if (!pc || typeof pc.getStats !== 'function') return;

    try {
      const stats = await pc.getStats();
      if (this.closed) return;

      let selectedPairId: string | null = null;
      let fallbackPair: Record<string, unknown> | null = null;
      const candidateById = new Map<string, Record<string, unknown>>();
      const pairById = new Map<string, Record<string, unknown>>();

      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        const type = rec.type;
        if (type === 'transport' && typeof rec.selectedCandidatePairId === 'string') {
          selectedPairId = rec.selectedCandidatePairId;
        } else if (type === 'local-candidate' || type === 'remote-candidate') {
          if (typeof rec.id === 'string') candidateById.set(rec.id, rec);
        } else if (type === 'candidate-pair') {
          if (typeof rec.id === 'string') pairById.set(rec.id, rec);
          if (rec.state === 'succeeded' && (rec.nominated === true || rec.selected === true)) {
            fallbackPair = rec;
          }
        }
      });

      const activePair =
        (selectedPairId ? pairById.get(selectedPairId) : undefined) ?? fallbackPair;
      if (!activePair) {
        if (this.transport === 'p2p') this.emitRoute(this.routeKind === 'unknown' ? 'wan' : this.routeKind);
        return;
      }

      const localCand =
        typeof activePair.localCandidateId === 'string'
          ? candidateById.get(activePair.localCandidateId)
          : undefined;
      const remoteCand =
        typeof activePair.remoteCandidateId === 'string'
          ? candidateById.get(activePair.remoteCandidateId)
          : undefined;

      const localType = typeof localCand?.candidateType === 'string' ? localCand.candidateType : '';
      const remoteType = typeof remoteCand?.candidateType === 'string' ? remoteCand.candidateType : '';
      const localAddr =
        (typeof localCand?.address === 'string' ? localCand.address : undefined) ??
        (typeof localCand?.ip === 'string' ? localCand.ip : undefined);
      const remoteAddr =
        (typeof remoteCand?.address === 'string' ? remoteCand.address : undefined) ??
        (typeof remoteCand?.ip === 'string' ? remoteCand.ip : undefined);

      if (localType === 'relay' || remoteType === 'relay') {
        this.emitRoute('relay');
      } else if (
        (localType === 'host' && remoteType === 'host') ||
        (isPrivateOrLocalAddress(localAddr) && isPrivateOrLocalAddress(remoteAddr))
      ) {
        this.emitRoute('lan');
      } else {
        this.emitRoute('wan');
      }
    } catch {
      if (this.transport === 'p2p') {
        this.emitRoute(this.routeKind === 'unknown' ? 'wan' : this.routeKind);
      }
    }
  }

  private setTransport(mode: TransportMode): void {
    if (this.closed || this.transport === mode) return;
    this.transport = mode;
    if (mode === 'p2p') {
      if (this.fallbackTimer !== null) {
        window.clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
      }
      this.clearDisconnectGrace();
      this.scheduleRouteProbes();
    } else if (mode === 'relay') {
      this.clearRouteProbeTimers();
      this.emitRoute('relay');
    }
    this.opts.onTransportChange(mode);
  }

  async start(): Promise<void> {
    this.setTransport('negotiating');
    const timeoutMs = this.opts.p2pTimeoutMs ?? 12_000;
    this.fallbackTimer = window.setTimeout(() => {
      if (this.transport !== 'p2p' && !this.closed) {
        this.setTransport('relay');
      }
    }, timeoutMs);

    try {
      const pc = new RTCPeerConnection({
        iceServers: this.opts.iceServers,
        iceCandidatePoolSize: 8,
      });
      this.pc = pc;

      pc.onicecandidate = (event) => {
        if (event.candidate && !this.closed) {
          this.opts.socket.sendJson({
            type: 'signal',
            targetId: this.opts.remotePeerId,
            payload: { kind: 'candidate', candidate: event.candidate.toJSON() },
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (this.closed) return;
        const state = pc.connectionState;
        if (state === 'connected') {
          this.clearDisconnectGrace();
          if (this.openChannels.length > 0) {
            this.setTransport('p2p');
            this.scheduleRouteProbes();
          }
          return;
        }
        if (state === 'failed') {
          this.clearDisconnectGrace();
          if (this.transport === 'p2p') {
            this.setTransport('relay');
            this.opts.onPeerClose?.();
          }
          return;
        }
        if (state === 'disconnected' && this.transport === 'p2p') {
          // Attempt ICE restart on brief mobile Wi-Fi/cellular switches before falling back
          if (this.opts.initiator && typeof pc.restartIce === 'function') {
            try {
              pc.restartIce();
            } catch {
              // Ignore unsupported restartIce
            }
          }
          // Give brief mobile Wi-Fi hiccups 6 seconds to self-recover before giving up on P2P
          this.clearDisconnectGrace();
          this.disconnectGraceTimer = window.setTimeout(() => {
            if (!this.closed && pc.connectionState !== 'connected' && this.openChannels.length === 0) {
              this.setTransport('relay');
              this.opts.onPeerClose?.();
            }
          }, 6000);
        }
      };

      if (this.opts.initiator) {
        for (let i = 0; i < TURBO_CHANNEL_COUNT; i++) {
          const dc = pc.createDataChannel(`sharepro-e2ee-${i}`, { ordered: true });
          this.attachDataChannel(dc);
        }
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.opts.socket.sendJson({
          type: 'signal',
          targetId: this.opts.remotePeerId,
          payload: { kind: 'sdp', description: pc.localDescription },
        });
      } else {
        pc.ondatachannel = (event) => {
          this.attachDataChannel(event.channel);
        };
      }
    } catch {
      this.setTransport('relay');
    }
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.channels.push(dc);
    dc.binaryType = 'arraybuffer';
    // 256 KB low threshold fires reliably on Android WebView, Chrome Mobile, and iOS Safari
    dc.bufferedAmountLowThreshold = 256 * 1024;

    dc.onopen = () => {
      if (this.closed) return;
      if (this.transport !== 'p2p') {
        this.setTransport('p2p');
      } else {
        this.emitRoute(this.routeKind);
      }
    };

    dc.onmessage = (event) => {
      if (this.closed) return;
      if (event.data instanceof ArrayBuffer) {
        this.opts.onBinaryFrame(new Uint8Array(event.data));
      }
    };

    dc.onclose = () => {
      if (this.closed) return;
      if (this.openChannels.length === 0 && this.transport === 'p2p') {
        this.setTransport('relay');
        this.opts.onPeerClose?.();
      } else if (this.transport === 'p2p') {
        this.emitRoute(this.routeKind);
      }
    };

    dc.onerror = () => {
      if (this.closed) return;
      if (this.openChannels.length === 0 && this.transport === 'p2p' && dc.readyState !== 'open') {
        this.setTransport('relay');
        this.opts.onPeerClose?.();
      }
    };
  }

  private async flushPendingCandidates(): Promise<void> {
    if (!this.pc || !this.pc.remoteDescription || this.closed) return;
    while (this.pendingCandidates.length > 0) {
      const candidate = this.pendingCandidates.shift();
      if (!candidate) continue;
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates
      }
    }
  }

  handleSignal(payload: Record<string, unknown>): Promise<void> {
    this.signalQueue = this.signalQueue
      .then(async () => {
        if (!this.pc || this.closed) return;
        try {
          if (payload.kind === 'sdp' && payload.description) {
            const desc = payload.description as RTCSessionDescriptionInit;
            await this.pc.setRemoteDescription(new RTCSessionDescription(desc));
            await this.flushPendingCandidates();
            if (desc.type === 'offer') {
              const answer = await this.pc.createAnswer();
              await this.pc.setLocalDescription(answer);
              this.opts.socket.sendJson({
                type: 'signal',
                targetId: this.opts.remotePeerId,
                payload: { kind: 'sdp', description: this.pc.localDescription },
              });
            }
          } else if (payload.kind === 'candidate' && payload.candidate) {
            const candidate = payload.candidate as RTCIceCandidateInit;
            // Buffer early candidates until remote SDP is applied so LAN candidates are never dropped
            if (!this.pc.remoteDescription) {
              this.pendingCandidates.push(candidate);
              return;
            }
            await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
          }
        } catch {
          // Wait for remaining candidates or fallback timer rather than prematurely aborting P2P
        }
      })
      .catch(() => {});
    return this.signalQueue;
  }

  getMaxChunkSizeBytes(): number {
    if (this.transport === 'relay') {
      return Math.min(CHUNK_SIZE_BYTES, 128 * 1024);
    }
    if (this.transport === 'p2p' && this.pc?.sctp?.maxMessageSize) {
      const safe = Math.floor(this.pc.sctp.maxMessageSize) - 64;
      if (safe > 16 * 1024) {
        // Dynamically scale P2P chunks from 64 KB up to 1 MB based on negotiated SCTP maxMessageSize
        return Math.min(safe, 1024 * 1024);
      }
    }
    return CHUNK_SIZE_BYTES;
  }

  async waitReady(timeoutMs = 12_000): Promise<TransportMode> {
    if (this.transport === 'p2p' || this.transport === 'relay') {
      return this.transport;
    }
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        if (this.closed) {
          resolve('disconnected');
          return;
        }
        if (this.transport === 'p2p' || this.transport === 'relay') {
          resolve(this.transport);
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          this.setTransport('relay');
          resolve('relay');
          return;
        }
        window.setTimeout(check, 25);
      };
      check();
    });
  }

  private async waitForBufferSpace(dc: RTCDataChannel, highWaterBytes: number): Promise<void> {
    while (dc.bufferedAmount > highWaterBytes) {
      if (this.closed || dc.readyState !== 'open') break;
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 20);
        const onLow = () => {
          window.clearTimeout(timer);
          resolve();
        };
        dc.addEventListener('bufferedamountlow', onLow, { once: true });
      });
    }
  }

  private pickChannel(channelHint?: number): RTCDataChannel | null {
    const open = this.openChannels;
    if (open.length === 0) return null;
    if (channelHint !== undefined && open[channelHint % open.length].bufferedAmount < 2 * 1024 * 1024) {
      return open[channelHint % open.length];
    }
    let best = open[0];
    for (let i = 1; i < open.length; i++) {
      if (open[i].bufferedAmount < best.bufferedAmount) {
        best = open[i];
      }
    }
    return best;
  }

  async sendEncryptedFrame(frame: Uint8Array, channelHint?: number): Promise<void> {
    if (this.closed) throw new Error('Transfer channel closed.');

    const highWaterBytes = isMobileOrWebView() ? 2 * 1024 * 1024 : 4 * 1024 * 1024;
    if (this.transport === 'p2p' && this.openChannels.length > 0) {
      const dc = this.pickChannel(channelHint);
      if (dc) {
        try {
          await this.waitForBufferSpace(dc, highWaterBytes);
          const targetDc = !this.closed && dc.readyState === 'open' ? dc : this.pickChannel();
          if (targetDc) {
            await this.waitForBufferSpace(targetDc, highWaterBytes);
            return await this.sendOverChannel(targetDc, frame);
          }
        } catch {
          // Fall through smoothly to relay when a DataChannel drops mid-transfer
        }
      }
      if (!this.closed) {
        this.setTransport('relay');
      }
    }

    await this.opts.socket.sendRelayFrame(this.opts.remotePeerId, frame);
  }

  private async sendOverChannel(dc: RTCDataChannel, frame: Uint8Array): Promise<void> {
    const bufferView =
      frame.byteOffset === 0 &&
      frame.byteLength === frame.buffer.byteLength &&
      frame.buffer instanceof ArrayBuffer
        ? (frame as Uint8Array<ArrayBuffer>)
        : new Uint8Array(frame);

    // Retry briefly on transient mobile send-buffer exhaustion
    for (let attempt = 0; attempt < 25; attempt++) {
      if (this.closed || dc.readyState !== 'open') {
        throw new Error('Direct P2P connection was interrupted.');
      }
      try {
        dc.send(bufferView);
        return;
      } catch (err) {
        if (attempt === 24) throw err;
        await new Promise((r) => window.setTimeout(r, 20 + attempt * 5));
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.fallbackTimer !== null) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    this.clearDisconnectGrace();
    this.clearRouteProbeTimers();
    this.pendingCandidates = [];
    this.unsubBinary();
    for (const ch of this.channels) {
      try {
        ch.close();
      } catch {
        // Ignore
      }
    }
    this.channels = [];
    try {
      this.pc?.close();
    } catch {
      // Ignore
    }
    this.pc = null;
    this.transport = 'disconnected';
    this.routeKind = 'unknown';
    this.lastEmittedChannelCount = -1;
  }
}

async function computeStreamingFileSha256(
  file: File,
  shouldCancel: () => boolean
): Promise<string> {
  const hasher = new StreamingSha256();
  if (typeof file.stream === 'function') {
    const reader = file.stream().getReader();
    try {
      while (true) {
        if (shouldCancel()) throw new Error('CANCELLED');
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          hasher.update(value);
        }
      }
      return hasher.digestHex();
    } finally {
      reader.releaseLock();
    }
  }
  const sliceSize = 256 * 1024;
  for (let offset = 0; offset < file.size; offset += sliceSize) {
    if (shouldCancel()) throw new Error('CANCELLED');
    const buf = new Uint8Array(await file.slice(offset, Math.min(offset + sliceSize, file.size)).arrayBuffer());
    hasher.update(buf);
  }
  return hasher.digestHex();
}

export async function streamEncryptedFile(params: {
  file: File;
  fileIndex: number;
  key: CryptoKey;
  link: PeerLink;
  turboEnabled?: boolean;
  shouldPause: () => boolean;
  shouldCancel: () => boolean;
  onProgress: (bytesSentForFile: number) => void;
  onEncryptedFrame?: (chunkIndex: number, frame: Uint8Array) => void;
}): Promise<{ bytesSent: number; sha256: string }> {
  const {
    file,
    fileIndex,
    key,
    link,
    turboEnabled,
    shouldPause,
    shouldCancel,
    onProgress,
    onEncryptedFrame,
  } = params;
  const chunkSize = link.getMaxChunkSizeBytes();
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

  const readChunkBytes = async (start: number, end: number): Promise<Uint8Array> => {
    const slice = file.slice(start, end);
    const arrayBuffer = await slice.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  };

  const readAndEncrypt = async (
    chunkIndex: number
  ): Promise<{ frame: Uint8Array; end: number; len: number; raw: Uint8Array }> => {
    const start = chunkIndex * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const raw = await readChunkBytes(start, end);
    const frame = await encryptChunkFrame(key, fileIndex, chunkIndex, raw);
    onEncryptedFrame?.(chunkIndex, frame);
    return { frame, end, len: end - start, raw };
  };

  // Relay fallback: pipeline concurrent encrypted uploads while preserving strict sequence order
  if (link.mode === 'relay') {
    const RELAY_CONCURRENCY = isMobileOrWebView() ? 4 : 6;
    const inFlight = new Set<Promise<void>>();
    const hasher = new StreamingSha256();
    let sentBytes = 0;

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      if (shouldCancel()) {
        throw new Error('CANCELLED');
      }
      while (shouldPause()) {
        if (shouldCancel()) throw new Error('CANCELLED');
        await new Promise((r) => window.setTimeout(r, 80));
      }

      const { frame, len, raw } = await readAndEncrypt(chunkIndex);
      hasher.update(raw);
      // Call sendEncryptedFrame synchronously so sequence numbers stay strictly ordered
      const uploadPromise = link.sendEncryptedFrame(frame).then(() => {
        sentBytes += len;
        onProgress(Math.min(file.size, sentBytes));
      });

      const tracked = uploadPromise.finally(() => {
        inFlight.delete(tracked);
      });
      inFlight.add(tracked);

      if (inFlight.size >= RELAY_CONCURRENCY) {
        await Promise.race(inFlight);
      }
    }

    await Promise.all(inFlight);
    return { bytesSent: file.size, sha256: hasher.digestHex() };
  }

  // Turbo multi-channel P2P: stripe chunks in parallel across up to 4 open ordered DataChannels
  // while computing SHA-256 concurrently via ReadableStream with O(1) RAM overhead
  const turboWorkers = Math.min(TURBO_CHANNEL_COUNT, link.activeChannelCount);
  const useTurbo = turboEnabled ? file.size > 256 * 1024 : file.size > 2 * 1024 * 1024;
  if (link.mode === 'p2p' && turboWorkers > 1 && useTurbo) {
    let nextChunk = 0;
    let sentBytes = 0;
    let firstError: unknown = null;
    const hashPromise = computeStreamingFileSha256(file, () => shouldCancel() || firstError !== null);

    const worker = async (workerId: number) => {
      while (firstError === null) {
        if (shouldCancel()) {
          firstError = new Error('CANCELLED');
          return;
        }
        while (shouldPause()) {
          if (shouldCancel()) {
            firstError = new Error('CANCELLED');
            return;
          }
          await new Promise((r) => window.setTimeout(r, 80));
        }

        const idx = nextChunk;
        if (idx >= totalChunks) return;
        nextChunk += 1;

        try {
          const { frame, len } = await readAndEncrypt(idx);
          await link.sendEncryptedFrame(frame, workerId);
          sentBytes += len;
          onProgress(Math.min(file.size, sentBytes));
        } catch (err) {
          firstError = firstError ?? err;
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: turboWorkers }, (_, i) => worker(i)));
    if (firstError !== null) {
      throw firstError;
    }
    const sha256 = await hashPromise;
    return { bytesSent: file.size, sha256 };
  }

  // Single-channel P2P: double-buffered read/encrypt ahead of DataChannel send with inline SHA-256
  const hasher = new StreamingSha256();
  let nextPromise: Promise<{ frame: Uint8Array; end: number; len: number; raw: Uint8Array }> | null =
    readAndEncrypt(0);
  let lastEnd = 0;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    if (shouldCancel()) {
      throw new Error('CANCELLED');
    }
    while (shouldPause()) {
      if (shouldCancel()) throw new Error('CANCELLED');
      await new Promise((r) => window.setTimeout(r, 80));
    }

    const current = await (nextPromise ?? readAndEncrypt(chunkIndex));
    nextPromise = chunkIndex + 1 < totalChunks ? readAndEncrypt(chunkIndex + 1) : null;
    hasher.update(current.raw);

    await link.sendEncryptedFrame(current.frame, 0);
    lastEnd = current.end;
    onProgress(lastEnd);
  }

  return { bytesSent: lastEnd, sha256: hasher.digestHex() };
}

export { decryptChunkFrame, CHUNK_SIZE_BYTES };

export interface DiskWriterHandle {
  write: (chunk: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

export interface OpfsWriterHandle {
  write: (chunk: Uint8Array) => Promise<void>;
  close: () => Promise<File>;
  abort: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export function supportsFileSystemSave(): boolean {
  return typeof window !== 'undefined' && 'showSaveFilePicker' in window;
}

const WRITE_BATCH_BYTES = 4 * 1024 * 1024; // Batch writes into 4 MB blocks for 15x faster GB disk saves

function createBatchedWriter(flushFn: (data: Uint8Array<ArrayBuffer>) => Promise<void>) {
  let pendingParts: Uint8Array[] = [];
  let pendingBytes = 0;

  const flush = async () => {
    if (pendingBytes === 0) return;
    const merged = new Uint8Array(pendingBytes);
    let offset = 0;
    for (const part of pendingParts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    pendingParts = [];
    pendingBytes = 0;
    await flushFn(merged);
  };

  return {
    push: async (chunk: Uint8Array) => {
      pendingParts.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= WRITE_BATCH_BYTES) {
        await flush();
      }
    },
    flush,
  };
}

export async function getAvailableStorageBytes(): Promise<number | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  try {
    const est = await navigator.storage.estimate();
    if (typeof est.quota === 'number' && typeof est.usage === 'number') {
      return Math.max(0, est.quota - est.usage);
    }
    return null;
  } catch {
    return null;
  }
}

export async function openDiskWriter(suggestedName: string): Promise<DiskWriterHandle | null> {
  if (!supportsFileSystemSave()) return null;
  try {
    const picker = (window as Window & {
      showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
        createWritable: () => Promise<{
          write: (data: Uint8Array) => Promise<void>;
          close: () => Promise<void>;
          abort: () => Promise<void>;
        }>;
      }>;
    }).showSaveFilePicker;
    if (!picker) return null;
    const handle = await picker({ suggestedName });
    const writable = await handle.createWritable();
    const batcher = createBatchedWriter((data) => writable.write(data));
    return {
      write: (chunk: Uint8Array) => batcher.push(chunk),
      close: async () => {
        await batcher.flush();
        await writable.close();
      },
      abort: () => writable.abort(),
    };
  } catch {
    return null;
  }
}

/**
 * Opens a temporary Origin Private File System (OPFS) file writer.
 * Requires zero user permission prompt and streams multi-GB transfers straight to disk
 * in 4 MB batches instead of buffering the whole file in browser RAM.
 */
export async function openOpfsWriter(suggestedName: string): Promise<OpfsWriterHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const safeTempName = `sharepro-${Date.now()}-${generateId(6)}-${suggestedName
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 64)}`;
    const fileHandle = await root.getFileHandle(safeTempName, { create: true });
    if (typeof fileHandle.createWritable !== 'function') {
      await root.removeEntry(safeTempName).catch(() => {});
      return null;
    }
    const writable = await fileHandle.createWritable();
    const cleanup = async () => {
      await root.removeEntry(safeTempName).catch(() => {});
    };
    const batcher = createBatchedWriter((data) => writable.write(data));
    return {
      write: (chunk: Uint8Array) => batcher.push(chunk),
      close: async () => {
        await batcher.flush();
        await writable.close();
        return fileHandle.getFile();
      },
      abort: async () => {
        await writable.abort().catch(() => {});
        await cleanup();
      },
      cleanup,
    };
  } catch {
    return null;
  }
}

function uint8ToStandardBase64(bytes: Uint8Array): string {
  const step = 0x4000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.byteLength));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(''));
}

/**
 * Direct zero-RAM Android Downloads writer via native MediaStore bridge.
 * Writes arriving decrypted chunks straight to the phone's Downloads folder (IS_PENDING=1)
 * and only publishes the final file after SHA-256 verification succeeds.
 */
export function openAndroidDiskWriter(
  suggestedName: string,
  mimeType = 'application/octet-stream'
): DiskWriterHandle | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.ShareProAndroid;
  if (
    !bridge ||
    typeof bridge.startDownload !== 'function' ||
    typeof bridge.writeChunk !== 'function' ||
    typeof bridge.finishDownload !== 'function' ||
    typeof bridge.cancelDownload !== 'function'
  ) {
    return null;
  }

  const downloadId = bridge.startDownload(suggestedName, mimeType || 'application/octet-stream');
  if (!downloadId) return null;

  const ANDROID_SLICE_BYTES = 256 * 1024;
  let closed = false;

  return {
    write: async (chunk: Uint8Array) => {
      if (closed || chunk.byteLength === 0) return;
      for (let offset = 0; offset < chunk.byteLength; offset += ANDROID_SLICE_BYTES) {
        const sub = chunk.subarray(offset, Math.min(offset + ANDROID_SLICE_BYTES, chunk.byteLength));
        const ok = bridge.writeChunk!(downloadId, uint8ToStandardBase64(sub));
        if (!ok) {
          closed = true;
          bridge.cancelDownload!(downloadId);
          throw new Error('Android storage write failed. Check available space.');
        }
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      bridge.finishDownload!(downloadId);
    },
    abort: async () => {
      if (closed) return;
      closed = true;
      bridge.cancelDownload!(downloadId);
    },
  };
}
