import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Strict room & payload constraints (zero disk storage, pure in-memory signaling + encrypted relay)
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;
const MAX_PEERS_PER_ROOM = 8;
const MAX_ROOMS = 500;
const MAX_JSON_MESSAGE_BYTES = 128 * 1024;
const MAX_BINARY_FRAME_BYTES = 512 * 1024;
const MAX_HTTP_EVENT_QUEUE = 400;
const MAX_HTTP_BINARY_QUEUE_BYTES = 24 * 1024 * 1024;
const MAX_RECONNECT_BINARY_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_CLIPBOARD_HISTORY = 50;
const PEER_RECONNECT_GRACE_MS = 25 * 1000;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 12 * 1000;
const HTTP_PEER_STALE_MS = 90 * 1000;
const CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{6,40}$/;

interface QueuedBinaryItem {
  fromId: string;
  payload: Buffer;
}

interface QueuedClipboardItem {
  id: string;
  fromId: string;
  fromRole: 'sender' | 'receiver';
  payload: unknown;
  createdAt: number;
}

interface PeerClient {
  id: string;
  clientId: string | null;
  role: 'sender' | 'receiver';
  transport: 'ws' | 'http';
  socket: WebSocket | null;
  roomCode: string | null;
  isAlive: boolean;
  lastSeenAt: number;
  detachedAt: number | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  label: string;
  joinedAt: number;
  msgWindowStart: number;
  msgCount: number;
  bytesWindowStart: number;
  bytesCount: number;
  httpEventQueue: Array<Record<string, unknown>>;
  httpBinaryQueue: QueuedBinaryItem[];
  httpBinaryBytes: number;
  reconnectEventQueue: Array<Record<string, unknown>>;
  reconnectBinaryQueue: QueuedBinaryItem[];
  reconnectBinaryBytes: number;
}

interface RoomState {
  code: string;
  senderId: string | null;
  peers: Map<string, PeerClient>;
  clipboardHistory: QueuedClipboardItem[];
  createdAt: number;
  lastActivityAt: number;
}

const rooms = new Map<string, RoomState>();

function clearDisconnectTimer(peer: PeerClient): void {
  if (peer.disconnectTimer) {
    clearTimeout(peer.disconnectTimer);
    peer.disconnectTimer = null;
  }
  peer.detachedAt = null;
}

function sanitizeClientId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  return CLIENT_ID_REGEX.test(cleaned) ? cleaned : null;
}

function deliverJsonToPeer(peer: PeerClient, payload: Record<string, unknown>): void {
  if (peer.transport === 'ws') {
    if (peer.socket && peer.socket.readyState === WebSocket.OPEN) {
      try {
        peer.socket.send(JSON.stringify(payload));
      } catch {
        if (peer.reconnectEventQueue.length >= MAX_HTTP_EVENT_QUEUE) {
          peer.reconnectEventQueue.shift();
        }
        peer.reconnectEventQueue.push(payload);
      }
      return;
    }
    if (peer.detachedAt !== null) {
      if (peer.reconnectEventQueue.length >= MAX_HTTP_EVENT_QUEUE) {
        peer.reconnectEventQueue.shift();
      }
      peer.reconnectEventQueue.push(payload);
    }
    return;
  }
  if (peer.transport === 'http') {
    if (peer.httpEventQueue.length >= MAX_HTTP_EVENT_QUEUE) {
      peer.httpEventQueue.shift();
    }
    peer.httpEventQueue.push(payload);
  }
}

function deliverBinaryToPeer(peer: PeerClient, fromId: string, payload: Buffer): boolean {
  if (peer.transport === 'ws') {
    if (peer.socket && peer.socket.readyState === WebSocket.OPEN) {
      const outbound = encodeRelayFrame(fromId, payload);
      try {
        peer.socket.send(outbound, { binary: true });
        return true;
      } catch {
        // Queue for seamless flush on reconnect
      }
    }
    if (peer.detachedAt !== null) {
      if (peer.reconnectBinaryBytes + payload.length > MAX_RECONNECT_BINARY_QUEUE_BYTES) {
        return false;
      }
      peer.reconnectBinaryQueue.push({ fromId, payload: Buffer.from(payload) });
      peer.reconnectBinaryBytes += payload.length;
      return true;
    }
    return false;
  }
  if (peer.transport === 'http') {
    if (peer.httpBinaryBytes + payload.length > MAX_HTTP_BINARY_QUEUE_BYTES) {
      return false;
    }
    peer.httpBinaryQueue.push({ fromId, payload: Buffer.from(payload) });
    peer.httpBinaryBytes += payload.length;
    return true;
  }
  return false;
}

