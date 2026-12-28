import type { HistoryEntry, PairedDevice } from '../types/share';

const HISTORY_KEY = 'sharepro.transferHistory.v1';
const THEME_KEY = 'sharepro.theme.v1';
const MAX_HISTORY_ENTRIES = 60;

export function loadTransferHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is HistoryEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as HistoryEntry).id === 'string' &&
        typeof (item as HistoryEntry).roomCode === 'string' &&
        Array.isArray((item as HistoryEntry).fileNames)
    );
  } catch {
    return [];
  }
}

export function appendTransferHistory(entry: HistoryEntry): HistoryEntry[] {
  const existing = loadTransferHistory().filter((item) => item.id !== entry.id);
  const next = [entry, ...existing].slice(0, MAX_HISTORY_ENTRIES);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota issues
  }
  return next;
}

export function removeHistoryEntry(id: string): HistoryEntry[] {
  const next = loadTransferHistory().filter((item) => item.id !== id);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore
  }
  return next;
}

export function clearTransferHistory(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Ignore
  }
}

export function loadThemePreference(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Ignore
  }
  return 'light';
}

export function saveThemePreference(theme: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore
  }
}

const DEVICE_ID_KEY = 'sharepro.deviceId.v1';
const DEVICE_NAME_KEY = 'sharepro.deviceName.v1';
const PAIRED_DEVICE_KEY = 'sharepro.pairedDevice.v1';

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,40}$/.test(existing)) return existing;
  } catch {
    // Ignore
  }
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < bytes.length; i++) {
    id += chars[bytes[i] % chars.length];
  }
  try {
    localStorage.setItem(DEVICE_ID_KEY, id);
  } catch {
    // Ignore
  }
  return id;
}

export function loadCustomDeviceName(): string | null {
  try {
    const raw = localStorage.getItem(DEVICE_NAME_KEY);
    if (!raw) return null;
    const cleaned = raw.trim().slice(0, 32);
    return cleaned.length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

export function saveCustomDeviceName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 32);
  try {
    if (cleaned) {
      localStorage.setItem(DEVICE_NAME_KEY, cleaned);
    } else {
      localStorage.removeItem(DEVICE_NAME_KEY);
    }
  } catch {
    // Ignore
  }
  return cleaned;
}

export function loadPairedDevice(): PairedDevice | null {
  try {
    const raw = localStorage.getItem(PAIRED_DEVICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PairedDevice>;
    if (
      parsed &&
      typeof parsed.linkCode === 'string' &&
      /^[A-Z0-9]{6}$/.test(parsed.linkCode) &&
      typeof parsed.sharedKeyBase64 === 'string' &&
      parsed.sharedKeyBase64.length >= 20 &&
      typeof parsed.remoteName === 'string' &&
      (parsed.myRole === 'host' || parsed.myRole === 'guest')
    ) {
      return {
        linkCode: parsed.linkCode,
        sharedKeyBase64: parsed.sharedKeyBase64,
        remoteDeviceId: typeof parsed.remoteDeviceId === 'string' ? parsed.remoteDeviceId : '',
        remoteName: parsed.remoteName.trim().slice(0, 32) || 'Paired Device',
        remoteType: parsed.remoteType === 'mobile' || parsed.remoteType === 'desktop' ? parsed.remoteType : undefined,
        myRole: parsed.myRole,
        pairedAt: typeof parsed.pairedAt === 'number' ? parsed.pairedAt : Date.now(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function savePairedDevice(device: PairedDevice): void {
  try {
    localStorage.setItem(PAIRED_DEVICE_KEY, JSON.stringify(device));
  } catch {
    // Ignore
  }
}

export function clearPairedDevice(): void {
  try {
    localStorage.removeItem(PAIRED_DEVICE_KEY);
  } catch {
    // Ignore
  }
}

const SOUND_ENABLED_KEY = 'sharepro.soundEnabled.v1';

export function loadSoundEnabled(): boolean {
  try {
    const raw = localStorage.getItem(SOUND_ENABLED_KEY);
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // Ignore
  }
  return true;
}

export function saveSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SOUND_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore
  }
}

const TURBO_ENABLED_KEY = 'sharepro.turboMode.v1';

export function loadTurboEnabled(): boolean {
  try {
    const raw = localStorage.getItem(TURBO_ENABLED_KEY);
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // Ignore
  }
  return false;
}

export function saveTurboEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(TURBO_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore
  }
}

const SHARED_TEXTS_KEY = 'sharepro.sharedTexts.v1';
const MAX_SHARED_TEXT_ENTRIES = 50;

export function loadSharedTexts(): import('../types/share').SharedTextMessage[] {
  try {
    const raw = localStorage.getItem(SHARED_TEXTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is import('../types/share').SharedTextMessage =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as import('../types/share').SharedTextMessage).id === 'string' &&
        typeof (item as import('../types/share').SharedTextMessage).text === 'string' &&
        ((item as import('../types/share').SharedTextMessage).direction === 'sent' ||
          (item as import('../types/share').SharedTextMessage).direction === 'received')
    );
  } catch {
    return [];
  }
}

export function appendSharedText(
  entry: import('../types/share').SharedTextMessage
): import('../types/share').SharedTextMessage[] {
  const existing = loadSharedTexts().filter((item) => item.id !== entry.id);
  const next = [entry, ...existing].slice(0, MAX_SHARED_TEXT_ENTRIES);
  try {
    localStorage.setItem(SHARED_TEXTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota issues
  }
  return next;
}

export function removeSharedText(id: string): import('../types/share').SharedTextMessage[] {
  const next = loadSharedTexts().filter((item) => item.id !== id);
  try {
    localStorage.setItem(SHARED_TEXTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore
  }
  return next;
}

export function clearSharedTexts(): void {
  try {
    localStorage.removeItem(SHARED_TEXTS_KEY);
  } catch {
    // Ignore
  }
}
