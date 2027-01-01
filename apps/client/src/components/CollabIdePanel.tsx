import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchFileReadResponse, WorkbenchFileTreeResponse, WorkbenchFileWriteResponse } from '@forge/protocol';
import { caretPosition, moveCaret, offsetAt, rebaseDraft } from '../lib/liveDraft.ts';
import { languageForPath, languageLabel } from '../lib/highlight.ts';
import { memberColors, uniquePeople } from '../lib/presence.ts';
import { CodeEditor, type CodeEditorHandle } from './ide/CodeEditor.tsx';
import { FileTree, type FileTreeFile } from './ide/FileTree.tsx';
import { QuickOpen } from './ide/QuickOpen.tsx';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  KeyRound,
  Lock,
  MessageSquare,
  PanelLeft,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  Undo2,
  Unlock,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  CollabAuditVerifyResult,
  CollabBuffer,
  CollabContextNoteKind,
  CollabEvent,
  CollabInviteCreated,
  CollabPatchConflict,
  CollabPresence,
  CollabRole,
  CollabRoomSnapshot,
  CollabSearchResult,
} from '../../../../packages/protocol/src/collabIde.ts';
import { getActiveAuth } from '../lib/api.ts';
import { createCollabIdeLiveTransport, type CollabLiveStatus } from '../lib/collabIdeLive.ts';
import {
  Badge,
  Button,
  Dot,
  EmptyState,
  IconButton,
  Kbd,
  Modal,
  Panel,
  ParticipantAvatar,
  RoleBadge,
  Spinner,
  Switch,
  cx,
  onRovingKeyDown,
} from './ui.tsx';

export interface CollabIdePanelProps {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  apiFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  role?: CollabRole;
  currentUser?: { id: string; name: string; role?: CollabRole } | null;
  onOpenFile?: (filePath: string, line?: number) => void;
  roomId?: string | null;
  authTokenProvider?: () => string | null;
}

type TabKey = 'editor' | 'context' | 'team' | 'audit';

interface SharedRevision {
  id: string;
  content: string;
  version: number;
}

/** Sync shortly after a pause, and during steady typing too, so teammates see text as it is written. */
const SYNC_PAUSE_MS = 250;
const SYNC_MAX_WAIT_MS = 700;
const CURSOR_INTERVAL_MS = 500;

interface Confirmation {
  title: string;
  body: string;
  action: string;
  tone: 'primary' | 'danger';
  resolve: (ok: boolean) => void;
}

interface DiskCopy {
  /** Null when the project has no such file yet. */
  text: string | null;
}

const MOD = /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

function baseName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf('/') + 1);
}

function closedTabsKey(roomId: string): string {
  return `forge.collab.closed.${roomId}`;
}

function readClosedTabs(roomId: string | null): ReadonlySet<string> {
  try {
    return new Set(roomId ? (JSON.parse(window.sessionStorage.getItem(closedTabsKey(roomId)) ?? '[]') as string[]) : []);
  } catch {
    return new Set();
  }
}

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return '—';
  const clean = digest.replace(/^sha256:/, '');
  return clean.length > 10 ? clean.slice(0, 10) : clean;
}

function fmtRelative(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function joinLink(origin: string, token: string): string {
  return `${origin}/collab/join#token=${encodeURIComponent(token)}`;
}

function isLoopbackOrigin(origin: string): boolean {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname);
}

/** The address a teammate can open: this page's own, or the LAN one when the host is on loopback. */
async function reachableOrigin(fetchJson: <T>(url: string) => Promise<T>): Promise<string> {
  if (!isLoopbackOrigin(window.location.origin)) return window.location.origin;
  try {
    const { lanOrigin } = await fetchJson<{ lanOrigin: string | null }>('/api/room/reachable');
    return lanOrigin ?? window.location.origin;
  } catch {
    return window.location.origin;
  }
}

function defaultApiFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

const DIGESTS_KEY = 'forge.collab.diskDigests';

function readStored(key: string): Array<[string, string]> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(stored) ? stored.filter((e): e is [string, string] => Array.isArray(e) && e.length === 2) : [];
  } catch {
    return [];
  }
}

