// Browser-side Web Crypto helpers for E2EE invite fragments and SHA-256 audit chain replay.
// Matches the exact wire format used by apps/host/src/cloud/e2ee.ts and auditChain.ts.

import type { HookEvent } from '@forge/protocol';

export const GENESIS_HASH = '0'.repeat(64);
const KEY_BYTES = 32;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Generates a 256-bit cryptographically random key encoded as unpadded base64url (43 chars). */
export function generateE2eeKey(): string {
  const bytes = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Appends or updates `#k=<key>` in a URL fragment.
 * URL fragments are never sent to HTTP servers, proxies, or access logs.
 */
export function appendE2eeFragment(url: string, key: string): string {
  const hashIndex = url.indexOf('#');
  if (hashIndex === -1) return `${url}#k=${key}`;
  const base = url.slice(0, hashIndex);
  const existing = url.slice(hashIndex + 1);
  if (!existing) return `${base}#k=${key}`;
  if (existing.includes('=')) {
    const params = new URLSearchParams(existing);
    params.set('k', key);
    return `${base}#${params.toString()}`;
  }
  return `${base}#k=${key}`;
}

export interface ClientChainedHook {
  seq: number;
  prevHash: string;
  entryHash: string | null;
  event: HookEvent;
}

function normStr(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  return String(value);
}

function normCreatedAt(value: number | string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return String(Math.trunc(value));
  }
  return value;
}

/** Mirrors canonicalHookRecord in apps/host/src/cloud/auditChain.ts byte-for-byte. */
export function canonicalHookRecord(seq: number, event: HookEvent, prevHash: string): string {
  return JSON.stringify({
    seq,
    prevHash,
    eventType: normStr(event.eventType),
    taskId: normStr(event.taskId),
    agentName: normStr(event.agentName),
    toolName: normStr(event.toolName),
    targetPath: normStr(event.targetPath),
    command: normStr(event.command),
    summary: normStr(event.summary),
    decision: normStr(event.decision),
    approvalId: normStr(event.approvalId),
    createdAt: normCreatedAt(event.createdAt),
  });
}

function hexFromBuffer(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < view.length; i += 1) {
    out += view[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function supportsSubtleSha256(): boolean {
  return typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function';
}

/**
 * Computes the real SHA-256 audit chain over chronological hook events using Web Crypto.
 * Returns `entryHash: null` if `crypto.subtle` is unavailable (e.g. plain HTTP on a LAN IP).
 */
export async function computeClientAuditChain(chronologicalEvents: readonly HookEvent[]): Promise<ClientChainedHook[]> {
  const canHash = supportsSubtleSha256();
  const encoder = canHash ? new TextEncoder() : null;
  const chain: ClientChainedHook[] = [];
  let prevHash = GENESIS_HASH;

  for (let i = 0; i < chronologicalEvents.length; i += 1) {
    const event = chronologicalEvents[i]!;
    const seq = i + 1;
    if (canHash && encoder) {
      const payload = encoder.encode(canonicalHookRecord(seq, event, prevHash));
      const digest = await crypto.subtle.digest('SHA-256', payload);
      const entryHash = hexFromBuffer(digest);
      chain.push({ seq, prevHash, entryHash, event });
      prevHash = entryHash;
    } else {
      chain.push({ seq, prevHash: i === 0 ? GENESIS_HASH : '', entryHash: null, event });
    }
  }

  return chain;
}
