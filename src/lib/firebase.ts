import { initializeApp, getApps, getApp } from 'firebase/app';
import { initializeFirestore, getFirestore, type Firestore } from 'firebase/firestore';

/**
 * Client-side Firebase configuration provided for SharePro (project: sharepro-d1a91).
 * Firebase Web API keys are public project identifiers; access is enforced by Firestore Rules
 * and all shared file data/manifests are end-to-end encrypted (AES-256-GCM) in the browser.
 */
export const firebaseConfig = {
  apiKey: 'AIzaSyAwTfMZnutb09N0gXj4TKIX2JYO6rZ8gT4',
  authDomain: 'sharepro-d1a91.firebaseapp.com',
  projectId: 'sharepro-d1a91',
  storageBucket: 'sharepro-d1a91.firebasestorage.app',
  messagingSenderId: '75224386026',
  appId: '1:75224386026:web:069be82332c6ad63370a93',
  measurementId: 'G-S4N23FZVMT',
};

export const firebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

function createFirestoreInstance(): Firestore {
  try {
    let insideIframe = false;
    try {
      insideIframe = typeof window !== 'undefined' && window.self !== window.top;
    } catch {
      insideIframe = true;
    }
    // Preview iframes require forced HTTP long-polling to avoid WebChannel stalls,
    // while standalone Android APK / Desktop clients benefit from lower-latency auto-detection.
    return initializeFirestore(firebaseApp, {
      ...(insideIframe
        ? { experimentalForceLongPolling: true }
        : { experimentalAutoDetectLongPolling: true }),
      ignoreUndefinedProperties: true,
    });
  } catch {
    return getFirestore(firebaseApp);
  }
}

export const db = createFirestoreInstance();

export async function diagnoseFirestoreError(err: unknown, fallback: string): Promise<string> {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : '';
  const lower = msg.toLowerCase();

  if (code === 'permission-denied' || lower.includes('missing or insufficient permissions')) {
    return 'Firestore permission denied. Open Firebase Console (sharepro-d1a91) → Firestore Database → Rules and publish the SharePro firestore.rules.';
  }
  if (
    code === 'not-found' ||
    lower.includes('database (default) does not exist') ||
    lower.includes('not found')
  ) {
    return 'Cloud Firestore database is not created yet in sharepro-d1a91. Open Firebase Console → Build → Firestore Database → Create database.';
  }
  if (code === 'resource-exhausted') {
    return 'Firebase daily quota exceeded. Please try again after the quota resets.';
  }

  // Distinguish truly offline vs disabled Firestore API / missing database
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    lower.includes('could not reach cloud firestore') ||
    lower.includes('client is offline')
  ) {
    try {
      const probeUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents/rooms/AAAAAA?key=${encodeURIComponent(firebaseConfig.apiKey)}`;
      const res = await fetch(probeUrl, { method: 'GET', cache: 'no-store' });
      const text = await res.text().catch(() => '');
      const bodyLower = text.toLowerCase();
      if (
        res.status === 403 &&
        (bodyLower.includes('permission denied on the service') ||
          bodyLower.includes('has not been used in project') ||
          bodyLower.includes('disabled'))
      ) {
        return 'Cloud Firestore API is not enabled for sharepro-d1a91. Open Firebase Console → Build → Firestore Database → Create database, then publish firestore.rules.';
      }
      if (res.status === 403) {
        return 'Firestore Rules blocked this request. Open Firebase Console (sharepro-d1a91) → Firestore Database → Rules and publish firestore.rules.';
      }
      if (res.status === 404 && (bodyLower.includes('database') && (bodyLower.includes('does not exist') || bodyLower.includes('not found')))) {
        return 'Cloud Firestore database (default) is not created yet in sharepro-d1a91. Create it in Firebase Console → Build → Firestore Database.';
      }
      if (res.status === 404) {
        return 'Firebase Firestore is reachable, but the connection was slow. Please tap again to retry.';
      }
    } catch {
      // Network truly unreachable
    }
    return 'Connection to Firebase Firestore timed out. Please check your internet speed and try again.';
  }

  return fallback;
}

export function formatFirebaseError(err: unknown, fallback: string): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : '';
  const lower = msg.toLowerCase();

  if (code === 'permission-denied' || lower.includes('missing or insufficient permissions')) {
    return 'Firestore permission denied. Publish firestore.rules in Firebase Console (sharepro-d1a91) → Firestore Database → Rules.';
  }
  if (code === 'not-found' || lower.includes('database (default) does not exist')) {
    return 'Cloud Firestore database is not created yet in sharepro-d1a91. Create it in Firebase Console → Build → Firestore Database.';
  }
  if (code === 'resource-exhausted') {
    return 'Firebase daily quota exceeded. Please try again after the quota resets.';
  }
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return 'Cannot reach Firebase Firestore. Verify Cloud Firestore is enabled in sharepro-d1a91 and try again.';
  }
  return fallback;
}
