export type WsConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'closed'
  | 'unavailable';

export interface WsClipboardBroadcastItem {
  id: string;
  fromId: string;
  fromRole?: 'sender' | 'receiver';
  payload: unknown;
  createdAt: number;
}

export interface WsPeerSummary {
  id: string;
  role: 'sender' | 'receiver';
  label: string;
  joinedAt: number;
}

export interface ShareWsClientOptions {
  roomCode: string;
  clientId: string;
  label: string;
  role: 'host' | 'guest';
  autoCreate?: boolean;
  onStateChange?: (state: WsConnectionState) => void;
  onPresence?: (peers: WsPeerSummary[]) => void;
  onClipboardBroadcast?: (item: WsClipboardBroadcastItem) => void;
  onControl?: (fromId: string, payload: unknown) => void;
  onSignal?: (fromId: string, payload: unknown) => void;
  onBinary?: (fromId: string, payload: Uint8Array) => void;
}

const MAX_PENDING_MESSAGES = 200;
const HEARTBEAT_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 6_000;
const BASE_BACKOFF_MS = 400;

function normalizeToWsUrl(rawUrl: string, appendWsPath: boolean): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    if (appendWsPath && (parsed.pathname === '/' || parsed.pathname === '')) {
      parsed.pathname = '/ws';
      parsed.search = '';
      parsed.hash = '';
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveSignalingWsUrl(): string | null {
  if (typeof window === 'undefined') return null;

  const explicitWsUrl = (import.meta.env.VITE_SIGNALING_WS_URL as string | undefined)?.trim();
  if (explicitWsUrl) {
    return normalizeToWsUrl(explicitWsUrl, false);
  }

  // Match Desktop/EXE builds that already configure VITE_PUBLIC_URL for the web app origin
  const publicUrl = (import.meta.env.VITE_PUBLIC_URL as string | undefined)?.trim();
  if (publicUrl) {
    return normalizeToWsUrl(publicUrl, true);
  }

  const { protocol, hostname, host } = window.location;
  // Android WebView serves local bundled assets from appassets.androidplatform.net (no WS backend there)
  if (
    protocol === 'file:' ||
    protocol === 'capacitor:' ||
    hostname === 'appassets.androidplatform.net'
  ) {
    return null;
  }
  if (protocol === 'http:' || protocol === 'https:') {
    const wsProto = protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${host}/ws`;
  }
  return null;
}

function resolveHttpBaseFromWs(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  parsed.pathname = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

function decodeRelayFrame(buffer: ArrayBuffer): { fromId: string; payload: Uint8Array } | null {
  const view = new Uint8Array(buffer);
  if (view.byteLength < 2) return null;
  const idLen = view[0];
  if (idLen === 0 || idLen > 64 || 1 + idLen > view.byteLength) return null;
  const fromId = new TextDecoder().decode(view.subarray(1, 1 + idLen));
  const payload = view.subarray(1 + idLen);
  return { fromId, payload };
}

/**
 * Reconnecting WebSocket client used for instant zero-latency clipboard broadcasts,
 * presence sync, and optional binary relay framing alongside Firestore.
 * - Uses persistent clientId so the server seamlessly resumes rooms after mobile network blips.
 * - Queues outbound JSON packets while disconnected and flushes on reconnect.
 * - Reconnects immediately on browser `online`, `visibilitychange`, and Android `sharepro:resume`.
 */
export class ShareWsClient {
  private opts: ShareWsClientOptions;
  private wsUrl: string | null;
  private httpBase: string | null;
  private socket: WebSocket | null = null;
  private state: WsConnectionState = 'idle';
  private closed = false;
  private joined = false;
  private serverPeerId: string | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pongTimer: number | null = null;
  private pendingJsonQueue: Array<Record<string, unknown>> = [];
  private seenBroadcastIds = new Set<string>();
  private cleanupWindowListeners: (() => void) | null = null;

  constructor(opts: ShareWsClientOptions) {
    this.opts = opts;
    this.wsUrl = resolveSignalingWsUrl();
    this.httpBase = this.wsUrl ? resolveHttpBaseFromWs(this.wsUrl) : null;
  }

  get currentState(): WsConnectionState {
    return this.state;
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN && this.joined;
  }

  get isAvailable(): boolean {
    return this.wsUrl !== null;
  }

  get peerId(): string | null {
    return this.serverPeerId;
  }

  updateLabel(label: string): void {
    this.opts.label = label;
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.opts.onStateChange?.(next);
  }

  private attachWindowListeners(): void {
    if (this.cleanupWindowListeners || typeof window === 'undefined') return;

    const triggerImmediateReconnect = () => {
      if (this.closed || !this.wsUrl) return;
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.sendRaw({ type: 'ping' });
        this.sendRaw({ type: 'clipboard:sync' });
        return;
      }
      this.reconnectAttempt = 0;
      this.clearTimers();
      this.openSocket(true);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerImmediateReconnect();
      }
    };

    window.addEventListener('online', triggerImmediateReconnect);
    window.addEventListener('sharepro:resume', triggerImmediateReconnect);
    document.addEventListener('visibilitychange', onVisibility);

    this.cleanupWindowListeners = () => {
      window.removeEventListener('online', triggerImmediateReconnect);
      window.removeEventListener('sharepro:resume', triggerImmediateReconnect);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  connect(): void {
    if (this.closed) return;
    if (!this.wsUrl) {
      this.setState('unavailable');
      return;
    }
    this.attachWindowListeners();
    this.openSocket(false);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.wsUrl || this.reconnectTimer !== null) return;
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    this.setState('reconnecting');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) {
        this.openSocket(true);
      }
    }, exp + jitter);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = window.setInterval(() => {
      if (this.closed || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
      this.sendRaw({ type: 'ping' });
      if (this.pongTimer !== null) {
        window.clearTimeout(this.pongTimer);
      }
      this.pongTimer = window.setTimeout(() => {
        // Dead half-open mobile TCP connection — force clean reconnect
        if (this.socket && this.socket.readyState === WebSocket.OPEN) {
          try {
            this.socket.close();
          } catch {
            // Ignore
          }
        }
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private openSocket(isRetry: boolean): void {
    if (this.closed || !this.wsUrl) return;
    if (this.socket) {
      try {
        this.socket.onopen = null;
        this.socket.onmessage = null;
        this.socket.onclose = null;
        this.socket.onerror = null;
        this.socket.close();
      } catch {
        // Ignore
      }
      this.socket = null;
    }
    this.joined = false;
    this.setState(isRetry ? 'reconnecting' : 'connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
      ws.binaryType = 'arraybuffer';
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed || this.socket !== ws) {
        ws.close();
        return;
      }
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      // Always join/resume the room immediately with our stable clientId
      if (this.opts.role === 'host') {
        this.sendRaw({
          type: 'room:create',
          roomCode: this.opts.roomCode,
          clientId: this.opts.clientId,
          label: this.opts.label,
        });
      } else {
        this.sendRaw({
          type: 'room:join',
          roomCode: this.opts.roomCode,
          clientId: this.opts.clientId,
          label: this.opts.label,
          autoCreate: this.opts.autoCreate === true,
        });
      }
    };

    ws.onmessage = (event) => {
      if (this.closed || this.socket !== ws) return;

      if (event.data instanceof ArrayBuffer) {
        const parsed = decodeRelayFrame(event.data);
        if (parsed) {
          this.opts.onBinary?.(parsed.fromId, parsed.payload);
        }
        return;
      }

      if (typeof event.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'pong') {
        if (this.pongTimer !== null) {
          window.clearTimeout(this.pongTimer);
          this.pongTimer = null;
        }
        return;
      }

      if (type === 'welcome' && typeof msg.peerId === 'string') {
        if (!this.serverPeerId) this.serverPeerId = msg.peerId;
        return;
      }

      if (type === 'room:created' || type === 'room:joined') {
        if (typeof msg.peerId === 'string') {
          this.serverPeerId = msg.peerId;
        }
        this.joined = true;
        this.setState('open');
        this.flushPendingQueue();
        this.sendRaw({ type: 'clipboard:sync' });
        return;
      }

      if (type === 'room:presence' && Array.isArray(msg.peers)) {
        this.opts.onPresence?.(msg.peers as WsPeerSummary[]);
        return;
      }

      if (type === 'clipboard:broadcast') {
        const id = typeof msg.id === 'string' ? msg.id : '';
        if (id && this.seenBroadcastIds.has(id)) return;
        if (id) {
          this.seenBroadcastIds.add(id);
          if (this.seenBroadcastIds.size > 200) {
            const first = this.seenBroadcastIds.values().next().value;
            if (first) this.seenBroadcastIds.delete(first);
          }
        }
        this.opts.onClipboardBroadcast?.({
          id,
          fromId: typeof msg.fromId === 'string' ? msg.fromId : '',
          fromRole:
            msg.fromRole === 'sender' || msg.fromRole === 'receiver' ? msg.fromRole : undefined,
          payload: msg.payload ?? null,
          createdAt: typeof msg.createdAt === 'number' ? msg.createdAt : Date.now(),
        });
        return;
      }

      if (type === 'clipboard:sync' && Array.isArray(msg.items)) {
        for (const rawItem of msg.items) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as Partial<WsClipboardBroadcastItem>;
          if (!item.id || this.seenBroadcastIds.has(item.id)) continue;
          this.seenBroadcastIds.add(item.id);
          if (this.seenBroadcastIds.size > 200) {
            const first = this.seenBroadcastIds.values().next().value;
            if (first) this.seenBroadcastIds.delete(first);
          }
          this.opts.onClipboardBroadcast?.({
            id: item.id,
            fromId: typeof item.fromId === 'string' ? item.fromId : '',
            fromRole: item.fromRole,
            payload: item.payload ?? null,
            createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
          });
        }
        return;
      }

      if (type === 'control' && typeof msg.fromId === 'string') {
        this.opts.onControl?.(msg.fromId, msg.payload ?? null);
        return;
      }

      if (type === 'signal' && typeof msg.fromId === 'string') {
        this.opts.onSignal?.(msg.fromId, msg.payload ?? null);
        return;
      }
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.joined = false;
      if (this.pongTimer !== null) {
        window.clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect scheduling cleanly
    };
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private flushPendingQueue(): void {
    if (!this.isOpen) return;
    while (this.pendingJsonQueue.length > 0) {
      const next = this.pendingJsonQueue[0];
      if (!this.sendRaw(next)) break;
      this.pendingJsonQueue.shift();
    }
  }

  private queueOrSend(payload: Record<string, unknown>): boolean {
    if (this.isOpen && this.sendRaw(payload)) {
      return true;
    }
    if (!this.wsUrl || this.closed) return false;
    if (this.pendingJsonQueue.length >= MAX_PENDING_MESSAGES) {
      this.pendingJsonQueue.shift();
    }
    this.pendingJsonQueue.push(payload);
    return false;
  }

  /**
   * Immediately broadcasts an encrypted clipboard envelope across all connected peers in the room.
   * Falls back to HTTP POST /api/rooms/:code/broadcast if the WebSocket is temporarily reconnecting.
   */
  broadcastClipboard(id: string, payload: unknown): boolean {
    const sentViaWs = this.queueOrSend({
      type: 'clipboard:broadcast',
      id,
      payload,
    });
    if (!sentViaWs && this.httpBase && !this.closed) {
      void fetch(`${this.httpBase}/api/rooms/${encodeURIComponent(this.opts.roomCode)}/broadcast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: this.serverPeerId ?? '',
          clientId: this.opts.clientId,
          id,
          payload,
        }),
      }).catch(() => {});
    }
    return sentViaWs;
  }

  sendBroadcastControl(payload: unknown): boolean {
    return this.queueOrSend({
      type: 'control',
      broadcast: true,
      targetId: '*',
      payload,
    });
  }

  requestClipboardSync(): void {
    if (this.isOpen) {
      this.sendRaw({ type: 'clipboard:sync' });
    }
  }

  close(): void {
    this.closed = true;
    this.joined = false;
    this.clearTimers();
    this.cleanupWindowListeners?.();
    this.cleanupWindowListeners = null;
    this.pendingJsonQueue = [];
    if (this.socket) {
      try {
        if (this.socket.readyState === WebSocket.OPEN) {
          this.socket.send(JSON.stringify({ type: 'room:leave' }));
        }
        this.socket.close();
      } catch {
        // Ignore
      }
      this.socket = null;
    }
    this.setState('closed');
  }
}