function flushReconnectQueues(peer: PeerClient): void {
  if (!peer.socket || peer.socket.readyState !== WebSocket.OPEN) return;

  if (peer.reconnectEventQueue.length > 0) {
    const events = peer.reconnectEventQueue.splice(0, peer.reconnectEventQueue.length);
    for (const evt of events) {
      try {
        peer.socket.send(JSON.stringify(evt));
      } catch {
        peer.reconnectEventQueue.unshift(evt);
        return;
      }
    }
  }

  while (peer.reconnectBinaryQueue.length > 0) {
    const item = peer.reconnectBinaryQueue[0];
    const outbound = encodeRelayFrame(item.fromId, item.payload);
    try {
      peer.socket.send(outbound, { binary: true });
      peer.reconnectBinaryQueue.shift();
      peer.reconnectBinaryBytes = Math.max(0, peer.reconnectBinaryBytes - item.payload.length);
    } catch {
      return;
    }
  }
}

function sanitizeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 32);
  return cleaned.length > 0 ? cleaned : fallback;
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 25; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += alphabet[bytes[i] % alphabet.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function createPeerId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

function findPeerByClientId(room: RoomState, clientId: string | null): PeerClient | null {
  if (!clientId) return null;
  for (const peer of room.peers.values()) {
    if (peer.clientId === clientId) return peer;
  }
  return null;
}

function broadcastRoomPresence(room: RoomState): void {
  const peerList = Array.from(room.peers.values()).map((peer) => ({
    id: peer.id,
    role: peer.role,
    label: peer.label,
    joinedAt: peer.joinedAt,
  }));

  for (const peer of room.peers.values()) {
    deliverJsonToPeer(peer, {
      type: 'room:presence',
      roomCode: room.code,
      senderConnected: room.senderId !== null && room.peers.has(room.senderId),
      peers: peerList,
    });
  }
}

function broadcastToRoom(
  room: RoomState,
  sender: PeerClient,
  msgType: 'control' | 'clipboard:broadcast',
  payload: unknown,
  historyId?: string
): number {
  const createdAt = Date.now();
  const itemId =
    typeof historyId === 'string' && historyId.length > 0
      ? historyId.slice(0, 64)
      : `${createdAt}_${createPeerId().slice(0, 8)}`;

  if (msgType === 'clipboard:broadcast') {
    const alreadyExists = room.clipboardHistory.some((item) => item.id === itemId);
    if (!alreadyExists) {
      room.clipboardHistory.push({
        id: itemId,
        fromId: sender.id,
        fromRole: sender.role,
        payload,
        createdAt,
      });
      if (room.clipboardHistory.length > MAX_CLIPBOARD_HISTORY) {
        room.clipboardHistory.splice(0, room.clipboardHistory.length - MAX_CLIPBOARD_HISTORY);
      }
    }
  }

  let delivered = 0;
  for (const other of room.peers.values()) {
    if (other.id === sender.id) continue;
    deliverJsonToPeer(other, {
      type: msgType,
      id: itemId,
      fromId: sender.id,
      fromRole: sender.role,
      payload: payload ?? null,
      createdAt,
    });
    delivered += 1;
  }
  return delivered;
}

function replayClipboardHistory(room: RoomState, peer: PeerClient): void {
  const items = room.clipboardHistory.filter((item) => item.fromId !== peer.id);
  if (items.length === 0) return;
  deliverJsonToPeer(peer, {
    type: 'clipboard:sync',
    roomCode: room.code,
    items,
  });
}

function detachPeerSocket(peer: PeerClient, socket: WebSocket): void {
  if (peer.socket !== socket) return;
  peer.socket = null;
  if (!peer.roomCode) return;
  if (peer.disconnectTimer) return;
  peer.detachedAt = Date.now();
  peer.disconnectTimer = setTimeout(() => {
    peer.disconnectTimer = null;
    if (!peer.socket) {
      removePeerFromRoom(peer);
    }
  }, PEER_RECONNECT_GRACE_MS);
}

function removePeerFromRoom(peer: PeerClient): void {
  clearDisconnectTimer(peer);
  if (!peer.roomCode) return;
  const room = rooms.get(peer.roomCode);
  peer.roomCode = null;
  if (!room) return;

  room.peers.delete(peer.id);
  if (room.senderId === peer.id) {
    room.senderId = null;
  }
  peer.httpEventQueue = [];
  peer.httpBinaryQueue = [];
  peer.httpBinaryBytes = 0;
  peer.reconnectEventQueue = [];
  peer.reconnectBinaryQueue = [];
  peer.reconnectBinaryBytes = 0;
  room.lastActivityAt = Date.now();

  if (room.peers.size === 0) {
    rooms.delete(room.code);
    return;
  }

  for (const other of room.peers.values()) {
    deliverJsonToPeer(other, {
      type: 'peer:left',
      peerId: peer.id,
      role: peer.role,
    });
  }
  broadcastRoomPresence(room);
}

function encodeRelayFrame(senderId: string, opaquePayload: Buffer): Buffer {
  const idBuf = Buffer.from(senderId, 'utf8');
  const out = Buffer.allocUnsafe(1 + idBuf.length + opaquePayload.length);
  out[0] = idBuf.length;
  idBuf.copy(out, 1);
  opaquePayload.copy(out, 1 + idBuf.length);
  return out;
}

function packBinaryBatch(items: QueuedBinaryItem[]): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const idBuf = Buffer.from(item.fromId, 'utf8');
    const header = Buffer.allocUnsafe(1 + idBuf.length + 4);
    header[0] = idBuf.length;
    idBuf.copy(header, 1);
    header.writeUInt32BE(item.payload.length, 1 + idBuf.length);
    parts.push(header, item.payload);
  }
  return Buffer.concat(parts);
}

