export type CapabilityState = 'granted' | 'prompt' | 'denied' | 'unsupported';

export interface TurboPermissionStatus {
  wakeLock: CapabilityState;
  persistentStorage: CapabilityState;
  lanReady: CapabilityState;
  notifications: CapabilityState;
  networkHint: string | null;
}

interface NetworkInformationLike {
  type?: string;
  effectiveType?: string;
}

function readNetworkHint(): string | null {
  const nav = navigator as Navigator & { connection?: NetworkInformationLike };
  const conn = nav.connection;
  if (!conn) return null;
  if (conn.type === 'wifi') return 'Wi-Fi connected';
  if (conn.type === 'ethernet') return 'Ethernet connected';
  if (conn.type === 'cellular') return 'Mobile data active';
  if (conn.effectiveType) return `${conn.effectiveType.toUpperCase()} network`;
  return null;
}

/**
 * Probes whether the browser can gather local LAN / host ICE candidates
 * for direct Wi-Fi or mobile hotspot transfers.
 */
async function probeLanCandidateSupport(): Promise<CapabilityState> {
  if (typeof RTCPeerConnection === 'undefined') return 'unsupported';
  let pc: RTCPeerConnection | null = null;
  try {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel('lan-probe');
    const foundHost = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (val: boolean) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const timer = window.setTimeout(() => done(false), 900);
      pc!.onicecandidate = (event) => {
        if (!event.candidate) {
          window.clearTimeout(timer);
          done(false);
          return;
        }
        const cand = event.candidate.candidate || '';
        if (cand.includes('typ host')) {
          window.clearTimeout(timer);
          done(true);
        }
      };
      pc!.createOffer()
        .then((offer) => pc!.setLocalDescription(offer))
        .catch(() => {
          window.clearTimeout(timer);
          done(false);
        });
    });
    return foundHost ? 'granted' : 'prompt';
  } catch {
    return 'unsupported';
  } finally {
    try {
      pc?.close();
    } catch {
      // Ignore probe cleanup errors
    }
  }
}

export async function readTurboPermissionStatus(): Promise<TurboPermissionStatus> {
  const wakeLock: CapabilityState =
    typeof navigator !== 'undefined' && 'wakeLock' in navigator && Boolean(navigator.wakeLock)
      ? 'granted'
      : 'unsupported';

  let persistentStorage: CapabilityState = 'unsupported';
  if (typeof navigator !== 'undefined' && navigator.storage?.persisted) {
    try {
      const persisted = await navigator.storage.persisted();
      persistentStorage = persisted ? 'granted' : 'prompt';
    } catch {
      persistentStorage = 'unsupported';
    }
  }

  let notifications: CapabilityState = 'unsupported';
  if (typeof Notification !== 'undefined') {
    if (Notification.permission === 'granted') notifications = 'granted';
    else if (Notification.permission === 'denied') notifications = 'denied';
    else notifications = 'prompt';
  }

  const lanReady = await probeLanCandidateSupport();

  return {
    wakeLock,
    persistentStorage,
    lanReady,
    notifications,
    networkHint: readNetworkHint(),
  };
}

/**
 * Requests all real browser permissions that improve speed & reliability
 * during large Wi-Fi / Hotspot Direct LAN transfers.
 */
export async function requestTurboPermissions(): Promise<TurboPermissionStatus> {
  let wakeLock: CapabilityState = 'unsupported';
  if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && navigator.wakeLock) {
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      wakeLock = 'granted';
      await sentinel.release().catch(() => {});
    } catch {
      wakeLock = 'denied';
    }
  }

  let persistentStorage: CapabilityState = 'unsupported';
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    try {
      const granted = await navigator.storage.persist();
      persistentStorage = granted ? 'granted' : 'prompt';
    } catch {
      persistentStorage = 'unsupported';
    }
  }

  let notifications: CapabilityState = 'unsupported';
  if (typeof Notification !== 'undefined') {
    if (Notification.permission === 'granted') {
      notifications = 'granted';
    } else if (Notification.permission === 'denied') {
      notifications = 'denied';
    } else {
      try {
        const res = await Notification.requestPermission();
        notifications = res === 'granted' ? 'granted' : res === 'denied' ? 'denied' : 'prompt';
      } catch {
        notifications = 'prompt';
      }
    }
  }

  const lanReady = await probeLanCandidateSupport();

  return {
    wakeLock,
    persistentStorage,
    lanReady,
    notifications,
    networkHint: readNetworkHint(),
  };
}
