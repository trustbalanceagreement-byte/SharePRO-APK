import type { FilePresetCategory, QueuedFile } from '../types/share';

export const PRESET_CATEGORIES: Array<{
  id: FilePresetCategory;
  label: string;
  accept: string;
}> = [
  { id: 'photos', label: 'Photos', accept: 'image/*' },
  { id: 'videos', label: 'Videos', accept: 'video/*' },
  {
    id: 'documents',
    label: 'Documents',
    accept: '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md,.csv,.rtf',
  },
  { id: 'archives', label: 'Archives', accept: '.zip,.rar,.7z,.tar,.gz,.bz2' },
  { id: 'audio', label: 'Audio', accept: 'audio/*' },
  { id: 'other', label: 'Other', accept: '*/*' },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[exp]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatRoomCode(code: string): string {
  const clean = normalizeRoomCode(code);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3, 6)}`;
}

export function normalizeRoomCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? 'download';
  const cleaned = base.replace(/[\u0000-\u001F\u007F<>:"|?*]/g, '_').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : 'download';
}

export function getFileCategory(mime: string, name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'heic'].includes(ext)) return 'Image';
  if (mime.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) return 'Video';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg'].includes(ext)) return 'Audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2'].includes(ext)) return 'Archive';
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf'].includes(ext)) return 'Document';
  if (['dmg', 'exe', 'msi', 'apk', 'ipa', 'deb', 'rpm'].includes(ext)) return 'Installer';
  if (['ts', 'tsx', 'js', 'json', 'py', 'html', 'css', 'rs', 'go', 'java', 'cpp'].includes(ext)) return 'Code';
  return 'File';
}

export function getPresetCategory(mime: string, name: string): FilePresetCategory {
  const cat = getFileCategory(mime, name);
  if (cat === 'Image') return 'photos';
  if (cat === 'Video') return 'videos';
  if (cat === 'Document') return 'documents';
  if (cat === 'Archive') return 'archives';
  if (cat === 'Audio') return 'audio';
  return 'other';
}

export function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function detectDeviceType(labelOrUa?: string): 'mobile' | 'desktop' {
  const source =
    labelOrUa && labelOrUa.trim().length > 0
      ? labelOrUa
      : typeof navigator !== 'undefined'
        ? navigator.userAgent
        : '';
  if (/iPhone|iPad|Android|Mobile|Galaxy|Pixel|Redmi|POCO|OnePlus|Xiaomi|Vivo|Oppo|Realme|Phone/i.test(source)) {
    return 'mobile';
  }
  return 'desktop';
}

export function detectDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Device';
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  const androidMatch = ua.match(/Android\s[\d.]+;\s*([^;)]+?)(?:\sBuild\/|\))/i);
  if (androidMatch && androidMatch[1]) {
    const rawModel = androidMatch[1].trim().replace(/;\s*wv/i, '').slice(0, 28);
    if (rawModel && rawModel.toLowerCase() !== 'k' && rawModel.toLowerCase() !== 'mobile') {
      return rawModel;
    }
  }
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows NT/i.test(ua)) return 'Windows PC';
  if (/CrOS/i.test(ua)) return 'Chromebook';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Browser';
}

export async function detectDetailedDeviceName(): Promise<string> {
  if (typeof navigator === 'undefined') return 'Device';
  const fallback = detectDeviceLabel();
  try {
    const nav = navigator as Navigator & {
      userAgentData?: {
        platform?: string;
        mobile?: boolean;
        getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string; platform?: string }>;
      };
    };
    const uaData = nav.userAgentData;
    if (uaData?.getHighEntropyValues) {
      const info = await uaData.getHighEntropyValues(['model', 'platform']);
      const model = info.model?.trim();
      const platform = info.platform?.trim() || uaData.platform?.trim() || '';
      if (model && model.length >= 2) {
        return model.slice(0, 32);
      }
      if (/windows/i.test(platform)) return 'Windows PC';
      if (/mac/i.test(platform)) return 'Mac';
      if (/android/i.test(platform)) return 'Android Phone';
      if (/chrome/i.test(platform)) return 'Chromebook';
      if (/linux/i.test(platform)) return 'Linux PC';
    }
  } catch {
    // Fallback to UA string detection
  }
  return fallback;
}


export function filesToQueuedItems(files: File[], relativePaths?: string[]): QueuedFile[] {
  return files.map((file, idx) => {
    const id = `${file.name}-${file.size}-${file.lastModified}-${crypto.randomUUID().slice(0, 8)}`;
    const relativePath = relativePaths?.[idx] || (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    return {
      id,
      file,
      name: file.name,
      relativePath,
      size: file.size,
      type: file.type || 'application/octet-stream',
    };
  });
}

// Recursively traverse dropped DataTransfer items so full files and folders work reliably across all browsers
export async function readDroppedFiles(dataTransfer: DataTransfer): Promise<QueuedFile[]> {
  // CRITICAL: Snapshot files & directory entries synchronously before any await
  // because browsers clear DataTransferItemList after the first async tick.
  const rawFiles = Array.from(dataTransfer.files || []);
  const items = Array.from(dataTransfer.items || []);

  type WebkitEntry = {
    isFile: boolean;
    isDirectory: boolean;
    name: string;
    fullPath: string;
    file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
    createReader?: () => {
      readEntries: (cb: (entries: WebkitEntry[]) => void, err?: (e: unknown) => void) => void;
    };
  };

  const entries: WebkitEntry[] = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const getEntry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => WebkitEntry | null }
    ).webkitGetAsEntry;
    if (typeof getEntry === 'function') {
      const entry = getEntry.call(item);
      if (entry) entries.push(entry);
    }
  }

  // Fast path: if only plain files (no directories), use rawFiles immediately for zero delay
  const hasDirectory = entries.some((entry) => entry.isDirectory);
  if (!hasDirectory && rawFiles.length > 0) {
    return filesToQueuedItems(rawFiles);
  }

  const results: QueuedFile[] = [];

  const traverseEntry = async (entry: WebkitEntry, prefix: string): Promise<void> => {
    if (entry.isFile && entry.file) {
      const file = await new Promise<File | null>((resolve) => {
        entry.file?.(
          (f) => resolve(f),
          () => resolve(null)
        );
      });
      if (file) {
        results.push({
          id: `${file.name}-${file.size}-${file.lastModified}-${crypto.randomUUID().slice(0, 8)}`,
          file,
          name: file.name,
          relativePath: prefix ? `${prefix}/${file.name}` : file.name,
          size: file.size,
          type: file.type || 'application/octet-stream',
        });
      }
      return;
    }

    if (entry.isDirectory && entry.createReader) {
      const reader = entry.createReader();
      const readBatch = (): Promise<WebkitEntry[]> =>
        new Promise((resolve) => {
          reader.readEntries(
            (batchEntries) => resolve(batchEntries),
            () => resolve([])
          );
        });
      let batch = await readBatch();
      while (batch.length > 0) {
        for (const child of batch) {
          await traverseEntry(child, prefix ? `${prefix}/${entry.name}` : entry.name);
        }
        batch = await readBatch();
      }
    }
  };

  for (const entry of entries) {
    await traverseEntry(entry, '');
  }

  if (results.length === 0 && rawFiles.length > 0) {
    return filesToQueuedItems(rawFiles);
  }

  return results;
}
