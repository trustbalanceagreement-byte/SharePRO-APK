interface ShareProAndroidBridge {
  showNotification?: (title: string, body: string) => void;
  hasNotificationPermission?: () => boolean;
  requestNotificationPermission?: () => void;
}

declare global {
  interface Window {
    ShareProAndroid?: ShareProAndroidBridge;
  }
}

export function isAndroidApp(): boolean {
  return typeof window !== 'undefined' && typeof window.ShareProAndroid?.showNotification === 'function';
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
