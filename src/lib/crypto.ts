import type { EncryptedEnvelope, SelfCheckResult } from '../types/share';

export const CHUNK_SIZE_BYTES = 128 * 1024; // 128 KB (~175 KB base64url encrypted) fits safely inside Firestore 200,000-char rule & WebRTC SCTP limits
const PBKDF2_ITERATIONS = 200_000;
const IV_BYTES = 12;
const SALT_BYTES = 16;

// Binary chunk header: [4 bytes fileIndex BE][4 bytes chunkIndex BE][12 bytes IV]
export const CHUNK_HEADER_BYTES = 20;

const BASE64_CHUNK_LEN = 0x4000;

export function bytesToBase64Url(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_LEN) {
    const sub = bytes.subarray(i, Math.min(i + BASE64_CHUNK_LEN, bytes.length));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  const clean = b64url.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  if (
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength &&
    view.buffer instanceof ArrayBuffer
  ) {
    return view.buffer;
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

export function generateSaltBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_BYTES));
}

export async function generateRoomKey(): Promise<{ key: CryptoKey; rawBase64: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(raw),
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  return { key, rawBase64: bytesToBase64Url(raw) };
}

export async function importRoomKey(rawBase64: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(rawBase64);
  if (raw.byteLength !== 32) {
    throw new Error('Invalid encryption key length. Check that the full link was copied.');
  }
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(raw),
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Derives a stronger combined AES-256-GCM key when the sender adds an optional passphrase.
 * Mixes the random room key bytes with the user's passphrase via PBKDF2-SHA256.
 */
export async function derivePassphraseKey(
  roomKeyBase64: string,
  passphrase: string,
  saltBytes: Uint8Array
): Promise<CryptoKey> {
  const roomKeyBytes = base64UrlToBytes(roomKeyBase64);
  const passBytes = new TextEncoder().encode(passphrase);
  const combined = new Uint8Array(roomKeyBytes.length + passBytes.length);
  combined.set(roomKeyBytes, 0);
  combined.set(passBytes, roomKeyBytes.length);

  const baseMaterial = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(combined),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseMaterial,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export async function computeKeyFingerprint(key: CryptoKey): Promise<string> {
  const exported = await crypto.subtle.exportKey('raw', key);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', exported));
  const hex = Array.from(digest.slice(0, 6))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

export async function encryptJson(
  key: CryptoKey,
  payload: unknown,
  saltBase64?: string
): Promise<EncryptedEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(plaintext)
    )
  );
  return {
    iv: bytesToBase64Url(iv),
    data: bytesToBase64Url(cipher),
    ...(saltBase64 ? { salt: saltBase64 } : {}),
  };
}

export async function decryptJson<T>(key: CryptoKey, envelope: EncryptedEnvelope): Promise<T> {
  const iv = base64UrlToBytes(envelope.iv);
  const data = base64UrlToBytes(envelope.data);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(data)
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

/**
 * Encrypts a single binary file chunk with AES-256-GCM.
 * Uses (fileIndex, chunkIndex) as Additional Authenticated Data (AAD) so reordering or swapping fails verification.
 */
export async function encryptChunkFrame(
  key: CryptoKey,
  fileIndex: number,
  chunkIndex: number,
  chunkBytes: Uint8Array
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const aad = new Uint8Array(8);
  const aadView = new DataView(aad.buffer);
  aadView.setUint32(0, fileIndex, false);
  aadView.setUint32(4, chunkIndex, false);

  const cipherBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: aad,
    },
    key,
    toArrayBuffer(chunkBytes)
  );
  const cipherBytes = new Uint8Array(cipherBuffer);

  const frame = new Uint8Array(CHUNK_HEADER_BYTES + cipherBytes.byteLength);
  frame.set(aad, 0);
  frame.set(iv, 8);
  frame.set(cipherBytes, CHUNK_HEADER_BYTES);
  return frame;
}

