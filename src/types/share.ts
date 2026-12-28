export type AppTab = 'send' | 'receive' | 'history' | 'security';

export type TransportMode = 'p2p' | 'relay' | 'negotiating' | 'disconnected';

export type NetworkRouteKind = 'lan' | 'wan' | 'relay' | 'unknown';

export type SenderStatus =
  | 'idle'
  | 'creating'
  | 'waiting'
  | 'connected'
  | 'transferring'
  | 'paused'
  | 'completed'
  | 'error';

export type ReceiverStatus =
  | 'idle'
  | 'connecting'
  | 'awaiting-passphrase'
  | 'ready'
  | 'receiving'
  | 'completed'
  | 'error';

export interface QueuedFile {
  id: string;
  file: File;
  name: string;
  relativePath: string;
  size: number;
  type: string;
}

export interface ManifestFileMeta {
  index: number;
  name: string;
  relativePath: string;
  size: number;
  type: string;
  chunkSize: number;
  totalChunks: number;
}

export interface TransferManifest {
  version: 1;
  createdAt: number;
  totalBytes: number;
  passphraseProtected: boolean;
  files: ManifestFileMeta[];
  fingerprint: string;
}

export interface PeerInfo {
  id: string;
  role: 'sender' | 'receiver';
  label: string;
  joinedAt: number;
}

export interface FileTransferProgress {
  fileIndex: number;
  name: string;
  size: number;
  bytesTransferred: number;
  status: 'pending' | 'active' | 'done' | 'error';
}

export interface TransferMetrics {
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  startedAt: number | null;
  files: FileTransferProgress[];
}

export interface ReceivedFileBlob {
  fileIndex: number;
  name: string;
  size: number;
  type: string;
  blob?: Blob;
  savedToDisk?: boolean;
  sha256?: string;
  verified?: boolean;
}

export interface HistoryEntry {
  id: string;
  direction: 'sent' | 'received';
  roomCode: string;
  fileNames: string[];
  fileCount: number;
  totalBytes: number;
  transport: 'p2p' | 'relay';
  passphraseProtected: boolean;
  fingerprint: string;
  avgSpeedBytesPerSec: number;
  timestamp: number;
}

export interface EncryptedEnvelope {
  iv: string;
  data: string;
  salt?: string;
}

export interface SelfCheckResult {
  passed: boolean;
  algorithm: string;
  elapsedMs: number;
  fingerprint: string;
  detail: string;
}

export type PairedPresence = 'connecting' | 'online' | 'offline' | 'disconnected';

export interface PairedDevice {
  linkCode: string;
  sharedKeyBase64: string;
  remoteDeviceId: string;
  remoteName: string;
  remoteType?: 'mobile' | 'desktop';
  myRole: 'host' | 'guest';
  pairedAt: number;
}

export interface IncomingTransferNotice {
  roomCode: string;
  roomKey: string;
  fromName: string;
  fileCount: number;
  totalBytes: number;
  previewName: string;
  sentAt: number;
}

export type FilePresetCategory = 'photos' | 'videos' | 'documents' | 'archives' | 'audio' | 'other';

export interface OfflineInboxItem {
  inboxId: string;
  messageDocId: string;
  fromId: string;
  fromName: string;
  name: string;
  size: number;
  type: string;
  totalChunks: number;
  chunkPrefix: string;
  sentAt: number;
}

export interface SharedTextMessage {
  id: string;
  direction: 'sent' | 'received';
  fromName: string;
  toName?: string;
  text: string;
  sentAt: number;
}
