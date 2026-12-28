import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptChunkFrame,
  decryptJson,
  encryptChunkFrame,
  encryptJson,
  importRoomKey,
} from './crypto';
import { db, diagnoseFirestoreError } from './firebase';
import type {
  EncryptedEnvelope,
  IncomingTransferNotice,
  OfflineInboxItem,
  PairedPresence,
  SharedTextMessage,
} from '../types/share';

export const MAX_OFFLINE_INBOX_BYTES = 15 * 1024 * 1024; // 15 MB per batch for offline Firestore inbox
export const MAX_SHARED_TEXT_CHARS = 60_000;
const INBOX_CHUNK_SIZE = 64 * 1024; // 64 KB raw (~86 KB base64URL, well under 200 KB rule limit)

export type PairControlMessage =
  | {
      kind: 'pair:hello';
      deviceId: string;
      deviceName: string;
      deviceType: 'mobile' | 'desktop';
      pairedAt: number;
    }
  | {
      kind: 'pair:ack';
      deviceId: string;
      deviceName: string;
      deviceType: 'mobile' | 'desktop';
      pairedAt: number;
    }
  | {
      kind: 'pair:rename';
      deviceId: string;
      deviceName: string;
      deviceType: 'mobile' | 'desktop';
    }
  | {
      kind: 'pair:unpair';
      deviceId: string;
    }
  | {
      kind: 'incoming:transfer';
      notice: IncomingTransferNotice;
    }
  | {
      kind: 'inbox:file';
      inboxId: string;
      fromName: string;
      name: string;
      size: number;
      type: string;
      totalChunks: number;
      chunkPrefix: string;
      sentAt: number;
    }
  | {
      kind: 'inbox:text';
      textId: string;
      fromName: string;
      text: string;
      sentAt: number;
    };

interface PairPeerDoc {
  id: string;
  role: 'sender' | 'receiver';
  label: string;
  joinedAt: number;
}

interface PairMessageDoc {
  fromId: string;
  targetId: string;
  fromRole: 'sender' | 'receiver';
  type: 'signal' | 'control';
  payloadJson: string;
  createdAt: number;
}

function randomMsgId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return `${Date.now()}_${out}`;
}

function sanitizeLabel(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'Device';
}

export interface PairRoomClientOptions {
  linkCode: string;
  sharedKeyBase64: string;
  myDeviceId: string;
  myRole: 'host' | 'guest';
  myName: string;
  myType: 'mobile' | 'desktop';
  expectedRemoteDeviceId?: string;
  isFreshRoom?: boolean;
  onPresenceChange: (presence: PairedPresence, remotePeer?: { id: string; label: string }) => void;
  onMessage: (fromId: string, message: PairControlMessage) => void;
  onInboxChange?: (items: OfflineInboxItem[]) => void;
  onTextReceived?: (item: SharedTextMessage) => void;
  onError?: (message: string) => void;
}

/**
 * Persistent bidirectional pairing room backed by Firestore.
 * - Never deletes the room doc on normal tab close so paired devices reconnect seamlessly.
 * - All control messages are AES-256-GCM encrypted with the shared pairing key.
 * - Uses single-field where() listeners (zero composite index required).
 */
export class PairRoomClient {
  private opts: PairRoomClientOptions;
  private cryptoKey: CryptoKey | null = null;
  private unsubscribers: Unsubscribe[] = [];
  private seenMessageIds = new Set<string>();
  private liveRemotePeerIds = new Set<string>();
  private lastRemotePeerId: string | null = null;
  private closed = false;
  private connected = false;
  private firestoreRole: 'sender' | 'receiver';
  private heartbeatTimer: number | null = null;
  private retryTimer: number | null = null;
  private retryAttempt = 0;
  private inboxItems = new Map<string, OfflineInboxItem>();

  constructor(opts: PairRoomClientOptions) {
    this.opts = opts;
    this.firestoreRole = opts.myRole === 'host' ? 'sender' : 'receiver';
  }

  get onlineRemotePeerId(): string | null {
    if (this.opts.expectedRemoteDeviceId && this.liveRemotePeerIds.has(this.opts.expectedRemoteDeviceId)) {
      return this.opts.expectedRemoteDeviceId;
    }
    if (this.lastRemotePeerId && this.liveRemotePeerIds.has(this.lastRemotePeerId)) {
      return this.lastRemotePeerId;
    }
    const first = Array.from(this.liveRemotePeerIds)[0];
    return first ?? null;
  }

