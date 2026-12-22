// Zero-dependency AES-256-GCM room E2EE with URL-#fragment key handling.
// Uses Web Crypto (`crypto.subtle`) so the exact same envelope format works in Node 24, browsers, and Deno.

const ENVELOPE_PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

function base64UrlToBytes(input: string, label: string): Uint8Array {
  if (typeof input !== 'string' || input.length === 0 || !BASE64URL_RE.test(input)) {
    throw new Error(`Invalid base64url encoding for ${label}`);
  }
  const buf = Buffer.from(input, 'base64url');
  const bytes = new Uint8Array(buf.byteLength);
  bytes.set(buf);
  // Reject non-canonical base64url strings (e.g. non-zero trailing pad bits).
  if (bytesToBase64Url(bytes) !== input) {
    throw new Error(`Non-canonical base64url encoding for ${label}`);
  }
  return bytes;
}

function decodeRoomKeyBytes(base64urlKey: string): Uint8Array {
  const raw = base64UrlToBytes(base64urlKey, 'room key');
  if (raw.byteLength !== KEY_BYTES) {
    throw new Error(`Invalid room key length: expected ${KEY_BYTES} bytes, got ${raw.byteLength}`);
  }
  return raw;
}

async function importRoomKey(base64urlKey: string, usage: KeyUsage): Promise<CryptoKey> {
  const raw = decodeRoomKeyBytes(base64urlKey);
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(raw),
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

/** Validates that `value` is a canonical 256-bit base64url room key (43 chars). */
export function isValidRoomKey(value: string): boolean {
  try {
    decodeRoomKeyBytes(value);
    return true;
  } catch {
    return false;
  }
}

/** Generates a 256-bit cryptographically random key encoded as base64url (43 chars). */
export function generateRoomKey(): string {
  const keyBytes = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(keyBytes);
  return bytesToBase64Url(keyBytes);
}

/** Encrypts UTF-8 text with AES-256-GCM and a random 12-byte IV. */
export async function encryptRoomText(plaintext: string, base64urlKey: string): Promise<string> {
  if (typeof plaintext !== 'string') {
    throw new TypeError('plaintext must be a string');
  }
  const key = await importRoomKey(base64urlKey, 'encrypt');
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: GCM_TAG_BYTES * 8 },
    key,
    toArrayBuffer(encoded),
  );
  return `${ENVELOPE_PREFIX}${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

/** Decrypts and authenticates an `enc:v1:<ivB64u>:<ctAndTagB64u>` AES-256-GCM envelope. */
export async function decryptRoomText(envelope: string, base64urlKey: string): Promise<string> {
  if (typeof envelope !== 'string' || !envelope.startsWith(ENVELOPE_PREFIX)) {
    throw new Error('Invalid encrypted envelope: expected enc:v1: prefix');
  }
  const body = envelope.slice(ENVELOPE_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 2) {
    throw new Error('Invalid encrypted envelope: expected enc:v1:<iv>:<ciphertext>');
  }
  const ivB64u = parts[0]!;
  const ctB64u = parts[1]!;
  const iv = base64UrlToBytes(ivB64u, 'IV');
  if (iv.byteLength !== IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${IV_BYTES} bytes, got ${iv.byteLength}`);
  }
  const ctAndTag = base64UrlToBytes(ctB64u, 'ciphertext');
  if (ctAndTag.byteLength < GCM_TAG_BYTES) {
    throw new Error(`Invalid ciphertext length: expected at least ${GCM_TAG_BYTES} bytes`);
  }
  const key = await importRoomKey(base64urlKey, 'decrypt');
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: GCM_TAG_BYTES * 8 },
    key,
    toArrayBuffer(ctAndTag),
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(decrypted);
}

/** Returns true if `value` matches the strict `enc:v1:<iv>:<ct+tag>` envelope structure. */
export function isEncryptedEnvelope(value: string): boolean {
  if (typeof value !== 'string' || !value.startsWith(ENVELOPE_PREFIX)) return false;
  const parts = value.slice(ENVELOPE_PREFIX.length).split(':');
  if (parts.length !== 2) return false;
  try {
    const iv = base64UrlToBytes(parts[0]!, 'IV');
    const ctAndTag = base64UrlToBytes(parts[1]!, 'ciphertext');
    return iv.byteLength === IV_BYTES && ctAndTag.byteLength >= GCM_TAG_BYTES;
  } catch {
    return false;
  }
}

/**
 * Places the room key strictly in the URL `#k=<key>` fragment so HTTP servers,
 * proxies, and CDNs never receive the decryption key.
 */
export function appendKeyFragment(url: string, key: string): string {
  decodeRoomKeyBytes(key);
  const hashIndex = url.indexOf('#');
  if (hashIndex === -1) {
    return `${url}#k=${key}`;
  }
  const base = url.slice(0, hashIndex);
  const existing = url.slice(hashIndex + 1);
  if (!existing) {
    return `${base}#k=${key}`;
  }
  const params = new URLSearchParams(existing);
  if (existing.includes('=')) {
    params.set('k', key);
    return `${base}#${params.toString()}`;
  }
  return `${base}#k=${key}`;
}

/** Extracts and validates the room key from a URL, `#k=...` hash, or bare `k=...` fragment. */
export function extractKeyFragment(urlOrHash: string): string | null {
  if (typeof urlOrHash !== 'string' || urlOrHash.length === 0) return null;
  const hashIndex = urlOrHash.indexOf('#');
  let fragment: string;
  if (hashIndex !== -1) {
    fragment = urlOrHash.slice(hashIndex + 1);
  } else if (urlOrHash.includes('://')) {
    return null;
  } else {
    fragment = urlOrHash;
  }
  if (!fragment) return null;
  const params = new URLSearchParams(fragment);
  const key = params.get('k');
  if (!key || !isValidRoomKey(key)) return null;
  return key;
}
