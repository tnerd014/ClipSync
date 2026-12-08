// End-to-End Encryption (AES-256-GCM) helper using the browser Web Crypto API.
// Keys stay strictly on the paired devices (shared via QR URL fragment #k= or manual entry)
// and are never transmitted to any server in API calls or WebSocket handshakes.

const PREFIX_RAW = 'e2ee:v1:'; // Direct 256-bit key: e2ee:v1:<iv_b64u>:<ct_b64u>
const PREFIX_PBKDF2 = 'e2ee:v2:'; // Passphrase-derived key: e2ee:v2:<salt_b64u>:<iv_b64u>:<ct_b64u>
const PBKDF2_ITERATIONS = 100_000;

export function isWebCryptoAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.crypto !== 'undefined' &&
    typeof window.crypto.subtle !== 'undefined'
  );
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function isRaw256BitKey(secret: string): Uint8Array | null {
  const trimmed = secret.trim();
  if (trimmed.length < 42 || trimmed.length > 44) return null;
  const decoded = base64UrlToBytes(trimmed);
  if (!decoded || decoded.length !== 32) return null;
  return decoded;
}

export function generateE2eeKey(): string {
  const bytes = new Uint8Array(32);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    throw new Error('Secure random generator unavailable');
  }
  return bytesToBase64Url(bytes);
}

export function isEncryptedPayload(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value.startsWith(PREFIX_RAW) || value.startsWith(PREFIX_PBKDF2))
  );
}

export function getShortKeyFingerprint(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 5)}…${clean.slice(-4)}`;
}

async function deriveKeyFromPassphrase(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function importRawAesKey(rawBytes: Uint8Array): Promise<CryptoKey> {
  return window.crypto.subtle.importKey(
    'raw',
    rawBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptText(plaintext: string, secret: string): Promise<string> {
  if (!plaintext) return '';
  const cleanSecret = secret.trim();
  if (!cleanSecret || !isWebCryptoAvailable()) {
    return plaintext;
  }

  const encoder = new TextEncoder();
  const data = encoder.encode(plaintext);
  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);

  const rawBytes = isRaw256BitKey(cleanSecret);
  if (rawBytes) {
    const cryptoKey = await importRawAesKey(rawBytes);
    const encrypted = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      cryptoKey,
      data
    );
    return `${PREFIX_RAW}${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(encrypted))}`;
  }

  const salt = new Uint8Array(16);
  window.crypto.getRandomValues(salt);
  const derivedKey = await deriveKeyFromPassphrase(cleanSecret, salt);
  const encrypted = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    derivedKey,
    data
  );
  return `${PREFIX_PBKDF2}${bytesToBase64Url(salt)}:${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptText(
  payload: string,
  secret: string
): Promise<{ ok: boolean; text: string; wasEncrypted: boolean }> {
  if (!isEncryptedPayload(payload)) {
    return { ok: true, text: payload, wasEncrypted: false };
  }

  const cleanSecret = secret.trim();
  if (!cleanSecret || !isWebCryptoAvailable()) {
    return { ok: false, text: '', wasEncrypted: true };
  }

  try {
    const decoder = new TextDecoder();

    if (payload.startsWith(PREFIX_RAW)) {
      const rest = payload.slice(PREFIX_RAW.length);
      const parts = rest.split(':');
      if (parts.length !== 2) return { ok: false, text: '', wasEncrypted: true };
      const iv = base64UrlToBytes(parts[0]);
      const ct = base64UrlToBytes(parts[1]);
      const rawBytes = isRaw256BitKey(cleanSecret);
      if (!iv || !ct || iv.length !== 12 || !rawBytes) {
        return { ok: false, text: '', wasEncrypted: true };
      }
      const cryptoKey = await importRawAesKey(rawBytes);
      const decrypted = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        cryptoKey,
        ct as BufferSource
      );
      return { ok: true, text: decoder.decode(decrypted), wasEncrypted: true };
    }

    if (payload.startsWith(PREFIX_PBKDF2)) {
      const rest = payload.slice(PREFIX_PBKDF2.length);
      const parts = rest.split(':');
      if (parts.length !== 3) return { ok: false, text: '', wasEncrypted: true };
      const salt = base64UrlToBytes(parts[0]);
      const iv = base64UrlToBytes(parts[1]);
      const ct = base64UrlToBytes(parts[2]);
      if (!salt || !iv || !ct || iv.length !== 12) {
        return { ok: false, text: '', wasEncrypted: true };
      }
      const derivedKey = await deriveKeyFromPassphrase(cleanSecret, salt);
      const decrypted = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        derivedKey,
        ct as BufferSource
      );
      return { ok: true, text: decoder.decode(decrypted), wasEncrypted: true };
    }

    return { ok: false, text: '', wasEncrypted: true };
  } catch {
    return { ok: false, text: '', wasEncrypted: true };
  }
}