  get isPeerOnline(): boolean {
    return this.liveRemotePeerIds.size > 0;
  }

  updateMyName(name: string): void {
    const clean = sanitizeLabel(name);
    this.opts.myName = clean;
    if (this.closed || !this.connected) return;
    void setDoc(
      doc(db, 'rooms', this.opts.linkCode, 'peers', this.opts.myDeviceId),
      {
        id: this.opts.myDeviceId,
        role: this.firestoreRole,
        label: clean,
        joinedAt: Date.now(),
      },
      { merge: true }
    ).catch(() => {});
  }

  setExpectedRemoteDeviceId(remoteDeviceId: string): void {
    this.opts.expectedRemoteDeviceId = remoteDeviceId;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer !== null) return;
    const delayMs = Math.min(20_000, 3_000 * Math.pow(1.5, this.retryAttempt));
    this.retryAttempt = Math.min(this.retryAttempt + 1, 6);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && !this.connected) {
        void this.connect();
      }
    }, delayMs);
  }

  async connect(): Promise<void> {
    if (this.closed) return;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.opts.onPresenceChange('connecting');

    try {
      this.cryptoKey = await importRoomKey(this.opts.sharedKeyBase64);
      if (this.closed) return;

      const code = this.opts.linkCode;
      const myId = this.opts.myDeviceId;
      const myLabel = sanitizeLabel(this.opts.myName);
      const now = Date.now();
      const roomRef = doc(db, 'rooms', code);
      const peerRef = doc(db, 'rooms', code, 'peers', myId);

      if (this.opts.isFreshRoom) {
        // Fresh pairing QR: write room and host peer in parallel to skip unnecessary getDoc latency
        await Promise.all([
          setDoc(roomRef, {
            roomCode: code,
            senderId: myId,
            senderLabel: myLabel,
            status: 'open',
            createdAt: now,
            lastActivityAt: now,
          }),
          setDoc(peerRef, {
            id: myId,
            role: this.firestoreRole,
            label: myLabel,
            joinedAt: now,
          }),
        ]);
        this.opts.isFreshRoom = false;
      } else {
        const snap = await getDoc(roomRef);
        if (this.closed) return;

        if (!snap.exists()) {
          await Promise.all([
            setDoc(roomRef, {
              roomCode: code,
              senderId: myId,
              senderLabel: myLabel,
              status: 'open',
              createdAt: now,
              lastActivityAt: now,
            }),
            setDoc(peerRef, {
              id: myId,
              role: this.firestoreRole,
              label: myLabel,
              joinedAt: now,
            }),
          ]);
        } else {
          const roomUpdate =
            snap.data()?.status === 'closed'
              ? { status: 'open', lastActivityAt: now }
              : { lastActivityAt: now };
          void updateDoc(roomRef, roomUpdate).catch(() => {});
          await setDoc(peerRef, {
            id: myId,
            role: this.firestoreRole,
            label: myLabel,
            joinedAt: now,
          });
        }
      }

      if (this.closed) return;
      this.connected = true;
      this.retryAttempt = 0;
      this.attachListeners();

      // Refresh own presence timestamp periodically so stale tabs remain distinguishable
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
      }
      this.heartbeatTimer = window.setInterval(() => {
        if (this.closed) return;
        void setDoc(
          peerRef,
          {
            id: myId,
            role: this.firestoreRole,
            label: sanitizeLabel(this.opts.myName),
            joinedAt: Date.now(),
          },
          { merge: true }
        ).catch(() => {});
      }, 45_000);
    } catch (err) {
      if (!this.closed) {
        this.opts.onPresenceChange('offline');
        const message = await diagnoseFirestoreError(
          err,
          err instanceof Error ? err.message : 'Unable to connect to paired device.'
        );
        if (!this.closed) {
          this.opts.onError?.(message);
          this.scheduleReconnect();
        }
      }
    }
  }

  private attachListeners(): void {
    this.stopListeners();
    const code = this.opts.linkCode;
    const myId = this.opts.myDeviceId;

    const unsubPeers = onSnapshot(
      collection(db, 'rooms', code, 'peers'),
      (snapshot) => {
        if (this.closed) return;
        const nextRemoteIds = new Set<string>();
        let matchedPeer: PairPeerDoc | undefined;

        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as PairPeerDoc;
          if (!data || !data.id || data.id === myId) return;
          // Ignore stale entries older than 3 hours
          if (typeof data.joinedAt === 'number' && Date.now() - data.joinedAt > 3 * 60 * 60 * 1000) {
            return;
          }
          nextRemoteIds.add(data.id);
          if (
            !matchedPeer ||
            (this.opts.expectedRemoteDeviceId && data.id === this.opts.expectedRemoteDeviceId)
          ) {
            matchedPeer = data;
          }
        });

        this.liveRemotePeerIds = nextRemoteIds;
        if (matchedPeer) {
          this.lastRemotePeerId = matchedPeer.id;
          this.opts.onPresenceChange('online', {
            id: matchedPeer.id,
            label: sanitizeLabel(matchedPeer.label),
          });
        } else {
          this.opts.onPresenceChange('offline');
        }
      },
      () => {
        if (!this.closed) {
          this.opts.onPresenceChange('offline');
        }
      }
    );

    const messagesQuery = query(
      collection(db, 'rooms', code, 'messages'),
      where('targetId', '==', myId)
    );

    const unsubMessages = onSnapshot(
      messagesQuery,
      (snapshot) => {
        if (this.closed) return;
        const fresh: Array<{ id: string; data: PairMessageDoc }> = [];
        let inboxRemoved = false;

        snapshot.docChanges().forEach((change) => {
          if (change.type === 'removed') {
            if (this.inboxItems.delete(change.doc.id)) {
              inboxRemoved = true;
            }
            return;
          }
          if (change.type !== 'added') return;
          if (this.seenMessageIds.has(change.doc.id)) return;
          this.seenMessageIds.add(change.doc.id);
          fresh.push({ id: change.doc.id, data: change.doc.data() as PairMessageDoc });
        });

        if (inboxRemoved) {
          this.emitInbox();
        }

        fresh.sort((a, b) => (a.data.createdAt || 0) - (b.data.createdAt || 0));

        for (const item of fresh) {
          if (item.id.startsWith('inbox_')) {
            // Keep offline inbox manifests in Firestore until recipient downloads or dismisses them
            if (item.data.fromId !== myId) {
              void this.handleInboxManifest(item.id, item.data.fromId, item.data.payloadJson);
            }
            continue;
          }
          if (item.id.startsWith('text_')) {
            void deleteDoc(doc(db, 'rooms', code, 'messages', item.id)).catch(() => {});
            if (item.data.fromId !== myId) {
              void this.handleSharedText(item.data.payloadJson);
            }
            continue;
          }
          void deleteDoc(doc(db, 'rooms', code, 'messages', item.id)).catch(() => {});
          if (item.data.fromId === myId) continue;
          void this.handleEncryptedPayload(item.data.fromId, item.data.payloadJson);
        }
      },
      () => {
        // Ignore transient listener disconnects
      }
    );

    this.unsubscribers.push(unsubPeers, unsubMessages);
  }

  private emitInbox(): void {
    const list = Array.from(this.inboxItems.values()).sort((a, b) => b.sentAt - a.sentAt);
    this.opts.onInboxChange?.(list);
  }

  private async handleInboxManifest(
    messageDocId: string,
    fromId: string,
    payloadJson: string
  ): Promise<void> {
    if (!this.cryptoKey || this.closed) return;
    try {
      const envelope = JSON.parse(payloadJson) as EncryptedEnvelope;
      if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.data !== 'string') return;
      const decoded = await decryptJson<PairControlMessage>(this.cryptoKey, envelope);
      if (!decoded || decoded.kind !== 'inbox:file' || this.closed) return;
      this.inboxItems.set(messageDocId, {
        inboxId: decoded.inboxId,
        messageDocId,
        fromId,
        fromName: decoded.fromName,
        name: decoded.name,
        size: decoded.size,
        type: decoded.type,
        totalChunks: decoded.totalChunks,
        chunkPrefix: decoded.chunkPrefix,
        sentAt: decoded.sentAt,
      });
      this.emitInbox();
    } catch {
      // Ignore tampered or mismatched inbox manifests
    }
  }

  private async handleSharedText(payloadJson: string): Promise<void> {
    if (!this.cryptoKey || this.closed) return;
    try {
      const envelope = JSON.parse(payloadJson) as EncryptedEnvelope;
      if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.data !== 'string') return;
      const decoded = await decryptJson<PairControlMessage>(this.cryptoKey, envelope);
      if (!decoded || decoded.kind !== 'inbox:text' || this.closed) return;
      this.opts.onTextReceived?.({
        id: decoded.textId,
        direction: 'received',
        fromName: sanitizeLabel(decoded.fromName),
        text: decoded.text,
        sentAt: decoded.sentAt || Date.now(),
      });
    } catch {
      // Ignore tampered or mismatched text payloads
    }
  }

  private async handleEncryptedPayload(fromId: string, payloadJson: string): Promise<void> {
    if (!this.cryptoKey || this.closed) return;
    try {
      const envelope = JSON.parse(payloadJson) as EncryptedEnvelope;
      if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.data !== 'string') return;
      const decoded = await decryptJson<PairControlMessage>(this.cryptoKey, envelope);
      if (!decoded || typeof decoded.kind !== 'string' || this.closed) return;
      this.lastRemotePeerId = fromId;
      this.opts.onMessage(fromId, decoded);
    } catch {
      // Ignore tampered or mismatched envelopes
    }
  }

  async sendEncrypted(message: PairControlMessage, targetPeerId?: string): Promise<boolean> {
    if (this.closed || !this.cryptoKey) return false;
    const recipient = targetPeerId || this.onlineRemotePeerId;
    if (!recipient) return false;

    try {
      const envelope = await encryptJson(this.cryptoKey, message);
      const msgId = randomMsgId();
      await setDoc(doc(db, 'rooms', this.opts.linkCode, 'messages', msgId), {
        fromId: this.opts.myDeviceId,
        targetId: recipient,
        fromRole: this.firestoreRole,
        type: 'control',
        payloadJson: JSON.stringify(envelope),
        createdAt: Date.now(),
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendTextToPairedDevice(
    rawText: string,
    targetPeerId?: string,
    toName?: string
  ): Promise<SharedTextMessage | null> {
    if (this.closed) return null;
    const recipient = targetPeerId || this.onlineRemotePeerId || this.opts.expectedRemoteDeviceId;
    if (!recipient) return null;

    const text = rawText.slice(0, MAX_SHARED_TEXT_CHARS);
    if (!text.trim()) return null;

    const textId = randomMsgId().replace(/[^A-Za-z0-9_]/g, '').slice(0, 22);
    const sentAt = Date.now();
    const fromName = sanitizeLabel(this.opts.myName);
    const message: PairControlMessage = {
      kind: 'inbox:text',
      textId,
      fromName,
      text,
      sentAt,
    };

    try {
      const key = this.cryptoKey ?? (await importRoomKey(this.opts.sharedKeyBase64));
      this.cryptoKey = key;
      const envelope = await encryptJson(key, message);
      const payloadJson = JSON.stringify(envelope);
      if (payloadJson.length > 125_000) {
        return null;
      }
      await setDoc(doc(db, 'rooms', this.opts.linkCode, 'messages', `text_${textId}`), {
        fromId: this.opts.myDeviceId,
        targetId: recipient,
        fromRole: this.firestoreRole,
        type: 'control',
        payloadJson,
        createdAt: sentAt,
      });
      return {
        id: textId,
        direction: 'sent',
        fromName,
        toName,
        text,
        sentAt,
      };
    } catch {
      return null;
    }
  }

  async sendFileToOfflineInbox(
    file: File,
    targetPeerId: string,
    onProgress?: (bytesSent: number) => void
  ): Promise<boolean> {
    if (this.closed || !this.cryptoKey || !targetPeerId) return false;
    if (file.size > MAX_OFFLINE_INBOX_BYTES) return false;

    const inboxId = randomMsgId().replace(/[^A-Za-z0-9_]/g, '').slice(0, 22);
    const chunkPrefix = `inbox_${inboxId}_`;
    const totalChunks = Math.max(1, Math.ceil(file.size / INBOX_CHUNK_SIZE));
    const roomCode = this.opts.linkCode;
    const myId = this.opts.myDeviceId;

    const CONCURRENCY = 4;
    const inFlight = new Set<Promise<void>>();
    let sentBytes = 0;

    for (let seq = 0; seq < totalChunks; seq++) {
      if (this.closed) return false;
      const start = seq * INBOX_CHUNK_SIZE;
      const end = Math.min(start + INBOX_CHUNK_SIZE, file.size);
      const raw = new Uint8Array(await file.slice(start, end).arrayBuffer());
      const frame = await encryptChunkFrame(this.cryptoKey, 0, seq, raw);
      const chunkDocId = `${chunkPrefix}${String(seq).padStart(5, '0')}`;
      const chunkLen = raw.byteLength;

      const task = setDoc(doc(db, 'rooms', roomCode, 'chunks', chunkDocId), {
        fromId: myId,
        targetId: targetPeerId,
        seq,
        dataBase64: bytesToBase64Url(frame),
        createdAt: Date.now(),
      }).then(() => {
        sentBytes += chunkLen;
        onProgress?.(Math.min(file.size, sentBytes));
      });

      const tracked = task.finally(() => inFlight.delete(tracked));
      inFlight.add(tracked);
      if (inFlight.size >= CONCURRENCY) {
        await Promise.race(inFlight);
      }
    }

    await Promise.all(inFlight);
    if (this.closed) return false;

    const manifestMsg: PairControlMessage = {
      kind: 'inbox:file',
      inboxId,
      fromName: sanitizeLabel(this.opts.myName),
      name: file.name,
      size: file.size,
      type: file.type || 'application/octet-stream',
      totalChunks,
      chunkPrefix,
      sentAt: Date.now(),
    };
    const envelope = await encryptJson(this.cryptoKey, manifestMsg);
    await setDoc(doc(db, 'rooms', roomCode, 'messages', `inbox_${inboxId}`), {
      fromId: myId,
      targetId: targetPeerId,
      fromRole: this.firestoreRole,
      type: 'control',
      payloadJson: JSON.stringify(envelope),
      createdAt: Date.now(),
    });
    return true;
  }

  async downloadOfflineInboxItem(item: OfflineInboxItem): Promise<Blob> {
    if (!this.cryptoKey) {
      throw new Error('Pairing key unavailable.');
    }
    const roomCode = this.opts.linkCode;
    const parts: BlobPart[] = [];

    for (let seq = 0; seq < item.totalChunks; seq++) {
      const chunkDocId = `${item.chunkPrefix}${String(seq).padStart(5, '0')}`;
      const snap = await getDoc(doc(db, 'rooms', roomCode, 'chunks', chunkDocId));
      if (!snap.exists()) {
        throw new Error(`Missing encrypted chunk for ${item.name}`);
      }
      const data = snap.data() as { dataBase64?: string };
      if (typeof data.dataBase64 !== 'string') {
        throw new Error(`Corrupted chunk for ${item.name}`);
      }
      const frame = base64UrlToBytes(data.dataBase64);
      const { plaintext } = await decryptChunkFrame(this.cryptoKey, frame);
      const partView =
        plaintext.byteOffset === 0 &&
        plaintext.byteLength === plaintext.buffer.byteLength &&
        plaintext.buffer instanceof ArrayBuffer
          ? (plaintext as Uint8Array<ArrayBuffer>)
          : new Uint8Array(plaintext);
      parts.push(partView);
    }

    // Delete consumed chunks & manifest cleanly after full decryption succeeds
    await this.dismissOfflineInboxItem(item);
    return new Blob(parts, { type: item.type || 'application/octet-stream' });
  }

  async dismissOfflineInboxItem(item: OfflineInboxItem): Promise<void> {
    const roomCode = this.opts.linkCode;
    const deletes: Array<Promise<unknown>> = [
      deleteDoc(doc(db, 'rooms', roomCode, 'messages', item.messageDocId)).catch(() => {}),
    ];
    for (let seq = 0; seq < item.totalChunks; seq++) {
      const chunkDocId = `${item.chunkPrefix}${String(seq).padStart(5, '0')}`;
      deletes.push(deleteDoc(doc(db, 'rooms', roomCode, 'chunks', chunkDocId)).catch(() => {}));
    }
    await Promise.allSettled(deletes);
    if (this.inboxItems.delete(item.messageDocId)) {
      this.emitInbox();
    }
  }

  async unpairAndClose(): Promise<void> {
    const targets = new Set<string>(this.liveRemotePeerIds);
    if (this.opts.expectedRemoteDeviceId) targets.add(this.opts.expectedRemoteDeviceId);
    if (this.lastRemotePeerId) targets.add(this.lastRemotePeerId);

    const sends = Array.from(targets).map((targetId) =>
      this.sendEncrypted({ kind: 'pair:unpair', deviceId: this.opts.myDeviceId }, targetId)
    );
    await Promise.race([
      Promise.allSettled(sends),
      new Promise((resolve) => window.setTimeout(resolve, 1500)),
    ]);

    this.close();
  }

  private stopListeners(): void {
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Ignore
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopListeners();
    if (this.connected) {
      // Remove only our own peer presence doc — keep room alive for future automatic reconnects
      void deleteDoc(doc(db, 'rooms', this.opts.linkCode, 'peers', this.opts.myDeviceId)).catch(() => {});
    }
    this.connected = false;
  }
}
