export interface ShareProAndroidBridge {
  showNotification?: (title: string, body: string) => void;
  hasNotificationPermission?: () => boolean;
  requestNotificationPermission?: () => void;
  startDownload?: (name: string, mime: string) => string;
  writeChunk?: (id: string, base64Data: string) => boolean;
  finishDownload?: (id: string) => void;
  cancelDownload?: (id: string) => void;
  startBackgroundTransfer?: (title: string, detail: string) => void;
  updateBackgroundTransfer?: (title: string, detail: string, progressPercent: number) => void;
  stopBackgroundTransfer?: () => void;
}

declare global {
  interface Window {
    ShareProAndroid?: ShareProAndroidBridge;
  }
}

export function isAndroidApp(): boolean {
  return typeof window !== 'undefined' && typeof window.ShareProAndroid?.showNotification === 'function';
}

export function notifyAndroidTransferActive(
  active: boolean,
  title = 'SharePro transfer in progress',
  detail = 'Keeping encrypted transfer active...',
  progressPercent = -1
): void {
  if (typeof window === 'undefined' || !window.ShareProAndroid) return;
  try {
    if (active) {
      if (progressPercent >= 0) {
        window.ShareProAndroid.updateBackgroundTransfer?.(title, detail, progressPercent);
      } else {
        window.ShareProAndroid.startBackgroundTransfer?.(title, detail);
      }
    } else {
      window.ShareProAndroid.stopBackgroundTransfer?.();
    }
  } catch {
    // Ignore bridge errors on older APKs
  }
}

export async function requestTransferNotificationPermission(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (isAndroidApp()) {
    try {
      window.ShareProAndroid?.requestNotificationPermission?.();
    } catch {
      // Ignore bridge errors
    }
    return;
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch {
      // Ignore browser restrictions
    }
  }
}

export function sendTransferNotification(
  title: string,
  body: string,
  options?: { forceWhenVisible?: boolean }
): void {
  if (typeof window === 'undefined') return;

  const isVisible = document.visibilityState === 'visible';
  if (isVisible && !options?.forceWhenVisible) return;

  // Prefer native Android notification bridge so alerts appear even when minimized or screen is locked
  if (isAndroidApp()) {
    try {
      window.ShareProAndroid?.showNotification?.(title, body);
      return;
    } catch {
      // Fall through to Web Notification API
    }
  }

  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;

  try {
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready
        .then((reg) => {
          return reg.showNotification(title, {
            body,
            icon: '/pwa-192x192.png',
            badge: '/favicon-32x32.png',
          });
        })
        .catch(() => {
          try {
            new Notification(title, { body, icon: '/pwa-192x192.png' });
          } catch {
            // Ignore
          }
        });
      return;
    }
    new Notification(title, { body, icon: '/pwa-192x192.png' });
  } catch {
    // Ignore browser restrictions
  }
}