export const CollabIdePanel: React.FC<CollabIdePanelProps> = ({
  projectId = null,
  missionId = null,
  taskId = null,
  apiFetch = defaultApiFetch,
  role: roleProp,
  currentUser = null,
  onOpenFile,
  roomId: roomIdProp = null,
  authTokenProvider,
}) => {
  const [tab, setTab] = useState<TabKey>('editor');
  const [snapshot, setSnapshot] = useState<CollabRoomSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setErrorText] = useState<string | null>(null);
  // A failed refresh or sync clears itself when the next one works. Anything else stays until it is read.
  const selfClearingRef = useRef(false);
  const setError = useCallback((message: string | null, selfClearing = false) => {
    selfClearingRef.current = selfClearing;
    setErrorText(message);
  }, []);
  const clearPassingError = useCallback(() => {
    if (selfClearingRef.current) setError(null);
  }, [setError]);
  const [disconnected, setDisconnected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Editor state
  const [selectedBufferId, setSelectedBufferId] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState('');
  const [autoSync, setAutoSync] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [conflicts, setConflicts] = useState<CollabPatchConflict[]>([]);
  const [closedTabs, setClosedTabs] = useState<ReadonlySet<string>>(new Set());
  const [projectTree, setProjectTree] = useState<WorkbenchFileTreeResponse | null>(null);
  const [disk, setDisk] = useState<Record<string, DiskCopy>>({});
  const [caret, setCaret] = useState({ line: 1, column: 1, selected: 0 });
  const [showExplorer, setShowExplorer] = useState(() => window.matchMedia('(min-width: 1024px)').matches);
  const [showComments, setShowComments] = useState(false);
  const [showQuickOpen, setShowQuickOpen] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [shareOnInvite, setShareOnInvite] = useState(true);
  const [followingId, setFollowingId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [newBufferPath, setNewBufferPath] = useState('');
  const [showNewBuffer, setShowNewBuffer] = useState(false);

  // Comments state
  const [commentBody, setCommentBody] = useState('');
  const [commentLine, setCommentLine] = useState(1);

  // Context state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CollabSearchResult[] | null>(null);
  const [pinPath, setPinPath] = useState('');
  const [pinNote, setPinNote] = useState('');
  const [noteKind, setNoteKind] = useState<CollabContextNoteKind>('decision');
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [noteToName, setNoteToName] = useState('');
  const [noteTags, setNoteTags] = useState('');

  // Team state
  const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');
  const [inviteTtl, setInviteTtl] = useState(60);
  const [inviteMaxUses, setInviteMaxUses] = useState(5);
  const [inviteLabel, setInviteLabel] = useState('');
  const [createdInvite, setCreatedInvite] = useState<CollabInviteCreated | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [joinOrigin, setJoinOrigin] = useState(window.location.origin);

  // Audit & event replay state
  const [auditVerify, setAuditVerify] = useState<CollabAuditVerifyResult | null>(null);
  const [replayedEvents, setReplayedEvents] = useState<CollabEvent[]>([]);
  const [replayCursor, setReplayCursor] = useState(0);
  const [liveStatus, setLiveStatus] = useState<CollabLiveStatus>('connecting');

  const clientIdRef = useRef(`ui-${Math.random().toString(36).slice(2, 10)}`);
  const draftContentRef = useRef('');
  /** The shared revision the current draft was typed on top of. */
  const draftBaseRef = useRef<SharedRevision | null>(null);
  const sharedRef = useRef<SharedRevision | null>(null);
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  /** Text typed into a file that could not be synced before switching to another one. */
  const parkedDraftsRef = useRef(new Map<string, { base: SharedRevision; draft: string }>());
  const unsyncedSinceRef = useRef<number | null>(null);
  const undoQueueRef = useRef<Promise<void>>(Promise.resolve());
  const undoRunRef = useRef(0);
  const codeRef = useRef<CodeEditorHandle | null>(null);
  /** Where each teammate's caret is in this editor's own text, moved along with every edit. */
  const remoteCaretsRef = useRef(new Map<string, { stamp: number; bufferId: string; offset: number }>());
  const blockedByConflictRef = useRef(false);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const refreshRef = useRef<Promise<void> | null>(null);
  const lastCursorSentRef = useRef(0);
  const cursorTimerRef = useRef<number | null>(null);
  const lastTypedRef = useRef(0);
  /** The project copy each shared file was last read from or saved to. Kept across reloads, or every one would look changed. */
  const diskDigestRef = useRef(new Map<string, string>(readStored(DIGESTS_KEY)));
  const rememberDigest = (id: string, digest: string) => {
    diskDigestRef.current.delete(id);
    diskDigestRef.current.set(id, digest);
    try {
      localStorage.setItem(DIGESTS_KEY, JSON.stringify([...diskDigestRef.current].slice(-200)));
    } catch {
      // Without storage, saving after a reload asks first.
    }
  };

  const effectiveRole: CollabRole = roleProp ?? snapshot?.currentMember?.role ?? currentUser?.role ?? 'viewer';
  const isHost = effectiveRole === 'host';
  const canEdit = effectiveRole === 'host' || effectiveRole === 'editor';
  const roomId = roomIdProp ?? snapshot?.room.id ?? null;

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3200);
  }, []);

  const fetchJson = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const headers = new Headers(init?.headers);
      if (init?.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await apiFetch(url, { ...init, headers });
      const text = await res.text();
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = { error: text };
      }
      if (!res.ok) {
        const errObj = payload as { error?: string; code?: string; conflicts?: CollabPatchConflict[] } | null;
        if (res.status === 409 && errObj?.conflicts) {
          throw Object.assign(new Error(errObj.error ?? 'Conflict detected'), { status: res.status, payload: errObj });
        }
        throw Object.assign(new Error(errObj?.error ?? `Request failed (${res.status})`), {
          status: res.status,
          code: errObj?.code,
          payload: errObj,
        });
      }
      return payload as T;
    },
    [apiFetch],
  );

  const loadSnapshot = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams();
        if (projectId) params.set('projectId', projectId);
        if (roomIdProp) params.set('roomId', roomIdProp);
        const url = roomIdProp
          ? `/api/collab/rooms/${encodeURIComponent(roomIdProp)}/snapshot`
          : `/api/collab/context${params.toString() ? `?${params.toString()}` : ''}`;
        const data = await fetchJson<CollabRoomSnapshot>(url);
        setSnapshot(data);
        setDisconnected(false);
        clearPassingError();
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (!status || status === 0) setDisconnected(true);
        setError(err instanceof Error ? err.message : 'Unable to load collaboration room', true);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [fetchJson, projectId, roomIdProp, setError, clearPassingError],
  );

  useEffect(() => {
    void loadSnapshot(false);
  }, [loadSnapshot]);

  const activeBuffer: CollabBuffer | null = useMemo(() => {
    const open = snapshot?.buffers.filter((b) => !closedTabs.has(b.id)) ?? [];
    return open.find((b) => b.id === selectedBufferId) ?? open[0] ?? null;
  }, [snapshot, selectedBufferId, closedTabs]);

  useEffect(() => setClosedTabs(readClosedTabs(roomId)), [roomId]);
  useEffect(() => setCaret({ line: 1, column: 1, selected: 0 }), [activeBuffer?.id]);

  const updateClosedTabs = useCallback(
    (change: (ids: Set<string>) => void) => {
      setClosedTabs((cur) => {
        const next = new Set(cur);
        change(next);
        try {
          if (roomId) window.sessionStorage.setItem(closedTabsKey(roomId), JSON.stringify([...next]));
        } catch {
          // Tabs still work for this visit when storage is unavailable.
        }
        return next;
      });
    },
    [roomId],
  );

  const moveRemoteCarets = useCallback((before: string, after: string) => {
    for (const entry of remoteCaretsRef.current.values()) entry.offset = moveCaret(before, after, entry.offset);
  }, []);

  const sendCursorRef = useRef<() => void>(() => {});

  /**
   * Replaces the editor text without losing the caret. The textarea is uncontrolled and written
   * directly: waiting for a render would let a keystroke land on the text being replaced.
   */
  const showDraft = useCallback((next: string) => {
    const before = draftContentRef.current;
    draftContentRef.current = next;
    setDraftContent(next);
    moveRemoteCarets(before, next);
    const el = editorRef.current;
    if (!el || el.value === next) return;
    const start = moveCaret(before, next, el.selectionStart);
    const end = moveCaret(before, next, el.selectionEnd);
    el.value = next;
    if (document.activeElement !== el) return;
    el.setSelectionRange(start, end);
    // A teammate's edit moved this caret: tell them where it is now.
    setCaret({ ...caretPosition(next, end), selected: end - start });
    sendCursorRef.current();
  }, [moveRemoteCarets]);

  const mountEditor = useCallback((el: HTMLTextAreaElement | null) => {
    editorRef.current = el;
    if (el) el.value = draftContentRef.current;
  }, []);

  /** Brings teammates' newer text into the editor, keeping anything not yet synced. */
  const reconcile = useCallback(() => {
    const shared = sharedRef.current;
    const base = draftBaseRef.current;
    if (!shared || syncInFlightRef.current || blockedByConflictRef.current) return;
    if (!base || base.id !== shared.id) {
      if (base && draftContentRef.current !== base.content) {
        parkedDraftsRef.current.set(base.id, { base, draft: draftContentRef.current });
      }
      const parked = parkedDraftsRef.current.get(shared.id);
      parkedDraftsRef.current.delete(shared.id);
      draftBaseRef.current = parked?.base ?? shared;
      showDraft(parked?.draft ?? shared.content);
      if (!parked) return;
    }
    const from = draftBaseRef.current!;
    if (shared.version <= from.version) return;
    const rebased = rebaseDraft(from.content, shared.content, draftContentRef.current);
    // Same place edited twice: leave the draft on its old base so the host reports the exact conflict.
    if (rebased === null) return;
    draftBaseRef.current = shared;
    showDraft(rebased);
  }, [showDraft]);

  useEffect(() => {
    // A file the host has not shared arrives with its text withheld. That blank must never become
    // the base of an edit, or the first keystroke after sharing would replace the whole file.
    if (!activeBuffer || activeBuffer.consentRequired) {
      sharedRef.current = null;
      draftBaseRef.current = null;
      showDraft('');
      setConflicts([]);
      return;
    }
    if (sharedRef.current?.id !== activeBuffer.id) {
      blockedByConflictRef.current = false;
      setConflicts([]);
    }
    sharedRef.current = { id: activeBuffer.id, content: activeBuffer.content, version: activeBuffer.version };
    reconcile();
  }, [activeBuffer?.id, activeBuffer?.version, activeBuffer?.content, activeBuffer?.consentRequired, reconcile, showDraft]);

  /** Collapses a burst of live events into one snapshot fetch that every caller can await. */
  const refreshSoon = useCallback((): Promise<void> => {
    refreshRef.current ??= new Promise((resolve) => {
      window.setTimeout(() => {
        refreshRef.current = null;
        void loadSnapshot(true).then(resolve);
      }, 60);
    });
    return refreshRef.current;
  }, [loadSnapshot]);

  const applyPresence = useCallback((event: CollabEvent): boolean => {
    const payload = event.payload as Partial<Pick<CollabPresence, 'activeFilePath' | 'cursor' | 'status'>>;
    let known = false;
    setSnapshot((current) => {
      if (!current) return current;
      const presence = current.presence.map((p) => {
        if (p.memberId !== event.actorId || p.clientId !== event.targetId) return p;
        known = true;
        return {
          ...p,
          activeFilePath: payload.activeFilePath ?? null,
          cursor: payload.cursor ?? null,
          status: payload.status ?? p.status,
          updatedAt: event.createdAt,
          expiresAt: event.createdAt + (p.expiresAt - p.updatedAt),
        };
      });
      return known ? { ...current, presence } : current;
    });
    return known;
  }, []);

  const presenceKeysRef = useRef(new Set<string>());
  presenceKeysRef.current = new Set(snapshot?.presence.map((p) => `${p.memberId}:${p.clientId}`));

  useEffect(() => {
    if (!roomId) {
      setLiveStatus('disconnected');
      return;
    }

    const getToken = authTokenProvider ?? (() => getActiveAuth().token);
    const transport = createCollabIdeLiveTransport({
      roomId,
      getToken,
      initialCursor: snapshot?.latestSeq ?? replayCursor,
      onStatus: (status) => {
        setLiveStatus(status);
        if (status === 'connected') void refreshSoon();
      },
      onError: (code, message) => {
        // Dropped connections retry on their own and show in the status badge.
        if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') setError(`Your access to this room ended: ${message}`);
      },
      onEvent: async (event) => {
        setReplayCursor((current) => Math.max(current, event.seq));
        if (event.type === 'presence.updated' && presenceKeysRef.current.has(`${event.actorId}:${event.targetId}`)) {
          applyPresence(event);
          return;
        }
        setReplayedEvents((current) => {
          if (current.some((item) => item.id === event.id)) return current;
          return [event, ...current].slice(0, 100);
        });
        await refreshSoon();
      },
    });
    transport.start();
    return () => transport.close();
  }, [roomId, authTokenProvider, refreshSoon, applyPresence]);

  const activeComments = useMemo(() => {
    if (!snapshot || !activeBuffer) return [];
    return snapshot.comments.filter((c) => c.filePath === activeBuffer.filePath);
  }, [snapshot, activeBuffer]);

  const isDirty = activeBuffer !== null && !activeBuffer.consentRequired && draftContent !== activeBuffer.content;

  const ask = (question: Omit<Confirmation, 'resolve'>) =>
    new Promise<boolean>((resolve) => setConfirmation({ ...question, resolve }));

  const answer = (ok: boolean) => {
    confirmation?.resolve(ok);
    setConfirmation(null);
  };

  // ---- Actions ----
  /** The project's copy of a file, or null when it does not exist yet. */
  const readProjectFile = async (filePath: string): Promise<WorkbenchFileReadResponse | null> => {
    if (!projectId || !isHost) return null;
    try {
      return await fetchJson<WorkbenchFileReadResponse>(
        `/api/workbench/files/read?${new URLSearchParams({ projectId, path: filePath })}`,
      );
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  };

  const handleSaveToProject = async () => {
    if (!projectId || !activeBuffer) return;
    const { id, filePath } = activeBuffer;
    setBusy(true);
    setError(null);
    try {
      if (!(await flushDraft())) throw new Error(`${filePath} has edits that are not synced yet. Resolve those first, then save.`);
      const onDisk = await readProjectFile(filePath);
      const expected = diskDigestRef.current.get(id) ?? null;
      const shared = sharedRef.current?.content ?? activeBuffer.content;
      const content = onDisk?.content.includes('\r\n') ? shared.replaceAll('\n', '\r\n') : shared;
      if (onDisk && onDisk.digest !== expected && onDisk.content !== content) {
        const replace = await ask({
          title: 'Replace the project copy?',
          body: `${filePath} in your project is different from the version this shared file started from. Saving replaces it with the shared text.`,
          action: 'Replace it',
          tone: 'danger',
        });
        if (!replace) return;
      }
      const saved = await fetchJson<WorkbenchFileWriteResponse>('/api/workbench/files/write', {
        method: 'PUT',
        body: JSON.stringify({ projectId, path: filePath, content, expectedDigest: onDisk?.digest ?? null, createDirs: true }),
      });
      rememberDigest(id, saved.digest);
      setDisk((cur) => ({ ...cur, [id]: { text: shared } }));
      void loadProjectTree();
      notify(`Saved ${filePath} to the project`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The file was not saved to the project');
    } finally {
      setBusy(false);
    }
  };

  const showBuffer = async (id: string) => {
    if (id === activeBuffer?.id) return;
    if (autoSync) await flushDraft();
    updateClosedTabs((ids) => ids.delete(id));
    setSelectedBufferId(id);
  };

  const openPath = async (rawPath: string) => {
    const filePath = rawPath.trim().replaceAll('\\', '/').replace(/^\.?\//, '');
    if (!roomId || !filePath) return;
    setShowQuickOpen(false);
    if (!window.matchMedia('(min-width: 768px)').matches) setShowExplorer(false);
    const inRoom = snapshot?.buffers.find((b) => b.filePath === filePath);
    if (inRoom) {
      setNewBufferPath('');
      setShowNewBuffer(false);
      await showBuffer(inRoom.id);
      return;
    }
    if (autoSync) await flushDraft();
    setBusy(true);
    setError(null);
    try {
      const existing = await readProjectFile(filePath);
      if (existing?.binary || existing?.truncated) {
        throw new Error(
          existing.binary
            ? `${filePath} is not a text file, so it can't be edited here.`
            : `${filePath} is ${Math.round(existing.size / 1024)} KB, too large to edit together.`,
        );
      }
      const created = await fetchJson<CollabBuffer>(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers`, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          taskId,
          filePath,
          content: existing?.content.replaceAll('\r\n', '\n') ?? '',
          shareConsent: false,
          clientEventId: `buf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      });
      if (existing) rememberDigest(created.id, existing.digest);
      setDisk((cur) => ({ ...cur, [created.id]: { text: existing ? existing.content.replaceAll('\r\n', '\n') : null } }));
      setNewBufferPath('');
      setShowNewBuffer(false);
      setSelectedBufferId(created.id);
      await loadSnapshot(true);
      if (!existing) notify(`Created ${created.filePath}. Save it to add it to the project.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The file could not be opened');
    } finally {
      setBusy(false);
    }
  };

  const syncDraft = (): Promise<void> => {
    const base = draftBaseRef.current;
    if (syncInFlightRef.current) return syncInFlightRef.current;
    if (!roomId || !base || !canEdit || draftContentRef.current === base.content) return Promise.resolve();
    const running = sendDraft(base);
    syncInFlightRef.current = running;
    return running;
  };

  /** Sends everything typed so far. False when a conflict or a lost connection is holding it back. */
  const flushDraft = async (): Promise<boolean> => {
    const unsynced = () => draftBaseRef.current !== null && draftContentRef.current !== draftBaseRef.current.content;
    for (let tries = 0; tries < 3 && unsynced() && !blockedByConflictRef.current; tries += 1) await syncDraft();
    return !unsynced();
  };

  const sendDraft = async (base: SharedRevision) => {
    if (!roomId) return;
    const sent = draftContentRef.current;
    unsyncedSinceRef.current = null;
    setSyncing(true);
    try {
      const res = await fetchJson<{
        status: 'applied' | 'merged' | 'conflict' | 'duplicate';
        buffer: CollabBuffer;
        conflicts: CollabPatchConflict[];
      }>(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(base.id)}/patch`, {
        method: 'POST',
        body: JSON.stringify({
          baseVersion: base.version,
          clientId: clientIdRef.current,
          clientEventId: `patch-${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`,
          taskId,
          operations: [{ kind: 'set-content', content: sent }],
          summary: 'Live edit',
        }),
      });
      if (draftBaseRef.current?.id !== base.id) return;
      // Typing continued during the request: replay those keystrokes on the merged result.
      const rebased = rebaseDraft(sent, res.buffer.content, draftContentRef.current);
      if (rebased !== null) {
        const saved = { id: res.buffer.id, content: res.buffer.content, version: res.buffer.version };
        draftBaseRef.current = saved;
        if ((sharedRef.current?.version ?? 0) < saved.version) sharedRef.current = saved;
        showDraft(rebased);
      }
      clearPassingError();
      sendCursor();
      void refreshSoon();
    } catch (err) {
      const payload = (err as { payload?: { conflicts?: CollabPatchConflict[] } }).payload;
      if (payload?.conflicts?.length) {
        blockedByConflictRef.current = true;
        setConflicts(payload.conflicts);
        void refreshSoon();
      } else {
        setError(err instanceof Error ? err.message : 'Your edit was not saved. It is still in the editor.', true);
      }
    } finally {
      syncInFlightRef.current = null;
      setSyncing(false);
      reconcile();
    }
  };

  const resolveConflict = (keep: 'mine' | 'theirs') => {
    const shared = sharedRef.current;
    if (!shared) return;
    blockedByConflictRef.current = false;
    draftBaseRef.current = shared;
    setConflicts([]);
    setError(null);
    if (keep === 'theirs') showDraft(shared.content);
    else void syncDraft();
  };

  const sendCursor = () => {
    if (cursorTimerRef.current !== null) return;
    const wait = Math.max(0, lastCursorSentRef.current + CURSOR_INTERVAL_MS - Date.now());
    cursorTimerRef.current = window.setTimeout(() => {
      cursorTimerRef.current = null;
      lastCursorSentRef.current = Date.now();
      void handleHeartbeatPresence();
    }, wait);
  };

  sendCursorRef.current = sendCursor;

  const leaveRef = useRef<() => void>(() => {});
  leaveRef.current = () => {
    if (autoSync) void flushDraft();
    if (!roomId || !activeBuffer) return;
    // Drops the cursor for everyone at once instead of leaving it there until it expires.
    void fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/presence`, {
      method: 'POST',
      keepalive: true,
      body: JSON.stringify({ clientId: clientIdRef.current, activeFilePath: null, cursor: null, status: 'offline' }),
    }).catch(() => {});
  };

  useEffect(() => {
    const onLeave = () => leaveRef.current();
    const onUnload = (e: BeforeUnloadEvent) => {
      const base = draftBaseRef.current;
      if (parkedDraftsRef.current.size > 0 || (base && draftContentRef.current !== base.content)) e.preventDefault();
    };
    const clock = window.setInterval(() => setNow(Date.now()), 5000);
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('beforeunload', onUnload);
      window.clearInterval(clock);
      if (cursorTimerRef.current !== null) window.clearTimeout(cursorTimerRef.current);
      onLeave();
    };
  }, []);

  useEffect(() => {
    if (!autoSync || !canEdit || conflicts.length > 0) return;
    if (!draftBaseRef.current || draftContent === draftBaseRef.current.content) {
      unsyncedSinceRef.current = null;
      return;
    }
    unsyncedSinceRef.current ??= Date.now();
    const longest = unsyncedSinceRef.current + SYNC_MAX_WAIT_MS - Date.now();
    const timer = window.setTimeout(() => void syncDraft(), Math.max(0, Math.min(SYNC_PAUSE_MS, longest)));
    return () => window.clearTimeout(timer);
  }, [draftContent, autoSync, canEdit, conflicts.length, syncing, activeBuffer?.version]);

  // One at a time, so holding Ctrl+Z steps back through your edits in order.
  const handleUndoRedo = (mode: 'undo' | 'redo') => {
    const run = undoRunRef.current;
    undoQueueRef.current = undoQueueRef.current.then(() => {
      // Typing again, or running out of edits, drops the presses still waiting: they must not take back new text.
      if (run === undoRunRef.current) return undoRedo(mode, run);
    });
    return undoQueueRef.current;
  };

  const undoRedo = async (mode: 'undo' | 'redo', run: number) => {
    if (!roomId || !activeBuffer || !canEdit) return;
    setError(null);
    try {
      if (!(await flushDraft()) || run !== undoRunRef.current) return;
      const res = await fetchJson<{ status: string; buffer: CollabBuffer }>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(activeBuffer.id)}/${mode}`,
        {
          method: 'POST',
          body: JSON.stringify({ clientId: clientIdRef.current }),
        },
      );
      if (res.status === 'noop' || res.status === 'conflict') undoRunRef.current += 1;
      await loadSnapshot(true);
      if (res.status === 'noop') notify(`Nothing of yours to ${mode}`);
      if (res.status === 'conflict') notify(`Can't ${mode} that: a teammate has since changed the same lines`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${mode}`);
    }
  };

  const handleToggleConsent = async (buf: CollabBuffer, next: boolean) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(buf.id)}/consent`, {
        method: 'PATCH',
        body: JSON.stringify({ shareConsent: next }),
      });
      await loadSnapshot(true);
      notify(next ? `Sharing ${buf.filePath} with the room` : `Stopped sharing ${buf.filePath}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update consent');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLock = async (buf: CollabBuffer) => {
    if (!roomId) return;
    const myMemberId = snapshot?.currentMember?.id ?? null;
    const nextLocked = buf.lockedByMemberId ? null : myMemberId;
    setBusy(true);
    try {
      await fetchJson(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(buf.id)}/permissions`,
        {
          method: 'PATCH',
          body: JSON.stringify({ lockedByMemberId: nextLocked }),
        },
      );
      await loadSnapshot(true);
      notify(nextLocked ? `Locked ${buf.filePath}` : `Unlocked ${buf.filePath}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle file lock');
    } finally {
      setBusy(false);
    }
  };

  const closeTab = async (buf: CollabBuffer) => {
    if (buf.id === activeBuffer?.id && autoSync) await flushDraft();
    const open = snapshot?.buffers.filter((b) => !closedTabs.has(b.id)) ?? [];
    const at = open.findIndex((b) => b.id === buf.id);
    if (buf.id === activeBuffer?.id) setSelectedBufferId((open[at + 1] ?? open[at - 1])?.id ?? null);
    updateClosedTabs((ids) => ids.add(buf.id));
  };

  const handleDeleteBuffer = async (buf: CollabBuffer) => {
    if (!roomId) return;
    const ok = await ask({
      title: `Remove ${buf.filePath.split('/').pop()} from the room?`,
      body: 'It closes for everyone and its shared history is removed. The project keeps the version you last saved.',
      action: 'Remove for everyone',
      tone: 'danger',
    });
    if (!ok) return;
    draftBaseRef.current = null;
    parkedDraftsRef.current.delete(buf.id);
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(buf.id)}`, {
        method: 'DELETE',
      });
      await loadSnapshot(true);
      notify(`Removed ${buf.filePath} from the room`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete buffer');
    } finally {
      setBusy(false);
    }
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId || !activeBuffer || !commentBody.trim()) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/comments`, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          missionId,
          taskId,
          filePath: activeBuffer.filePath,
          contentDigest: activeBuffer.contentDigest,
          startLine: Math.max(1, commentLine),
          body: commentBody.trim(),
        }),
      });
      setCommentBody('');
      await loadSnapshot(true);
      notify('Added revision-aware comment');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add comment');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveComment = async (commentId: string, expectedDigest: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/comments/${encodeURIComponent(commentId)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({ expectedDigest }),
        },
      );
      await loadSnapshot(true);
      notify('Approved at verified revision digest');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval rejected');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/comments/${encodeURIComponent(commentId)}`, {
        method: 'DELETE',
      });
      await loadSnapshot(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete comment');
    } finally {
      setBusy(false);
    }
  };

  const handlePinFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId || !pinPath.trim()) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/context/pins`, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          missionId,
          taskId,
          filePath: pinPath.trim(),
          note: pinNote.trim() || null,
          shareConsent: isHost,
        }),
      });
      setPinPath('');
      setPinNote('');
      await loadSnapshot(true);
      notify('Pinned file to mission context');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to pin file');
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePin = async (pinId: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/context/pins/${encodeURIComponent(pinId)}`, {
        method: 'DELETE',
      });
      await loadSnapshot(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove pin');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId || !noteTitle.trim() || !noteBody.trim()) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/context/notes`, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          missionId,
          taskId,
          kind: noteKind,
          title: noteTitle.trim(),
          body: noteBody.trim(),
          toName: noteKind === 'handoff' ? noteToName.trim() || null : null,
          tags: noteTags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          shareConsent: isHost,
        }),
      });
      setNoteTitle('');
      setNoteBody('');
      setNoteToName('');
      setNoteTags('');
      await loadSnapshot(true);
      notify(`Saved ${noteKind}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save context note');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteNote = async (noteId: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/context/notes/${encodeURIComponent(noteId)}`, {
        method: 'DELETE',
      });
      await loadSnapshot(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete note');
    } finally {
      setBusy(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId) return;
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    setBusy(true);
    try {
      const results = await fetchJson<CollabSearchResult[]>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/context/search?q=${encodeURIComponent(searchQuery.trim())}`,
      );
      setSearchResults(results);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId) return;
    setBusy(true);
    try {
      const created = await fetchJson<CollabInviteCreated>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/invites`,
        {
          method: 'POST',
          body: JSON.stringify({
            role: inviteRole,
            ttlMinutes: inviteTtl,
            maxUses: inviteMaxUses,
            label: inviteLabel.trim() || null,
          }),
        },
      );
      setCreatedInvite(created);
      if (showInvite && shareOnInvite && activeBuffer && !activeBuffer.shareConsent) await handleToggleConsent(activeBuffer, true);
      setJoinOrigin(await reachableOrigin(fetchJson));
      setInviteLabel('');
      await loadSnapshot(true);
      notify('Invite link ready');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create invite');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/invites/${encodeURIComponent(inviteId)}/revoke`,
        { method: 'POST', body: JSON.stringify({ revokeSessions: true }) },
      );
      await loadSnapshot(true);
      notify('Revoked invite and linked sessions');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke invite');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateMemberRole = async (memberId: string, nextRole: CollabRole) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}`,
        { method: 'PATCH', body: JSON.stringify({ role: nextRole }) },
      );
      await loadSnapshot(true);
      notify(`Updated member role to ${nextRole}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update member role');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/sessions/${encodeURIComponent(sessionId)}/revoke`,
        { method: 'POST' },
      );
      await loadSnapshot(true);
      notify('Session revoked immediately');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke session');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyAudit = async () => {
    if (!roomId) return;
    setBusy(true);
    try {
      const res = await fetchJson<CollabAuditVerifyResult>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/audit/verify`,
      );
      setAuditVerify(res);
      notify(res.valid ? `Audit chain verified (${res.total} entries)` : `Integrity failure at seq ${res.brokenAtSeq}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to verify audit chain');
    } finally {
      setBusy(false);
    }
  };

  const handleReplayEvents = async () => {
    if (!roomId) return;
    setBusy(true);
    try {
      const res = await fetchJson<{ events: CollabEvent[]; nextSeq: number }>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/events?sinceSeq=${replayCursor}&limit=50`,
      );
      setReplayedEvents(res.events);
      setReplayCursor(res.nextSeq);
      await loadSnapshot(true);
      notify(`Replayed ${res.events.length} ordered events`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to replay events');
    } finally {
      setBusy(false);
    }
  };

  const handleHeartbeatPresence = async () => {
    if (!roomId) return;
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/presence`, {
        method: 'POST',
        body: JSON.stringify({
          clientId: clientIdRef.current,
          activeFilePath: activeBuffer?.filePath ?? null,
          cursor: activeBuffer && editorRef.current
            ? caretPosition(draftContentRef.current, editorRef.current.selectionStart)
            : null,
          status: Date.now() - lastTypedRef.current < 3000 ? 'editing' : 'active',
        }),
      });
    } catch {
      // Non-fatal presence heartbeat
    }
  };

  useEffect(() => {
    if (!roomId) return;
    const heartbeat = window.setInterval(() => {
      void handleHeartbeatPresence();
    }, 20_000);
    void handleHeartbeatPresence();
    return () => window.clearInterval(heartbeat);
  }, [roomId, activeBuffer?.id, activeBuffer?.filePath, fetchJson]);

  const handleCopyToken = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedToken(true);
      window.setTimeout(() => setCopiedToken(false), 1800);
    } catch {
      notify('Copy failed. Select the link and copy it by hand.');
    }
  };

  const loadProjectTree = useCallback(async () => {
    if (!projectId || !isHost) return;
    try {
      setProjectTree(await fetchJson<WorkbenchFileTreeResponse>(`/api/workbench/files/tree?${new URLSearchParams({ projectId })}`));
    } catch {
      // The files already in the room are still listed.
    }
  }, [projectId, isHost, fetchJson]);

  useEffect(() => {
    void loadProjectTree();
    // Agents and other editors change files too: look again when the person comes back.
    const onFocus = () => void loadProjectTree();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadProjectTree]);

  // Compare with the project copy, so the tab can say whether there is anything left to save.
  useEffect(() => {
    if (!activeBuffer || disk[activeBuffer.id] || !projectId || !isHost) return;
    const { id, filePath } = activeBuffer;
    let current = true;
    readProjectFile(filePath)
      .then((file) => {
        if (!current) return;
        const text = file ? file.content.replaceAll('\r\n', '\n') : null;
        if (file && text === sharedRef.current?.content && diskDigestRef.current.get(id) !== file.digest) rememberDigest(id, file.digest);
        setDisk((cur) => ({ ...cur, [id]: { text } }));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [activeBuffer?.id, projectId, isHost]);

  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  shortcutRef.current = (e) => {
    if (tab !== 'editor' || !(e.ctrlKey || e.metaKey) || e.altKey || document.querySelector('[role="dialog"]')) return;
    const key = e.key.toLowerCase();
    const inEditor = document.activeElement === editorRef.current;
    if (key === 'p' && !e.shiftKey) setShowQuickOpen(true);
    else if (key === 's' && !e.shiftKey) void (isHost && projectId ? handleSaveToProject() : flushDraft());
    else if (key === 'b' && !e.shiftKey) setShowExplorer((v) => !v);
    // Undo belongs to the shared history: the browser's own would also take back a teammate's text.
    else if (inEditor && autoSync && (key === 'z' || key === 'y')) void handleUndoRedo(key === 'y' || e.shiftKey ? 'redo' : 'undo');
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcutRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const colors = useMemo(() => memberColors(snapshot?.members ?? []), [snapshot?.members]);
  const livePresence = (snapshot?.presence ?? []).filter((p) => p.status !== 'offline' && p.expiresAt > Math.max(now, Date.now() - 5000));
  const others = livePresence.filter((p) => p.clientId !== clientIdRef.current);
  const followed = followingId ? others.find((p) => p.memberId === followingId) : undefined;

  useEffect(() => {
    if (!followingId) return;
    if (!followed) {
      setFollowingId(null);
      return;
    }
    if (!followed.activeFilePath) return;
    const target = snapshot?.buffers.find((b) => b.filePath === followed.activeFilePath);
    if (target && target.id !== activeBuffer?.id) void showBuffer(target.id);
    else if (target && followed.cursor) codeRef.current?.goTo(followed.cursor.line, followed.cursor.column, false);
  }, [followingId, followed?.activeFilePath, followed?.cursor?.line, followed?.cursor?.column, activeBuffer?.id]);

  // ---- Render states ----
  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-[14px] text-fg-subtle" role="status">
        <Spinner />
        Opening the shared editor
      </div>
    );
  }

  if (disconnected || (!snapshot && error)) {
    return (
      <div className="flex flex-1 flex-col justify-center px-6 sm:px-12">
          <EmptyState
            title={disconnected ? 'Cannot reach the FORGE host' : 'The shared editor did not open'}
            body={disconnected ? 'Check that FORGE is still running on the host machine, then try again.' : error}
            action={
              <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void loadSnapshot(false)}>
                Try again
              </Button>
            }
          />
      </div>
    );
  }

  if (!snapshot) return null;

  const openBuffers = snapshot.buffers.filter((b) => !closedTabs.has(b.id));
  const people = uniquePeople(others);
  const inThisFile = others.filter((p) => p.cursor && p.activeFilePath === activeBuffer?.filePath);
  const remoteCarets = inThisFile.map((p) => {
    const key = `${p.memberId}:${p.clientId}`;
    let entry = remoteCaretsRef.current.get(key);
    if (!entry || entry.stamp !== p.updatedAt || entry.bufferId !== activeBuffer!.id) {
      entry = { stamp: p.updatedAt, bufferId: activeBuffer!.id, offset: offsetAt(draftContentRef.current, p.cursor!.line, p.cursor!.column) };
      remoteCaretsRef.current.set(key, entry);
    }
    return { key, name: p.displayName, color: colors(p.memberId), offset: entry.offset };
  });
  const commentedLines = new Set(activeComments.map((c) => c.startLine));
  const onDisk = activeBuffer ? disk[activeBuffer.id] : undefined;
  const unsaved = isHost && Boolean(projectId) && Boolean(onDisk) && onDisk!.text !== draftContent;
  const language = activeBuffer ? languageForPath(activeBuffer.filePath) : 'text';
  const lockedBy = activeBuffer?.lockedByMemberId ? snapshot.members.find((m) => m.id === activeBuffer.lockedByMemberId) : undefined;
  const lockedOut = Boolean(lockedBy) && !isHost && lockedBy!.id !== snapshot.currentMember?.id;
  const nameCount = new Map<string, number>();
  for (const b of openBuffers) nameCount.set(baseName(b.filePath), (nameCount.get(baseName(b.filePath)) ?? 0) + 1);

  const files = new Map<string, FileTreeFile>();
  for (const entry of projectTree?.entries ?? []) {
    if (entry.kind === 'file') files.set(entry.path, { path: entry.path, modified: entry.modified });
  }
  for (const b of snapshot.buffers) {
    files.set(b.filePath, {
      path: b.filePath,
      modified: files.get(b.filePath)?.modified,
      open: !closedTabs.has(b.id),
      shared: b.shareConsent,
      locked: Boolean(b.lockedByMemberId),
      people: people.filter((p) => p.activeFilePath === b.filePath).map((p) => ({ name: p.displayName, color: colors(p.memberId) })),
    });
  }
  const paths = [...files.keys()];
  const starters = paths.filter((p) => /^(readme\.md|src\/[^/]+\.(ts|tsx|js|jsx|py|go|rs)|package\.json)$/i.test(p)).slice(0, 4);

  const inviteLink = createdInvite && (
    <div className="space-y-2 rounded-md border border-ok/35 bg-ok/10 p-3 text-[13px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-fg">Send this link. It is shown once.</span>
        <Button
          size="sm"
          variant="primary"
          icon={copiedToken ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          onClick={() => void handleCopyToken(joinLink(joinOrigin, createdInvite.token))}
        >
          {copiedToken ? 'Copied' : 'Copy link'}
        </Button>
      </div>
      <div className="mono break-all rounded bg-canvas px-2 py-1.5 text-[12px] text-fg">{joinLink(joinOrigin, createdInvite.token)}</div>
      <p className="text-fg-subtle">
        {isLoopbackOrigin(joinOrigin)
          ? 'Works on this computer only. Restart FORGE with --lan to invite people on your network.'
          : 'Works for anyone on your network.'}{' '}
        <a
          className="text-brand-light underline underline-offset-2"
          href={joinLink(window.location.origin, createdInvite.token)}
          target="_blank"
          rel="noreferrer"
        >
          Join as a guest in a new tab
        </a>
      </p>
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-surface">
      {/* Room bar */}
      <div className="flex min-h-11 shrink-0 items-center gap-3 border-b border-line bg-canvas pl-3 pr-2 max-md:flex-wrap max-md:gap-y-0">
        <div
          role="tablist"
          aria-label="Collaborative IDE sections"
          onKeyDown={onRovingKeyDown}
          className="flex min-w-0 items-stretch gap-4 overflow-x-auto max-md:order-last max-md:w-full"
        >
          {(
            [
              { key: 'editor', label: 'Editor', count: 0 },
              { key: 'context', label: 'Project Context', count: snapshot.pinnedFiles.length + snapshot.notes.length },
              { key: 'team', label: 'Team & Access', count: snapshot.members.filter((m) => !m.revokedAt).length },
              { key: 'audit', label: 'Audit & Replay', count: 0 },
            ] as const
          ).map((item) => {
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => {
                  if (tab === 'editor' && autoSync) void flushDraft();
                  setTab(item.key);
                }}
                className={cx(
                  'inline-flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-[13px] font-medium transition-colors focus-visible:-outline-offset-2',
                  active ? 'border-fg text-fg' : 'border-transparent text-fg-subtle hover:text-fg',
                )}
              >
                {item.label}
                {item.count > 0 && <span className="text-[12px] tabular-nums text-fg-faint">{item.count}</span>}
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2 max-md:w-full max-md:py-1.5">
          <span className="flex min-w-0 items-center gap-2 text-[12px] text-fg-subtle" title={`Room code ${snapshot.room.code}`}>
            {isHost && <span className="truncate max-lg:hidden">{snapshot.room.name}</span>}
            <RoleBadge role={effectiveRole} />
          </span>
          {people.length > 0 && (
            <div className="flex items-center gap-1" aria-label="People in this room">
              {people.slice(0, 5).map((p) => {
                const following = followingId === p.memberId;
                const where = p.activeFilePath ? ` in ${baseName(p.activeFilePath)}` : '';
                return (
                  <button
                    key={p.memberId}
                    type="button"
                    aria-pressed={following}
                    aria-label={following ? `Stop following ${p.displayName}` : `Follow ${p.displayName}`}
                    title={following ? `Stop following ${p.displayName}` : `Follow ${p.displayName}${where}`}
                    onClick={() => {
                      setTab('editor');
                      setFollowingId(following ? null : p.memberId);
                    }}
                    className="rounded-full p-0.5 transition-shadow hover:ring-2 hover:ring-line-strong"
                    style={following ? { boxShadow: `0 0 0 2px ${colors(p.memberId)}` } : undefined}
                  >
                    <ParticipantAvatar name={p.displayName} kind="human" color={colors(p.memberId)} size="sm" title="" />
                  </button>
                );
              })}
              {people.length > 5 && <span className="text-[12px] text-fg-subtle">+{people.length - 5}</span>}
            </div>
          )}
          {isHost && (
            <Button size="sm" variant="secondary" className="max-md:ml-auto" icon={<UserPlus className="h-3.5 w-3.5" />} onClick={() => setShowInvite(true)}>
              Invite
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-bad/35 bg-bad/10 px-3 py-2 text-[13px] text-bad">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {error}
          </span>
          <IconButton label="Dismiss" className="h-6 w-6 text-bad" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      )}

      {/* ---- EDITOR ---- */}
      {tab === 'editor' && (
        <div className="relative flex min-h-0 flex-1">
          {showExplorer && (
            <aside
              aria-label="Files"
              className="flex w-60 shrink-0 flex-col border-r border-line bg-canvas max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:w-72 max-md:shadow-pop"
            >
              <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-line pl-3 pr-1">
                <h3 className="text-[13px] font-semibold text-fg">Files</h3>
                <div className="flex">
                  {canEdit && (
                    <IconButton label="Open or create a file" className="h-7 w-7" onClick={() => setShowNewBuffer((v) => !v)}>
                      <Plus className="h-3.5 w-3.5" />
                    </IconButton>
                  )}
                  <IconButton label="Go to file" className="h-7 w-7" onClick={() => setShowQuickOpen(true)}>
                    <Search className="h-3.5 w-3.5" />
                  </IconButton>
                  <IconButton
                    label="Refresh files"
                    className="h-7 w-7"
                    onClick={() => {
                      void loadSnapshot(true);
                      void loadProjectTree();
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              </div>
              {showNewBuffer && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void openPath(newBufferPath);
                  }}
                  className="space-y-2 border-b border-line p-2"
                >
                  <input
                    autoFocus
                    className="field mono py-1.5 text-[12px]"
                    placeholder="src/example.ts"
                    value={newBufferPath}
                    onChange={(e) => setNewBufferPath(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setShowNewBuffer(false)}
                    aria-label="File path in the project"
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setShowNewBuffer(false)}>
                      Cancel
                    </Button>
                    <Button size="sm" variant="primary" type="submit" busy={busy} disabled={!newBufferPath.trim()}>
                      Open
                    </Button>
                  </div>
                </form>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto">
                {paths.length > 0 ? (
                  <FileTree files={[...files.values()]} activePath={activeBuffer?.filePath ?? null} onOpen={(path) => void openPath(path)} />
                ) : (
                  <p className="p-3 text-[13px] leading-relaxed text-fg-subtle">
                    {isHost ? (projectTree ? 'This project has no files yet.' : 'Reading the project files') : 'The host has not opened any files yet. They appear here when that happens.'}
                  </p>
                )}
                {projectTree?.truncated && (
                  <p className="px-3 py-2 text-[12px] text-fg-faint">Large project: only the first files are listed. Use + to open others by path.</p>
                )}
              </div>
            </aside>
          )}

          <div className="flex min-w-0 flex-1 flex-col">
            {/* Tabs and file actions */}
            <div className="flex h-9 shrink-0 items-stretch border-b border-line bg-canvas">
              <IconButton
                label={showExplorer ? 'Hide files' : 'Show files'}
                aria-pressed={showExplorer}
                className="h-full w-9 shrink-0 rounded-none border-r border-line focus-visible:-outline-offset-2"
                onClick={() => setShowExplorer((v) => !v)}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </IconButton>
              <div role="tablist" aria-label="Open files" onKeyDown={onRovingKeyDown} className="flex min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]">
                {openBuffers.map((b) => {
                  const active = b.id === activeBuffer?.id;
                  const name = baseName(b.filePath);
                  const pending = active ? isDirty || unsaved : disk[b.id] !== undefined && disk[b.id]!.text !== b.content;
                  return (
                    <div
                      key={b.id}
                      className={cx('group flex shrink-0 items-center border-r border-line pr-1', active ? 'bg-surface shadow-[inset_0_2px_0_var(--color-fg)]' : 'hover:bg-raised')}
                      onAuxClick={(e) => e.button === 1 && void closeTab(b)}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        tabIndex={active ? 0 : -1}
                        title={b.filePath}
                        onClick={() => void showBuffer(b.id)}
                        className={cx('flex h-full items-center gap-1.5 pl-3 pr-1 text-[13px] focus-visible:-outline-offset-2', active ? 'font-medium text-fg' : 'text-fg-subtle')}
                      >
                        {name}
                        {nameCount.get(name)! > 1 && <span className="text-[12px] font-normal text-fg-faint">{b.filePath.split('/').slice(-2, -1)[0] ?? '/'}</span>}
                        {b.lockedByMemberId && <Lock className="h-3 w-3 text-needs" aria-label="Locked" />}
                      </button>
                      <button
                        type="button"
                        aria-label={`Close ${name}`}
                        title={pending && isHost ? 'Not saved to the project yet. Closing keeps it in the room.' : 'Close tab'}
                        onClick={() => void closeTab(b)}
                        className="group/close flex h-5 w-5 items-center justify-center rounded-sm text-fg-faint hover:bg-hover hover:text-fg"
                      >
                        {pending && isHost && <span className="h-2 w-2 rounded-full bg-fg-subtle group-hover/close:hidden" />}
                        <X className={cx('h-3 w-3', pending && isHost ? 'hidden group-hover/close:block' : !active && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')} />
                      </button>
                    </div>
                  );
                })}
              </div>
              {activeBuffer && (
                <div className="flex shrink-0 items-center gap-0.5 border-l border-line px-1">
                  {canEdit && !activeBuffer.consentRequired && (
                    <span className="contents max-sm:hidden">
                      <IconButton label={`Undo your last edit (${MOD}Z)`} className="h-7 w-7 max-sm:hidden" onClick={() => void handleUndoRedo('undo')}>
                        <Undo2 className="h-3.5 w-3.5" />
                      </IconButton>
                      <IconButton label={`Redo your edit (${MOD}Shift+Z)`} className="h-7 w-7 max-sm:hidden" onClick={() => void handleUndoRedo('redo')}>
                        <Redo2 className="h-3.5 w-3.5" />
                      </IconButton>
                    </span>
                  )}
                  {isHost && (
                    <>
                      <IconButton
                        label={activeBuffer.lockedByMemberId ? 'Unlock file' : 'Lock file so only you can edit'}
                        className="h-7 w-7 max-sm:hidden"
                        onClick={() => void handleToggleLock(activeBuffer)}
                      >
                        {activeBuffer.lockedByMemberId ? <Unlock className="h-3.5 w-3.5 text-needs" /> : <Lock className="h-3.5 w-3.5" />}
                      </IconButton>
                      <IconButton label="Remove this file from the room" className="h-7 w-7 hover:text-bad max-sm:hidden" onClick={() => void handleDeleteBuffer(activeBuffer)}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </IconButton>
                    </>
                  )}
                  <button
                    type="button"
                    aria-pressed={showComments}
                    aria-label={`Comments, ${activeComments.length} on this file`}
                    title="Comments"
                    onClick={() => setShowComments((v) => !v)}
                    className={cx('inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] tabular-nums transition-colors', showComments ? 'bg-hover text-fg' : 'text-fg-subtle hover:bg-hover hover:text-fg')}
                  >
                    <MessageSquare className="h-3.5 w-3.5" />
                    {activeComments.length > 0 && activeComments.length}
                  </button>
                  {isHost && projectId && (
                    <Button
                      size="sm"
                      variant={unsaved ? 'primary' : 'ghost'}
                      className="!h-7 px-2.5"
                      icon={<Save className="h-3.5 w-3.5" />}
                      busy={busy}
                      aria-label="Save to project"
                      title={`Save to project (${MOD}S)`}
                      onClick={() => void handleSaveToProject()}
                    >
                      <span className="max-lg:hidden">Save to project</span>
                    </Button>
                  )}
                </div>
              )}
            </div>

            {activeBuffer && (
              <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-1 text-[12px] text-fg-subtle">
                <span className="mono min-w-0 truncate" title={activeBuffer.filePath}>
                  {activeBuffer.filePath}
                </span>
                {lockedBy && (
                  <span className="flex items-center gap-1 text-needs">
                    <Lock className="h-3 w-3" />
                    Locked by {lockedBy.id === snapshot.currentMember?.id ? 'you' : lockedBy.displayName}
                  </span>
                )}
                <label className="ml-auto flex items-center gap-2">
                  {activeBuffer.shareConsent ? 'Everyone in this room can see this file' : isHost ? 'Only you can see this file' : 'Private to the host'}
                  {isHost && (
                    <Switch
                      checked={activeBuffer.shareConsent}
                      onChange={(next) => void handleToggleConsent(activeBuffer, next)}
                      label="Share this file with the room"
                    />
                  )}
                </label>
              </div>
            )}

            {conflicts.length > 0 && (
              <div role="alert" className="max-h-[40%] shrink-0 space-y-2 overflow-y-auto border-b border-bad/40 bg-bad/10 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-bad">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    You and a teammate changed the same lines
                  </div>
                  <div className="flex gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => resolveConflict('theirs')}>
                      Use shared version
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => resolveConflict('mine')}>
                      Keep my version
                    </Button>
                  </div>
                </div>
                {conflicts.map((c, idx) => (
                  <div key={idx} className="mono grid grid-cols-1 gap-2 rounded border border-line bg-canvas p-2 text-[12px] sm:grid-cols-2">
                    <div>
                      <div className="mb-1 text-fg-faint">Shared version, line {c.startLine}</div>
                      <pre className="overflow-x-auto text-ok">{c.oursLines.join('\n') || '(empty)'}</pre>
                    </div>
                    <div>
                      <div className="mb-1 text-fg-faint">Yours</div>
                      <pre className="overflow-x-auto text-warn">{c.theirsLines.join('\n') || '(empty)'}</pre>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="flex min-h-0 flex-1">
              {!activeBuffer ? (
                <div className="flex min-w-0 flex-1 flex-col justify-center overflow-y-auto px-6 py-8 sm:px-12">
                  <p className="headline text-[34px] leading-[1.02] text-fg">Open a file to start</p>
                  <p className="mt-3 max-w-[52ch] text-[15px] leading-relaxed text-fg-muted">
                    {isHost
                      ? 'Pick one from the project. It stays private until you turn on sharing, then anyone you invite can edit it with you.'
                      : 'Files appear here when the host opens them. They stay private until the host turns on sharing.'}
                  </p>
                  {starters.length > 0 && (
                    <div className="mt-5 flex flex-wrap gap-2">
                      {starters.map((path) => (
                        <Button key={path} size="sm" className="mono" icon={<FileCode2 className="h-3.5 w-3.5" />} onClick={() => void openPath(path)}>
                          {path}
                        </Button>
                      ))}
                    </div>
                  )}
                  <dl className="mt-8 grid w-fit grid-cols-[auto_auto] gap-x-4 gap-y-2 text-[13px] text-fg-subtle max-sm:hidden">
                    {(
                      [
                        ['P', 'Go to file'],
                        ['F', 'Find in this file'],
                        ['S', isHost ? 'Save to project' : 'Sync now'],
                        ['/', 'Comment or uncomment lines'],
                        ['B', 'Show or hide files'],
                      ] as const
                    ).map(([key, what]) => (
                      <React.Fragment key={key}>
                        <dt>
                          <Kbd>{MOD + key}</Kbd>
                        </dt>
                        <dd>{what}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </div>
              ) : activeBuffer.consentRequired ? (
                <div className="flex min-w-0 flex-1 flex-col justify-center px-6 sm:px-12">
                  <EmptyState
                    title="The host has not shared this file"
                    body="Files stay on the host machine until they turn on sharing. Ask them to share this one. It opens here by itself when they do."
                  />
                </div>
              ) : (
                <CodeEditor
                  path={activeBuffer.filePath}
                  value={draftContent}
                  mount={mountEditor}
                  handle={codeRef}
                  readOnly={!canEdit || lockedOut}
                  label={`Code editor for ${activeBuffer.filePath}`}
                  onInput={(value) => {
                    lastTypedRef.current = Date.now();
                    undoRunRef.current += 1;
                    setFollowingId(null);
                    moveRemoteCarets(draftContentRef.current, value);
                    draftContentRef.current = value;
                    setDraftContent(value);
                  }}
                  onCaret={(position) => {
                    setCaret(position);
                    setCommentLine(position.line);
                    sendCursor();
                  }}
                  onBlur={() => void handleHeartbeatPresence()}
                  onUserMove={() => setFollowingId(null)}
                  caretLine={caret.line}
                  remoteCarets={remoteCarets}
                  markedLines={commentedLines}
                  onLineClick={
                    canEdit
                      ? (line) => {
                          setCommentLine(line);
                          setShowComments(true);
                          window.setTimeout(() => document.getElementById('collab-comment-body')?.focus(), 0);
                        }
                      : undefined
                  }
                />
              )}

              {activeBuffer && showComments && (
                <aside
                  aria-label="Comments"
                  className="flex w-72 shrink-0 flex-col border-l border-line bg-canvas max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-30 max-lg:shadow-pop"
                >
                  <div className="flex h-8 shrink-0 items-center justify-between border-b border-line pl-3 pr-1">
                    <h3 className="text-[13px] font-semibold text-fg">Comments</h3>
                    <IconButton label="Close comments" className="h-7 w-7" onClick={() => setShowComments(false)}>
                      <X className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    {canEdit && (
                      <form onSubmit={handleAddComment} className="space-y-2 border-b border-line p-3">
                        <label className="flex items-center gap-2 text-[12px] text-fg-subtle">
                          Line
                          <input
                            type="number"
                            min={1}
                            value={commentLine}
                            onChange={(e) => setCommentLine(Math.max(1, Number(e.target.value) || 1))}
                            className="field mono w-20 py-1 text-[12px]"
                          />
                        </label>
                        <textarea
                          id="collab-comment-body"
                          rows={3}
                          aria-label="Comment"
                          placeholder="Ask or explain something about this line"
                          value={commentBody}
                          onChange={(e) => setCommentBody(e.target.value)}
                          className="field resize-none text-[13px]"
                        />
                        <div className="flex justify-end">
                          <Button size="sm" variant="primary" type="submit" busy={busy} disabled={!commentBody.trim()}>
                            Post comment
                          </Button>
                        </div>
                      </form>
                    )}
                    {activeComments.length === 0 ? (
                      <p className="p-3 text-[13px] leading-relaxed text-fg-subtle">
                        No comments on this file yet.{canEdit && ' Click a line number to start one.'}
                      </p>
                    ) : (
                      <ul className="divide-y divide-line">
                        {activeComments.map((c) => (
                          <li key={c.id} className="space-y-1.5 p-3 text-[13px]">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-fg">{c.authorName}</span>
                              <span className="flex items-center gap-1">
                                <button
                                  type="button"
                                  className="mono rounded-sm px-1 text-[12px] text-brand-light hover:underline"
                                  onClick={() => codeRef.current?.goTo(c.startLine)}
                                >
                                  Line {c.startLine}
                                </button>
                                {c.approvedDigest && <Badge tone="ok">Approved</Badge>}
                              </span>
                            </div>
                            <p className="whitespace-pre-wrap leading-relaxed text-fg-muted">{c.body}</p>
                            {c.stale && <p className="text-[12px] text-needs">The file has changed since this was written.</p>}
                            <div className="flex items-center justify-between gap-2 text-[12px] text-fg-faint">
                              <span title={`Written against ${shortDigest(c.contentDigest)}`}>{fmtRelative(c.createdAt)}</span>
                              <span className="flex items-center gap-1">
                                {canEdit && !c.approvedDigest && !c.stale && (
                                  <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => void handleApproveComment(c.id, activeBuffer.contentDigest)}>
                                    Approve
                                  </Button>
                                )}
                                {(isHost || c.authorId === snapshot.currentMember?.id) && (
                                  <IconButton label="Delete comment" className="h-7 w-7 hover:text-bad" onClick={() => void handleDeleteComment(c.id)}>
                                    <Trash2 className="h-3 w-3" />
                                  </IconButton>
                                )}
                              </span>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </aside>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Status bar */}
      {tab === 'editor' && (
        <footer className="flex h-7 shrink-0 items-center gap-4 overflow-hidden whitespace-nowrap border-t border-line bg-canvas px-3 text-[12px] text-fg-subtle">
          <span
            role="status"
            className={cx('flex items-center gap-1.5', liveStatus !== 'connected' && 'font-medium text-warn')}
            title={snapshot.posture.summary}
          >
            <Dot tone={liveStatus === 'connected' ? 'ok' : 'warn'} live={liveStatus !== 'connected'} />
            {liveStatus === 'connected' ? 'Live' : liveStatus === 'connecting' ? 'Connecting' : 'Offline, reconnecting'}
          </span>
          {followed ? (
            <span className="flex items-center gap-1.5 font-medium" style={{ color: colors(followed.memberId) }}>
              Following {followed.displayName}
            </span>
          ) : (
            <span className="max-md:hidden">
              {people.length === 0 ? 'Just you here' : `${people.length + 1} people here`}
            </span>
          )}
          <span className="ml-auto" />
          {activeBuffer && !activeBuffer.consentRequired && (
            <>
              {canEdit && !lockedOut ? (
                <>
                  <span aria-live="polite" className={cx(isDirty && !syncing && !autoSync && 'font-medium text-warn')}>
                    {conflicts.length > 0 ? 'Waiting for your choice' : syncing ? 'Syncing' : isDirty ? (liveStatus === 'connected' ? 'Edited' : 'Edits kept here') : `Synced v${activeBuffer.version}`}
                  </span>
                  {!autoSync && isDirty && (
                    <button type="button" className="font-medium text-brand-light hover:underline" onClick={() => void syncDraft()}>
                      Sync now
                    </button>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoSync}
                    aria-label="Sync while typing"
                    title="Send your edits to the room as you type"
                    onClick={() => setAutoSync((v) => !v)}
                    className="hover:text-fg max-md:hidden"
                  >
                    Live sync {autoSync ? 'on' : 'off'}
                  </button>
                </>
              ) : (
                <span>Read only</span>
              )}
              <span className="tabular-nums">
                Ln {caret.line}, Col {caret.column}
                {caret.selected > 0 && ` (${caret.selected} selected)`}
              </span>
              <span className="max-sm:hidden">{languageLabel(language)}</span>
            </>
          )}
        </footer>
      )}

      {toast && (
        <div role="status" className="pointer-events-none absolute bottom-10 left-1/2 z-40 -translate-x-1/2 rounded-md bg-fg px-3 py-1.5 text-[13px] text-canvas shadow-pop">
          {toast}
        </div>
      )}

      {showQuickOpen && <QuickOpen paths={paths} loading={isHost && Boolean(projectId) && !projectTree} onOpen={(path) => void openPath(path)} onClose={() => setShowQuickOpen(false)} />}

      {showInvite && (
        <Modal
          title="Invite someone to edit"
          description="They join from a link in their browser. No account or install."
          onClose={() => {
            setShowInvite(false);
            setCreatedInvite(null);
          }}
          onSubmit={(e) => void handleCreateInvite(e)}
          footer={
            createdInvite ? undefined : (
              <Button type="submit" variant="primary" busy={busy}>
                Create link
              </Button>
            )
          }
        >
          {inviteLink || (
            <>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-[14px] text-fg-muted">
                {(['editor', 'viewer'] as const).map((role) => (
                  <label key={role} className="flex items-center gap-2">
                    <input type="radio" name="invite-role" checked={inviteRole === role} onChange={() => setInviteRole(role)} />
                    {role === 'editor' ? 'Can edit' : 'Can only watch'}
                  </label>
                ))}
              </div>
              {activeBuffer && !activeBuffer.shareConsent && (
                <label className="flex items-start gap-2 text-[14px] text-fg-muted">
                  <input type="checkbox" className="mt-1" checked={shareOnInvite} onChange={(e) => setShareOnInvite(e.target.checked)} />
                  <span>
                    Also share <span className="mono text-[13px] text-fg">{activeBuffer.filePath}</span>. Guests only see files you share.
                  </span>
                </label>
              )}
              <p className="text-[13px] text-fg-subtle">
                The link works for {inviteMaxUses} {inviteMaxUses === 1 ? 'person' : 'people'} and stops working after {inviteTtl} minutes. You can revoke it any time in Team &amp; Access.
              </p>
            </>
          )}
        </Modal>
      )}

      {confirmation && (
        <Modal
          title={confirmation.title}
          onClose={() => answer(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => answer(false)}>
                Cancel
              </Button>
              <Button variant={confirmation.tone} onClick={() => answer(true)}>
                {confirmation.action}
              </Button>
            </>
          }
        >
          <p className="text-[14px] leading-relaxed text-fg-muted">{confirmation.body}</p>
        </Modal>
      )}

      {/* ---- TAB 2: PROJECT CONTEXT ---- */}
      {tab !== 'editor' && (
        <div className="min-h-0 flex-1 overflow-y-auto bg-canvas p-4 sm:p-6">
      {tab === 'context' && (
        <div className="space-y-3">
          <form onSubmit={handleSearch} className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-faint" />
              <input
                className="field pl-8"
                placeholder="Search pinned files, decisions, handoff notes, and comments…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <Button type="submit" variant="secondary" busy={busy}>
              Search
            </Button>
            {searchResults !== null && (
              <Button variant="ghost" onClick={() => { setSearchQuery(''); setSearchResults(null); }}>
                Clear
              </Button>
            )}
          </form>

          {searchResults !== null && (
            <Panel title={`Search Results (${searchResults.length})`}>
              {searchResults.length === 0 ? (
                <p className="p-4 text-[12px] text-fg-faint">No matching context entries found.</p>
              ) : (
                <ul className="divide-y divide-line">
                  {searchResults.map((r) => (
                    <li key={`${r.kind}-${r.id}`} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Badge tone={r.kind === 'decision' ? 'ok' : r.kind === 'handoff' ? 'run' : 'neutral'}>{r.kind}</Badge>
                          <span className="truncate font-medium text-fg">{r.title}</span>
                          {r.stale && <Badge tone="needs">Stale</Badge>}
                        </div>
                        <p className="mt-0.5 text-[12px] text-fg-subtle">{r.snippet}</p>
                      </div>
                      {r.filePath && onOpenFile && (
                        <Button size="sm" variant="ghost" onClick={() => onOpenFile(r.filePath!)}>
                          Open
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* Pinned Files */}
            <Panel title="Mission-Pinned Files">
              <div className="space-y-3 p-3">
                {canEdit && (
                  <form onSubmit={handlePinFile} className="space-y-2 rounded-md border border-line bg-canvas p-2.5">
                    <div className="flex gap-2">
                      <input
                        className="field mono text-[12px]"
                        placeholder="src/routes/api.ts"
                        value={pinPath}
                        onChange={(e) => setPinPath(e.target.value)}
                      />
                      <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!pinPath.trim()}>
                        Pin
                      </Button>
                    </div>
                    <input
                      className="field text-[12px]"
                      placeholder="Why this file matters (optional)"
                      value={pinNote}
                      onChange={(e) => setPinNote(e.target.value)}
                    />
                  </form>
                )}

                {snapshot.pinnedFiles.length === 0 ? (
                  <p className="py-6 text-center text-[12px] text-fg-faint">No files pinned to this mission yet.</p>
                ) : (
                  <ul className="space-y-2">
                    {snapshot.pinnedFiles.map((p) => (
                      <li key={p.id} className="flex items-start justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate mono text-[12px] text-fg">{p.filePath}</span>
                            <Badge tone="faint" className="mono">{shortDigest(p.pinnedDigest)}</Badge>
                            {p.stale && <Badge tone="needs">Stale</Badge>}
                            {!p.shareConsent && <Badge tone="warn">Local-only</Badge>}
                          </div>
                          {p.note && <p className="mt-1 text-[11.5px] text-fg-subtle">{p.note}</p>}
                        </div>
                        {canEdit && (
                          <IconButton label="Remove pin" className="hover:text-bad" onClick={() => void handleDeletePin(p.id)}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </IconButton>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Panel>

            {/* Decisions & Handoff Notes */}
            <Panel title="Decisions & Agent Handoffs">
              <div className="space-y-3 p-3">
                {canEdit && (
                  <form onSubmit={handleCreateNote} className="space-y-2 rounded-md border border-line bg-canvas p-2.5">
                    <div className="flex flex-wrap gap-2">
                      <select
                        aria-label="Context note kind"
                        className="field w-32"
                        value={noteKind}
                        onChange={(e) => setNoteKind(e.target.value as CollabContextNoteKind)}
                      >
                        <option value="decision">Decision</option>
                        <option value="handoff">Handoff</option>
                        <option value="note">Note</option>
                      </select>
                      <input
                        className="field flex-1"
                        placeholder="Title"
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                      />
                    </div>
                    {noteKind === 'handoff' && (
                      <input
                        className="field"
                        placeholder="Handoff recipient (agent or teammate)"
                        value={noteToName}
                        onChange={(e) => setNoteToName(e.target.value)}
                      />
                    )}
                    <textarea
                      rows={2}
                      className="field resize-none"
                      placeholder="Context, rationale, or next steps…"
                      value={noteBody}
                      onChange={(e) => setNoteBody(e.target.value)}
                    />
                    <div className="flex items-center gap-2">
                      <input
                        className="field flex-1 text-[12px]"
                        placeholder="tags (comma-separated)"
                        value={noteTags}
                        onChange={(e) => setNoteTags(e.target.value)}
                      />
                      <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!noteTitle.trim() || !noteBody.trim()}>
                        Save
                      </Button>
                    </div>
                  </form>
                )}

                {snapshot.notes.length === 0 ? (
                  <p className="py-6 text-center text-[12px] text-fg-faint">No shared decisions or handoffs yet.</p>
                ) : (
                  <ul className="space-y-2">
                    {snapshot.notes.map((n) => (
                      <li key={n.id} className="rounded-md border border-line bg-canvas px-3 py-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone={n.kind === 'decision' ? 'ok' : n.kind === 'handoff' ? 'run' : 'neutral'}>{n.kind}</Badge>
                              <span className="font-medium text-fg">{n.title}</span>
                              {n.toName && <span className="text-[11px] text-fg-faint">→ {n.toName}</span>}
                            </div>
                            <p className="mt-1 whitespace-pre-wrap text-[12px] text-fg-muted">{n.body}</p>
                            {n.tags.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {n.tags.map((t) => (
                                  <span key={t} className="rounded bg-raised px-1.5 py-px mono text-[10px] text-fg-subtle">
                                    #{t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                          {(isHost || n.authorId === snapshot.currentMember?.id) && (
                            <IconButton label="Delete note" className="hover:text-bad" onClick={() => void handleDeleteNote(n.id)}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </IconButton>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Panel>
          </div>
        </div>
      )}

      {/* ---- TAB 3: TEAM & ACCESS ---- */}
      {tab === 'team' && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Panel title={`Members (${snapshot.members.filter((m) => !m.revokedAt).length})`}>
            <ul className="divide-y divide-line">
              {snapshot.members.map((m) => (
                <li key={m.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ParticipantAvatar name={m.displayName} kind="human" color={colors.get(m.id) ?? m.color} size="sm" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-fg">{m.displayName}</span>
                        {m.revokedAt && <Badge tone="bad">Revoked</Badge>}
                      </div>
                      <p className="truncate text-[11px] text-fg-faint">
                        {m.ownedPaths.length > 0 ? `Owned: ${m.ownedPaths.join(', ')}` : 'All consented paths'} · {fmtRelative(m.lastSeenAt)}
                      </p>
                    </div>
                  </div>
                  {isHost && m.role !== 'host' && !m.revokedAt ? (
                    <select
                      aria-label={`Role for ${m.displayName}`}
                      className="field w-24 py-1 text-[11.5px]"
                      value={m.role}
                      onChange={(e) => void handleUpdateMemberRole(m.id, e.target.value as CollabRole)}
                    >
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  ) : (
                    <RoleBadge role={m.role} />
                  )}
                </li>
              ))}
            </ul>
          </Panel>

          <div className="space-y-3">
            {/* Invitations */}
            <Panel
              title={
                <span className="flex items-center gap-1.5">
                  <UserPlus className="h-3.5 w-3.5" />
                  Expiring Invitations
                </span>
              }
            >
              <div className="space-y-3 p-3">
                {isHost ? (
                  <form onSubmit={handleCreateInvite} className="space-y-2 rounded-md border border-line bg-canvas p-2.5">
                    <div className="grid grid-cols-3 gap-2">
                      <select
                        aria-label="Invite role"
                        className="field"
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as 'editor' | 'viewer')}
                      >
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                      <input
                        type="number"
                        min={1}
                        max={10080}
                        aria-label="TTL minutes"
                        className="field mono"
                        value={inviteTtl}
                        onChange={(e) => setInviteTtl(Math.max(1, Number(e.target.value) || 60))}
                        title="Expiration TTL in minutes"
                      />
                      <input
                        type="number"
                        min={1}
                        max={500}
                        aria-label="Max uses"
                        className="field mono"
                        value={inviteMaxUses}
                        onChange={(e) => setInviteMaxUses(Math.max(1, Number(e.target.value) || 1))}
                        title="Max invite uses"
                      />
                    </div>
                    <div className="flex gap-2">
                      <input
                        className="field flex-1"
                        placeholder="Label (e.g. Frontend reviewer)"
                        value={inviteLabel}
                        onChange={(e) => setInviteLabel(e.target.value)}
                      />
                      <Button type="submit" size="sm" variant="primary" busy={busy}>
                        Create invite
                      </Button>
                    </div>
                  </form>
                ) : (
                  <p className="text-[12px] text-fg-faint">Only the room host can create or revoke invitations.</p>
                )}

                {!showInvite && inviteLink}

                {snapshot.invites.length > 0 && (
                  <ul className="space-y-1.5">
                    {snapshot.invites.map((inv) => {
                      const expired = inv.expiresAt <= Date.now();
                      return (
                        <li key={inv.id} className="flex items-center justify-between gap-2 rounded-md border border-line bg-canvas px-2.5 py-2 text-[11.5px]">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <RoleBadge role={inv.role} />
                              <span className="truncate text-fg">{inv.label ?? 'Team invite'}</span>
                              {inv.revokedAt ? <Badge tone="bad">Revoked</Badge> : expired ? <Badge tone="warn">Expired</Badge> : <Badge tone="ok">Active</Badge>}
                            </div>
                            <p className="mt-0.5 mono text-[10.5px] text-fg-faint">
                              {inv.usedCount}/{inv.maxUses} used
                            </p>
                          </div>
                          {isHost && !inv.revokedAt && (
                            <Button size="sm" variant="danger" onClick={() => void handleRevokeInvite(inv.id)}>
                              Revoke
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </Panel>

            {/* Sessions */}
            <Panel
              title={
                <span className="flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5" />
                  Sessions ({snapshot.sessions.length})
                </span>
              }
            >
              <ul className="divide-y divide-line">
                {snapshot.sessions.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-2 px-3.5 py-2 text-[12px]">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-fg">{s.displayName}</span>
                        <span className="mono text-[10px] text-fg-faint">{s.clientId}</span>
                        {s.revokedAt ? <Badge tone="bad">Revoked</Badge> : <Badge tone="ok">Active</Badge>}
                      </div>
                      <p className="text-[11px] text-fg-faint">Seen {fmtRelative(s.lastSeenAt)}</p>
                    </div>
                    {!s.revokedAt && (isHost || s.memberId === snapshot.currentMember?.id) && (
                      <Button size="sm" variant="danger" onClick={() => void handleRevokeSession(s.id)}>
                        Revoke
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        </div>
      )}

      {/* ---- TAB 4: AUDIT & EVENT REPLAY ---- */}
      {tab === 'audit' && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Panel
            title="Immutable Audit History"
            actions={
              <Button size="sm" variant="secondary" icon={<ShieldCheck className="h-3.5 w-3.5" />} busy={busy} onClick={() => void handleVerifyAudit()}>
                Verify chain
              </Button>
            }
          >
            <div className="space-y-2 p-3">
              {auditVerify && (
                <div
                  className={cx(
                    'flex items-center gap-2 rounded-md border px-3 py-2 text-[12px]',
                    auditVerify.valid ? 'border-ok/35 bg-ok/10 text-ok' : 'border-bad/35 bg-bad/10 text-bad',
                  )}
                >
                  {auditVerify.valid ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                  <span>
                    {auditVerify.valid
                      ? `Chain intact across ${auditVerify.total} entries · head ${shortDigest(auditVerify.headHash)}`
                      : `Tampering detected at seq ${auditVerify.brokenAtSeq}`}
                  </span>
                </div>
              )}

              <ul className="max-h-[380px] space-y-1.5 overflow-y-auto">
                {snapshot.audit.map((a) => (
                  <li key={a.id} className="rounded-md border border-line bg-canvas px-3 py-2 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="mono font-medium text-fg">
                        #{a.seq} {a.action}
                      </span>
                      <span className="text-fg-faint">{fmtRelative(a.createdAt)}</span>
                    </div>
                    <p className="mt-0.5 text-fg-muted">{a.detail}</p>
                    <p className="mt-0.5 mono text-[10px] text-fg-faint">
                      {a.actorName} ({a.actorRole}) · {shortDigest(a.entryHash)}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          </Panel>

          <Panel
            title={`Durable Event Log (cursor: ${replayCursor} / latest: ${snapshot.latestSeq})`}
            actions={
              <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} busy={busy} onClick={() => void handleReplayEvents()}>
                Replay since #{replayCursor}
              </Button>
            }
          >
            <div className="p-3">
              {replayedEvents.length === 0 ? (
                <p className="py-8 text-center text-[12px] text-fg-faint">
                  Click &ldquo;Replay since #{replayCursor}&rdquo; to fetch ordered events for reconnection.
                </p>
              ) : (
                <ul className="max-h-[380px] space-y-1.5 overflow-y-auto">
                  {replayedEvents.map((ev) => (
                    <li key={ev.id} className="rounded-md border border-line bg-canvas px-3 py-2 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="mono text-run">
                          seq {ev.seq} · {ev.type}
                        </span>
                        <span className="text-fg-faint">{ev.actorName}</span>
                      </div>
                      {ev.clientEventId && (
                        <p className="mt-0.5 mono text-[10px] text-fg-faint">dedupe: {ev.clientEventId}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Panel>
        </div>
      )}
        </div>
      )}
    </div>
  );
};