function parseRelayFrame(data: Buffer): { targetId: string; payload: Buffer } | null {
  if (data.length < 2) return null;
  const idLen = data[0];
  if (idLen === 0 || idLen > 64 || 1 + idLen > data.length) return null;
  const targetId = data.subarray(1, 1 + idLen).toString('utf8');
  const payload = data.subarray(1 + idLen);
  return { targetId, payload };
}

function isJsonRateLimited(peer: PeerClient): boolean {
  const now = Date.now();
  if (now - peer.msgWindowStart > 1000) {
    peer.msgWindowStart = now;
    peer.msgCount = 0;
  }
  peer.msgCount += 1;
  return peer.msgCount > 120;
}

function isBinaryRateLimited(peer: PeerClient, size: number): boolean {
  const now = Date.now();
  if (now - peer.bytesWindowStart > 1000) {
    peer.bytesWindowStart = now;
    peer.bytesCount = 0;
  }
  peer.bytesCount += size;
  return peer.bytesCount > 64 * 1024 * 1024;
}

function createRoomWithPeer(peer: PeerClient, requestedCode?: string): RoomState | null {
  removePeerFromRoom(peer);
  if (rooms.size >= MAX_ROOMS) return null;

  const cleanReq = typeof requestedCode === 'string'
    ? requestedCode.toUpperCase().replace(/[^A-Z0-9]/g, '')
    : '';
  const code = ROOM_CODE_REGEX.test(cleanReq) && !rooms.has(cleanReq)
    ? cleanReq
    : generateRoomCode();

  peer.role = 'sender';
  peer.roomCode = code;
  peer.lastSeenAt = Date.now();

  const room: RoomState = {
    code,
    senderId: peer.id,
    peers: new Map([[peer.id, peer]]),
    clipboardHistory: [],
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function setSecurityHeaders(_req: express.Request, res: express.Response, next: express.NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(setSecurityHeaders);
  app.use(express.json({ limit: '160kb' }));

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  app.get('/api/ping', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activeRooms: rooms.size });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      iceServers: [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
        { urls: ['stun:stun.cloudflare.com:3478'] },
      ],
      maxPeersPerRoom: MAX_PEERS_PER_ROOM,
      relayChunkBytes: 64 * 1024,
      rtcChunkBytes: 64 * 1024,
    });
  });

  app.get('/api/room/:code', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ROOM_CODE_REGEX.test(code)) {
      res.status(400).json({ exists: false, error: 'Invalid room code format.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.json({ exists: false, senderConnected: false, peerCount: 0 });
      return;
    }
    res.json({
      exists: true,
      senderConnected: room.senderId !== null && room.peers.has(room.senderId),
      peerCount: room.peers.size,
      createdAt: room.createdAt,
    });
  });

  // HTTPS fallback endpoints for proxies/networks where WebSocket upgrade is blocked
  app.post('/api/rooms', (req, res) => {
    const peerId = createPeerId();
    const peer: PeerClient = {
      id: peerId,
      clientId: sanitizeClientId(req.body?.clientId),
      role: 'sender',
      transport: 'http',
      socket: null,
      roomCode: null,
      isAlive: true,
      lastSeenAt: Date.now(),
      detachedAt: null,
      disconnectTimer: null,
      label: sanitizeLabel(req.body?.label, 'Sender'),
      joinedAt: Date.now(),
      msgWindowStart: Date.now(),
      msgCount: 0,
      bytesWindowStart: Date.now(),
      bytesCount: 0,
      httpEventQueue: [],
      httpBinaryQueue: [],
      httpBinaryBytes: 0,
      reconnectEventQueue: [],
      reconnectBinaryQueue: [],
      reconnectBinaryBytes: 0,
    };

    const room = createRoomWithPeer(peer, req.body?.roomCode);
    if (!room) {
      res.status(503).json({ error: 'Server is busy. Please try again shortly.' });
      return;
    }
    broadcastRoomPresence(room);
    res.status(201).json({ roomCode: room.code, peerId: peer.id });
  });

  app.post('/api/rooms/:code/join', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ROOM_CODE_REGEX.test(code)) {
      res.status(400).json({ code: 'INVALID_CODE', error: 'Enter a valid 6-character transfer code.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ code: 'ROOM_NOT_FOUND', error: 'No active transfer found for that code.' });
      return;
    }
    if (room.peers.size >= MAX_PEERS_PER_ROOM) {
      res.status(429).json({ code: 'ROOM_FULL', error: 'This transfer room has reached its device limit.' });
      return;
    }

    const peerId = createPeerId();
    const peer: PeerClient = {
      id: peerId,
      clientId: sanitizeClientId(req.body?.clientId),
      role: 'receiver',
      transport: 'http',
      socket: null,
      roomCode: code,
      isAlive: true,
      lastSeenAt: Date.now(),
      detachedAt: null,
      disconnectTimer: null,
      label: sanitizeLabel(req.body?.label, 'Receiver'),
      joinedAt: Date.now(),
      msgWindowStart: Date.now(),
      msgCount: 0,
      bytesWindowStart: Date.now(),
      bytesCount: 0,
      httpEventQueue: [],
      httpBinaryQueue: [],
      httpBinaryBytes: 0,
      reconnectEventQueue: [],
      reconnectBinaryQueue: [],
      reconnectBinaryBytes: 0,
    };

    room.peers.set(peer.id, peer);
    room.lastActivityAt = Date.now();

    for (const other of room.peers.values()) {
      if (other.id === peer.id) continue;
      deliverJsonToPeer(other, {
        type: 'peer:joined',
        peer: {
          id: peer.id,
          role: peer.role,
          label: peer.label,
          joinedAt: peer.joinedAt,
        },
      });
    }
    broadcastRoomPresence(room);

    res.json({ roomCode: code, peerId: peer.id, senderId: room.senderId });
  });

  app.post('/api/rooms/:code/broadcast', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ROOM_CODE_REGEX.test(code)) {
      res.status(400).json({ error: 'Invalid room code.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    const peerId = typeof req.body?.peerId === 'string' ? req.body.peerId : '';
    const sender = room.peers.get(peerId) || findPeerByClientId(room, sanitizeClientId(req.body?.clientId));
    if (!sender) {
      res.status(404).json({ error: 'Peer not found.' });
      return;
    }
    if (isJsonRateLimited(sender)) {
      res.status(429).json({ error: 'Too many messages.' });
      return;
    }
    sender.lastSeenAt = Date.now();
    room.lastActivityAt = Date.now();
    const historyId = typeof req.body?.id === 'string' ? req.body.id : undefined;
    const delivered = broadcastToRoom(room, sender, 'clipboard:broadcast', req.body?.payload ?? null, historyId);
    res.json({ ok: true, delivered });
  });

  app.get('/api/rooms/:code/clipboard', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ROOM_CODE_REGEX.test(code)) {
      res.status(400).json({ error: 'Invalid room code.', items: [] });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.json({ items: [] });
      return;
    }
    const excludeId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
    res.json({ items: room.clipboardHistory.filter((item) => item.fromId !== excludeId) });
  });

  app.post('/api/rooms/:code/leave', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const peerId = typeof req.body?.peerId === 'string' ? req.body.peerId : '';
    const room = rooms.get(code);
    if (room && peerId) {
      const peer = room.peers.get(peerId);
      if (peer) removePeerFromRoom(peer);
    }
    res.json({ ok: true });
  });

  app.get('/api/rooms/:code/events', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room expired or closed.', events: [] });
      return;
    }
    const peer = room.peers.get(peerId);
    if (!peer) {
      res.status(404).json({ error: 'Peer not found.', events: [] });
      return;
    }
    peer.lastSeenAt = Date.now();
    peer.isAlive = true;
    room.lastActivityAt = Date.now();
    const events = peer.httpEventQueue.splice(0, peer.httpEventQueue.length);
    res.json({ events });
  });

  app.post('/api/rooms/:code/message', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const peerId = typeof req.body?.peerId === 'string' ? req.body.peerId : '';
    const targetId = typeof req.body?.targetId === 'string' ? req.body.targetId : '';
    const msgType = typeof req.body?.type === 'string' ? req.body.type : '';
    if (msgType !== 'signal' && msgType !== 'control') {
      res.status(400).json({ error: 'Unsupported message type.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    const sender = room.peers.get(peerId);
    const target = room.peers.get(targetId);
    if (!sender || !target || sender.id === target.id) {
      res.status(404).json({ error: 'Peer not found.' });
      return;
    }
    if (isJsonRateLimited(sender)) {
      res.status(429).json({ error: 'Too many signaling messages.' });
      return;
    }
    sender.lastSeenAt = Date.now();
    room.lastActivityAt = Date.now();
    deliverJsonToPeer(target, {
      type: msgType,
      fromId: sender.id,
      fromRole: sender.role,
      payload: req.body?.payload ?? null,
    });
    res.json({ ok: true });
  });

  app.post(
    '/api/rooms/:code/chunk',
    express.raw({ type: 'application/octet-stream', limit: '512kb' }),
    (req, res) => {
      const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
      const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : '';
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_BINARY_FRAME_BYTES) {
        res.status(400).json({ error: 'Invalid encrypted frame.' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      const sender = room.peers.get(peerId);
      const target = room.peers.get(targetId);
      if (!sender || !target || sender.id === target.id) {
        res.status(404).json({ error: 'Peer not found.' });
        return;
      }
      if (isBinaryRateLimited(sender, body.length)) {
        res.status(429).json({ error: 'Rate limit exceeded.' });
        return;
      }
      sender.lastSeenAt = Date.now();
      room.lastActivityAt = Date.now();
      const delivered = deliverBinaryToPeer(target, sender.id, body);
      if (!delivered) {
        res.status(503).json({ error: 'Receiver buffer full, retry shortly.' });
        return;
      }
      res.json({ ok: true });
    }
  );

  app.get('/api/rooms/:code/chunk', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
    const room = rooms.get(code);
    if (!room) {
      res.status(404).end();
      return;
    }
    const peer = room.peers.get(peerId);
    if (!peer) {
      res.status(404).end();
      return;
    }
    peer.lastSeenAt = Date.now();
    room.lastActivityAt = Date.now();

    if (peer.httpBinaryQueue.length === 0) {
      res.status(204).end();
      return;
    }

    const batch: QueuedBinaryItem[] = [];
    let batchBytes = 0;
    while (peer.httpBinaryQueue.length > 0 && batchBytes < 2 * 1024 * 1024) {
      const next = peer.httpBinaryQueue.shift();
      if (!next) break;
      peer.httpBinaryBytes = Math.max(0, peer.httpBinaryBytes - next.payload.length);
      batch.push(next);
      batchBytes += next.payload.length;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.send(packBinaryBatch(batch));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BINARY_FRAME_BYTES,
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } else if (pathname !== '/__vite_hmr') {
      socket.destroy();
    }
  });

  wss.on('connection', (socket) => {
    let peer: PeerClient = {
      id: createPeerId(),
      clientId: null,
      role: 'receiver',
      transport: 'ws',
      socket,
      roomCode: null,
      isAlive: true,
      lastSeenAt: Date.now(),
      detachedAt: null,
      disconnectTimer: null,
      label: 'Device',
      joinedAt: Date.now(),
      msgWindowStart: Date.now(),
      msgCount: 0,
      bytesWindowStart: Date.now(),
      bytesCount: 0,
      httpEventQueue: [],
      httpBinaryQueue: [],
      httpBinaryBytes: 0,
      reconnectEventQueue: [],
      reconnectBinaryQueue: [],
      reconnectBinaryBytes: 0,
    };

    deliverJsonToPeer(peer, { type: 'welcome', peerId: peer.id });

    socket.on('pong', () => {
      peer.isAlive = true;
      peer.lastSeenAt = Date.now();
    });

    socket.on('message', (raw, isBinary) => {
      peer.lastSeenAt = Date.now();
      peer.isAlive = true;

      if (isBinary) {
        const buffer = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);

        if (buffer.length > MAX_BINARY_FRAME_BYTES) return;
        if (isBinaryRateLimited(peer, buffer.length)) {
          deliverJsonToPeer(peer, { type: 'error', message: 'Transfer rate limit exceeded.' });
          return;
        }
        if (!peer.roomCode) return;
        const room = rooms.get(peer.roomCode);
        if (!room) return;

        const parsed = parseRelayFrame(buffer);
        if (!parsed) return;
        const target = room.peers.get(parsed.targetId);
        if (!target || target.id === peer.id) return;

        room.lastActivityAt = Date.now();
        if (target.transport === 'ws' && target.socket && target.socket.bufferedAmount > 8 * 1024 * 1024) {
          deliverJsonToPeer(peer, { type: 'relay:backpressure', peerId: target.id });
        }
        const ok = deliverBinaryToPeer(target, peer.id, parsed.payload);
        if (!ok) {
          deliverJsonToPeer(peer, { type: 'relay:backpressure', peerId: target.id });
        }
        return;
      }

      if (isJsonRateLimited(peer)) {
        deliverJsonToPeer(peer, { type: 'error', message: 'Too many signaling messages.' });
        return;
      }

      const text = raw.toString();
      if (Buffer.byteLength(text, 'utf8') > MAX_JSON_MESSAGE_BYTES) {
        deliverJsonToPeer(peer, { type: 'error', message: 'Message exceeds maximum size.' });
        return;
      }

      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        message = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = typeof message.type === 'string' ? message.type : '';

      if (msgType === 'ping') {
        deliverJsonToPeer(peer, { type: 'pong', ts: Date.now() });
        return;
      }

      if (msgType === 'room:create') {
        const reqClientId = sanitizeClientId(message.clientId);
        const cleanReq =
          typeof message.roomCode === 'string'
            ? message.roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '')
            : '';
        const existingRoom = ROOM_CODE_REGEX.test(cleanReq) ? rooms.get(cleanReq) : undefined;
        const existingPeer = existingRoom ? findPeerByClientId(existingRoom, reqClientId) : null;

        // Seamless host reconnect without dropping in-flight room state
        if (existingRoom && existingPeer) {
          clearDisconnectTimer(existingPeer);
          if (existingPeer.socket && existingPeer.socket !== socket) {
            try {
              existingPeer.socket.close();
            } catch {
              // Ignore
            }
          }
          existingPeer.socket = socket;
          existingPeer.isAlive = true;
          existingPeer.lastSeenAt = Date.now();
          existingPeer.label = sanitizeLabel(message.label, existingPeer.label);
          if (!existingRoom.senderId) existingRoom.senderId = existingPeer.id;
          peer = existingPeer;
          deliverJsonToPeer(peer, {
            type: 'room:created',
            roomCode: existingRoom.code,
            peerId: peer.id,
            resumed: true,
          });
          flushReconnectQueues(peer);
          replayClipboardHistory(existingRoom, peer);
          broadcastRoomPresence(existingRoom);
          return;
        }

        peer.clientId = reqClientId;
        peer.label = sanitizeLabel(message.label, 'Sender');
        const room = createRoomWithPeer(
          peer,
          typeof message.roomCode === 'string' ? message.roomCode : undefined
        );
        if (!room) {
          deliverJsonToPeer(peer, { type: 'error', message: 'Server is busy. Please try again shortly.' });
          return;
        }
        deliverJsonToPeer(peer, {
          type: 'room:created',
          roomCode: room.code,
          peerId: peer.id,
          resumed: false,
        });
        broadcastRoomPresence(room);
        return;
      }

      if (msgType === 'room:join') {
        const code =
          typeof message.roomCode === 'string'
            ? message.roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '')
            : '';

        if (!ROOM_CODE_REGEX.test(code)) {
          deliverJsonToPeer(peer, { type: 'error', code: 'INVALID_CODE', message: 'Enter a valid 6-character transfer code.' });
          return;
        }

        let room = rooms.get(code);
        // Auto-create persistent pairing rooms when requested by paired clients
        if (!room && message.autoCreate === true) {
          peer.clientId = sanitizeClientId(message.clientId);
          peer.label = sanitizeLabel(message.label, 'Device');
          const created = createRoomWithPeer(peer, code);
          if (!created) {
            deliverJsonToPeer(peer, { type: 'error', message: 'Server is busy. Please try again shortly.' });
            return;
          }
          room = created;
          deliverJsonToPeer(peer, {
            type: 'room:joined',
            roomCode: code,
            peerId: peer.id,
            senderId: room.senderId,
            resumed: false,
          });
          broadcastRoomPresence(room);
          return;
        }

        if (!room) {
          deliverJsonToPeer(peer, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'No active transfer found for that code.' });
          return;
        }

        const reqClientId = sanitizeClientId(message.clientId);
        const existingPeer = findPeerByClientId(room, reqClientId);
        if (existingPeer) {
          clearDisconnectTimer(existingPeer);
          if (existingPeer.socket && existingPeer.socket !== socket) {
            try {
              existingPeer.socket.close();
            } catch {
              // Ignore
            }
          }
          existingPeer.socket = socket;
          existingPeer.isAlive = true;
          existingPeer.lastSeenAt = Date.now();
          existingPeer.label = sanitizeLabel(message.label, existingPeer.label);
          peer = existingPeer;
          room.lastActivityAt = Date.now();
          deliverJsonToPeer(peer, {
            type: 'room:joined',
            roomCode: code,
            peerId: peer.id,
            senderId: room.senderId,
            resumed: true,
          });
          flushReconnectQueues(peer);
          replayClipboardHistory(room, peer);
          broadcastRoomPresence(room);
          return;
        }

        if (room.peers.size >= MAX_PEERS_PER_ROOM && !room.peers.has(peer.id)) {
          deliverJsonToPeer(peer, { type: 'error', code: 'ROOM_FULL', message: 'This transfer room has reached its device limit.' });
          return;
        }

        removePeerFromRoom(peer);
        peer.clientId = reqClientId;
        peer.role = 'receiver';
        peer.label = sanitizeLabel(message.label, 'Receiver');
        peer.roomCode = code;
        room.peers.set(peer.id, peer);
        room.lastActivityAt = Date.now();

        deliverJsonToPeer(peer, {
          type: 'room:joined',
          roomCode: code,
          peerId: peer.id,
          senderId: room.senderId,
          resumed: false,
        });

        for (const other of room.peers.values()) {
          if (other.id === peer.id) continue;
          deliverJsonToPeer(other, {
            type: 'peer:joined',
            peer: {
              id: peer.id,
              role: peer.role,
              label: peer.label,
              joinedAt: peer.joinedAt,
            },
          });
        }
        replayClipboardHistory(room, peer);
        broadcastRoomPresence(room);
        return;
      }

      if (msgType === 'room:leave') {
        removePeerFromRoom(peer);
        return;
      }

      if (msgType === 'clipboard:sync') {
        if (!peer.roomCode) return;
        const room = rooms.get(peer.roomCode);
        if (!room) return;
        replayClipboardHistory(room, peer);
        return;
      }

      if (msgType === 'clipboard:broadcast') {
        if (!peer.roomCode) return;
        const room = rooms.get(peer.roomCode);
        if (!room) return;
        room.lastActivityAt = Date.now();
        const historyId = typeof message.id === 'string' ? message.id : undefined;
        const delivered = broadcastToRoom(
          room,
          peer,
          'clipboard:broadcast',
          message.payload ?? null,
          historyId
        );
        deliverJsonToPeer(peer, {
          type: 'clipboard:ack',
          id: historyId ?? null,
          delivered,
        });
        return;
      }

      if (msgType === 'signal' || msgType === 'control') {
        if (!peer.roomCode) return;
        const room = rooms.get(peer.roomCode);
        if (!room) return;
        const targetId = typeof message.targetId === 'string' ? message.targetId : '';
        room.lastActivityAt = Date.now();

        if (msgType === 'control' && (message.broadcast === true || targetId === '*')) {
          broadcastToRoom(room, peer, 'control', message.payload ?? null);
          return;
        }

        const target = room.peers.get(targetId);
        if (!target || target.id === peer.id) return;

        deliverJsonToPeer(target, {
          type: msgType,
          fromId: peer.id,
          fromRole: peer.role,
          payload: message.payload ?? null,
        });
        return;
      }
    });

    socket.on('close', () => {
      detachPeerSocket(peer, socket);
    });

    socket.on('error', () => {
      detachPeerSocket(peer, socket);
    });
  });

  const maintenanceTimer = setInterval(() => {
    const now = Date.now();

    for (const [code, room] of rooms.entries()) {
      for (const peer of Array.from(room.peers.values())) {
        if (peer.transport === 'ws') {
          if (!peer.socket) {
            if (peer.detachedAt !== null && now - peer.detachedAt > PEER_RECONNECT_GRACE_MS) {
              removePeerFromRoom(peer);
            }
            continue;
          }
          if (!peer.isAlive) {
            const deadSocket = peer.socket;
            detachPeerSocket(peer, deadSocket);
            deadSocket.terminate();
            continue;
          }
          peer.isAlive = false;
          if (peer.socket.readyState === WebSocket.OPEN) {
            peer.socket.ping();
          }
        } else if (peer.transport === 'http') {
          if (now - peer.lastSeenAt > HTTP_PEER_STALE_MS) {
            removePeerFromRoom(peer);
          }
        }
      }

      if (room.peers.size === 0 || now - room.lastActivityAt > ROOM_IDLE_TTL_MS) {
        for (const peer of room.peers.values()) {
          clearDisconnectTimer(peer);
          deliverJsonToPeer(peer, { type: 'room:expired', roomCode: code });
          peer.roomCode = null;
        }
        rooms.delete(code);
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => clearInterval(maintenanceTimer));

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const enableHmr = process.env.ENABLE_HMR === 'true' && process.env.DISABLE_HMR !== 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: enableHmr ? { server, path: '/__vite_hmr' } : false,
        ws: enableHmr ? undefined : false,
      },
      appType: 'spa',
    });

    if (!enableHmr) {
      // Vite 8 still injects /@vite/client with hmrPort=24678 when hmr/ws are false,
      // causing "[vite] failed to connect to websocket" unhandled rejections in cloud previews.
      // Preserve all Vite client exports (updateStyle, removeStyle, createHotContext, etc.)
      // while skipping only the dead HMR WebSocket connect call.
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const transformed = await vite.transformRequest('/@vite/client');
          if (!transformed?.code) {
            next();
            return;
          }
          const patched = transformed.code.replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);?/g,
            'void 0;'
          );
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.send(patched);
        } catch {
          next();
        }
      });
    }

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const indexHtml = path.resolve(distDir, 'index.html');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SharePro listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err: unknown) => {
  console.error('Failed to start SharePro server:', err);
  process.exit(1);
});