export function extractKeyFromUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    // Prefer URL fragment (#k=...) so keys are never sent in HTTP requests/logs
    if (parsed.hash && parsed.hash.length > 1) {
      const hashParams = new URLSearchParams(parsed.hash.slice(1));
      const hashKey = hashParams.get('k');
      if (hashKey && hashKey.trim()) return hashKey.trim();
    }
    const queryKey = parsed.searchParams.get('k');
    if (queryKey && queryKey.trim()) return queryKey.trim();
    return null;
  } catch {
    return null;
  }
}

export function extractKeyFromCurrentWindow(): string | null {
  if (typeof window === 'undefined') return null;
  return extractKeyFromUrl(window.location.href);
}

// Fast per-transfer binary AES-256-GCM helpers for WebRTC DataChannel file streaming.
// Format per chunk: [12-byte random IV][AES-GCM ciphertext + 16-byte auth tag] (zero base64 overhead).
export async function prepareBinaryAesKey(
  secret: string,
  saltBase64Url?: string
): Promise<{ key: CryptoKey; mode: 'raw' | 'pbkdf2'; salt?: string } | null> {
  const cleanSecret = (secret || '').trim();
  if (!cleanSecret || !isWebCryptoAvailable()) return null;

  const rawBytes = isRaw256BitKey(cleanSecret);
  if (rawBytes) {
    const key = await importRawAesKey(rawBytes);
    return { key, mode: 'raw' };
  }

  let salt: Uint8Array;
  if (saltBase64Url) {
    const decoded = base64UrlToBytes(saltBase64Url);
    if (!decoded || decoded.length !== 16) return null;
    salt = decoded;
  } else {
    const freshSalt = new Uint8Array(16);
    window.crypto.getRandomValues(freshSalt);
    salt = freshSalt;
  }
  const key = await deriveKeyFromPassphrase(cleanSecret, salt);
  return { key, mode: 'pbkdf2', salt: bytesToBase64Url(salt) };
}

export async function encryptBinaryChunk(
  plainBuffer: ArrayBuffer,
  key: CryptoKey
): Promise<ArrayBuffer> {
  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);
  const cipher = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    plainBuffer
  );
  const cipherBytes = new Uint8Array(cipher);
  const out = new Uint8Array(12 + cipherBytes.length);
  out.set(iv, 0);
  out.set(cipherBytes, 12);
  return out.buffer;
}

export async function decryptBinaryChunk(
  packetBuffer: ArrayBuffer,
  key: CryptoKey
): Promise<Uint8Array | null> {
  if (packetBuffer.byteLength <= 12 + 16) {
    // Allow 0-byte edge case only if tag length == 16
    if (packetBuffer.byteLength < 12 + 16) return null;
  }
  try {
    const bytes = new Uint8Array(packetBuffer);
    const iv = bytes.subarray(0, 12);
    const ct = bytes.subarray(12);
    const plain = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ct as BufferSource
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