export async function decryptChunkFrame(
  key: CryptoKey,
  frame: Uint8Array
): Promise<{ fileIndex: number; chunkIndex: number; plaintext: Uint8Array }> {
  if (frame.byteLength < CHUNK_HEADER_BYTES + 16) {
    throw new Error('Encrypted chunk frame is truncated or malformed.');
  }
  const aad = frame.subarray(0, 8);
  const view = new DataView(aad.buffer, aad.byteOffset, 8);
  const fileIndex = view.getUint32(0, false);
  const chunkIndex = view.getUint32(4, false);
  const iv = frame.subarray(8, CHUNK_HEADER_BYTES);
  const ciphertext = frame.subarray(CHUNK_HEADER_BYTES);

  const plainBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
    },
    key,
    toArrayBuffer(ciphertext)
  );
  return {
    fileIndex,
    chunkIndex,
    plaintext: new Uint8Array(plainBuffer),
  };
}

export async function generateEcdhKeyPair(): Promise<{
  keyPair: CryptoKeyPair;
  publicKeyJwk: JsonWebKey;
}> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return { keyPair, publicKeyJwk };
}

async function deriveEcdhAesKey(
  privateKey: CryptoKey,
  peerPublicKeyJwk: JsonWebKey
): Promise<CryptoKey> {
  const peerPublicKey = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256
  );
  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(16),
      info: new TextEncoder().encode('sharepro-code-pairing-v1'),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function wrapRoomKeyWithEcdh(
  rawRoomKeyBase64: string,
  senderPrivateKey: CryptoKey,
  receiverPublicKeyJwk: JsonWebKey
): Promise<EncryptedEnvelope> {
  const wrappingKey = await deriveEcdhAesKey(senderPrivateKey, receiverPublicKeyJwk);
  return encryptJson(wrappingKey, { k: rawRoomKeyBase64 });
}

export async function unwrapRoomKeyWithEcdh(
  envelope: EncryptedEnvelope,
  receiverPrivateKey: CryptoKey,
  senderPublicKeyJwk: JsonWebKey
): Promise<string> {
  const wrappingKey = await deriveEcdhAesKey(receiverPrivateKey, senderPublicKeyJwk);
  const decoded = await decryptJson<{ k?: string }>(wrappingKey, envelope);
  if (!decoded || typeof decoded.k !== 'string' || decoded.k.length < 32) {
    throw new Error('Invalid paired decryption key.');
  }
  return decoded.k;
}

export async function runCryptoSelfCheck(): Promise<SelfCheckResult> {
  const started = performance.now();
  try {
    if (!window.crypto?.subtle) {
      return {
        passed: false,
        algorithm: 'AES-256-GCM',
        elapsedMs: 0,
        fingerprint: 'UNAVAILABLE',
        detail: 'Web Crypto API requires HTTPS or localhost.',
      };
    }

    const { key } = await generateRoomKey();
    const fingerprint = await computeKeyFingerprint(key);
    const sample = crypto.getRandomValues(new Uint8Array(64 * 1024));
    const frame = await encryptChunkFrame(key, 0, 1, sample);
    const decrypted = await decryptChunkFrame(key, frame);

    let matches = decrypted.plaintext.byteLength === sample.byteLength;
    if (matches) {
      for (let i = 0; i < sample.byteLength; i += 257) {
        if (decrypted.plaintext[i] !== sample[i]) {
          matches = false;
          break;
        }
      }
    }

    // Verify tamper detection throws as expected
    let tamperRejected = false;
    try {
      const tampered = frame.slice();
      tampered[tampered.length - 1] ^= 0xff;
      await decryptChunkFrame(key, tampered);
    } catch {
      tamperRejected = true;
    }

    const elapsedMs = Math.round((performance.now() - started) * 10) / 10;
    const passed = matches && tamperRejected;

    return {
      passed,
      algorithm: 'AES-256-GCM · SHA-256',
      elapsedMs,
      fingerprint,
      detail: passed
        ? '64 KB chunk encrypt, decrypt, and tamper-rejection checks all passed locally.'
        : 'Verification failed to confirm integrity check.',
    };
  } catch (err) {
    return {
      passed: false,
      algorithm: 'AES-256-GCM',
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
      fingerprint: 'ERROR',
      detail: err instanceof Error ? err.message : 'Unable to execute browser crypto self-check.',
    };
  }
}
