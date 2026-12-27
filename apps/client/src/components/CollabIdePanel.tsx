import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  History,
  KeyRound,
  Lock,
  MessageSquare,
  Pin,
  Plus,
  Redo2,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Undo2,
  Unlock,
  UserPlus,
  Users,
  WifiOff,
} from 'lucide-react';
import type {
  CollabAuditVerifyResult,
  CollabBuffer,
  CollabContextNoteKind,
  CollabEvent,
  CollabInviteCreated,
  CollabPatchConflict,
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

function defaultApiFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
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
  const [error, setError] = useState<string | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Editor state
  const [selectedBufferId, setSelectedBufferId] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState('');
  const [draftBaseVersion, setDraftBaseVersion] = useState<number>(1);
  const [conflicts, setConflicts] = useState<CollabPatchConflict[]>([]);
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

  // Audit & event replay state
  const [auditVerify, setAuditVerify] = useState<CollabAuditVerifyResult | null>(null);
  const [replayedEvents, setReplayedEvents] = useState<CollabEvent[]>([]);
  const [replayCursor, setReplayCursor] = useState(0);
  const [liveStatus, setLiveStatus] = useState<CollabLiveStatus>('connecting');

  const clientIdRef = useRef(`ui-${Math.random().toString(36).slice(2, 10)}`);
  const draftContentRef = useRef('');
  const draftBaseVersionRef = useRef(1);
  const serverBufferRef = useRef<{ id: string; content: string; version: number } | null>(null);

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
      setError(null);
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
        if (data.buffers.length > 0) {
          setSelectedBufferId((cur) => {
            const exists = data.buffers.some((b) => b.id === cur);
            return exists ? cur : data.buffers[0]!.id;
          });
        }
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (!status || status === 0) setDisconnected(true);
        setError(err instanceof Error ? err.message : 'Unable to load collaboration room');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [fetchJson, projectId, roomIdProp],
  );

  useEffect(() => {
    void loadSnapshot(false);
  }, [loadSnapshot]);

  const activeBuffer: CollabBuffer | null = useMemo(() => {
    if (!snapshot) return null;
    return snapshot.buffers.find((b) => b.id === selectedBufferId) ?? snapshot.buffers[0] ?? null;
  }, [snapshot, selectedBufferId]);

  useEffect(() => {
    if (!activeBuffer) {
      setDraftContent('');
      setDraftBaseVersion(1);
      setConflicts([]);
      draftContentRef.current = '';
      draftBaseVersionRef.current = 1;
      serverBufferRef.current = null;
      return;
    }

    const previous = serverBufferRef.current;
    const changedBuffer = previous?.id !== activeBuffer.id;
    if (changedBuffer) {
      setDraftContent(activeBuffer.content);
      setDraftBaseVersion(activeBuffer.version);
      setConflicts([]);
      draftContentRef.current = activeBuffer.content;
      draftBaseVersionRef.current = activeBuffer.version;
      serverBufferRef.current = {
        id: activeBuffer.id,
        content: activeBuffer.content,
        version: activeBuffer.version,
      };
      return;
    }

    const localDraftChanged = draftContentRef.current !== (previous?.content ?? activeBuffer.content);
    if (!localDraftChanged) {
      setDraftContent(activeBuffer.content);
      setDraftBaseVersion(activeBuffer.version);
      setConflicts([]);
      draftContentRef.current = activeBuffer.content;
      draftBaseVersionRef.current = activeBuffer.version;
    } else if (activeBuffer.version > (previous?.version ?? draftBaseVersionRef.current)) {
      setConflicts([{
        startLine: 1,
        endLine: Math.max(1, activeBuffer.content.split('\n').length),
        baseLines: (previous?.content ?? '').split('\n'),
        oursLines: activeBuffer.content.split('\n'),
        theirsLines: draftContentRef.current.split('\n'),
        reason: 'Remote changes arrived while this buffer has an unsaved local draft.',
      }]);
      setError('Remote changes cannot safely overwrite your unsaved draft. Keep the local draft or discard it explicitly.');
    }

    serverBufferRef.current = {
      id: activeBuffer.id,
      content: activeBuffer.content,
      version: activeBuffer.version,
    };
  }, [activeBuffer?.id, activeBuffer?.version, activeBuffer?.content]);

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
      onStatus: (status) => setLiveStatus(status),
      onError: (code, message) => {
        setError(code === 'FORBIDDEN' || code === 'UNAUTHORIZED'
          ? `${code}: ${message}`
          : message);
      },
      onEvent: async (event) => {
        setReplayedEvents((current) => {
          if (current.some((item) => item.id === event.id)) return current;
          return [event, ...current].slice(0, 100);
        });
        setReplayCursor((current) => Math.max(current, event.seq));
        await loadSnapshot(true);
      },
    });
    transport.start();
    return () => transport.close();
  }, [roomId, authTokenProvider, loadSnapshot]);

  const activeComments = useMemo(() => {
    if (!snapshot || !activeBuffer) return [];
    return snapshot.comments.filter((c) => c.filePath === activeBuffer.filePath);
  }, [snapshot, activeBuffer]);

  const isDirty = activeBuffer !== null && draftContent !== activeBuffer.content;

  // ---- Actions ----
  const handleCreateBuffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomId || !newBufferPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await fetchJson<CollabBuffer>(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers`, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          taskId,
          filePath: newBufferPath.trim(),
          content: '',
          shareConsent: false,
          clientEventId: `buf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      });
      setNewBufferPath('');
      setShowNewBuffer(false);
      setSelectedBufferId(created.id);
      await loadSnapshot(true);
      notify(`Opened ${created.filePath} (local-only until consent granted)`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create buffer');
    } finally {
      setBusy(false);
    }
  };

  const handleSavePatch = async () => {
    if (!roomId || !activeBuffer) return;
    setBusy(true);
    setError(null);
    setConflicts([]);
    try {
      const res = await fetchJson<{
        status: 'applied' | 'merged' | 'conflict' | 'duplicate';
        buffer: CollabBuffer;
        conflicts: CollabPatchConflict[];
      }>(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(activeBuffer.id)}/patch`, {
        method: 'POST',
        body: JSON.stringify({
          baseVersion: draftBaseVersion,
          clientId: clientIdRef.current,
          clientEventId: `patch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          taskId,
          operations: [{ kind: 'set-content', content: draftContent }],
          summary: 'Manual IDE patch',
        }),
      });
      if (res.status === 'conflict') {
        setConflicts(res.conflicts);
        setError(res.conflicts.length > 0
          ? 'Concurrent edit conflict detected. Keep or explicitly discard the local draft before retrying.'
          : 'Concurrent edit conflict detected. The local draft was preserved.');
        await loadSnapshot(true);
        return;
      }
      setDraftContent(res.buffer.content);
      setDraftBaseVersion(res.buffer.version);
      draftContentRef.current = res.buffer.content;
      draftBaseVersionRef.current = res.buffer.version;
      serverBufferRef.current = {
        id: res.buffer.id,
        content: res.buffer.content,
        version: res.buffer.version,
      };
      setConflicts([]);
      await loadSnapshot(true);
      notify(res.status === 'merged' ? 'Merged cleanly with concurrent edits' : `Saved v${res.buffer.version}`);
    } catch (err) {
      const payload = (err as { payload?: { conflicts?: CollabPatchConflict[]; reason?: string; buffer?: CollabBuffer } })
        .payload;
      if (payload?.conflicts && payload.conflicts.length > 0) {
        setConflicts(payload.conflicts);
        setError(payload.reason ?? 'Concurrent edit conflict detected. Review hunks below before retrying.');
      } else {
        setError(err instanceof Error ? err.message : 'Failed to sync patch');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUndoRedo = async (mode: 'undo' | 'redo') => {
    if (!roomId || !activeBuffer) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetchJson<{ status: string; buffer: CollabBuffer }>(
        `/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(activeBuffer.id)}/${mode}`,
        {
          method: 'POST',
          body: JSON.stringify({ clientId: clientIdRef.current }),
        },
      );
      await loadSnapshot(true);
      notify(res.status === 'noop' ? `Nothing to ${mode}` : `${mode === 'undo' ? 'Undid' : 'Redid'} change`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${mode}`);
    } finally {
      setBusy(false);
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
      notify(next ? `Granted shareConsent for ${buf.filePath}` : `Revoked shareConsent for ${buf.filePath}`);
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

  const handleDeleteBuffer = async (buf: CollabBuffer) => {
    if (!roomId) return;
    setBusy(true);
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/buffers/${encodeURIComponent(buf.id)}`, {
        method: 'DELETE',
      });
      await loadSnapshot(true);
      notify(`Deleted buffer ${buf.filePath}`);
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
      setInviteLabel('');
      await loadSnapshot(true);
      notify('Created expiring invite token (stored as SHA-256 hash)');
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
    if (!roomId || !activeBuffer) return;
    try {
      await fetchJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/presence`, {
        method: 'POST',
        body: JSON.stringify({
          clientId: clientIdRef.current,
          activeFilePath: activeBuffer.filePath,
          status: isDirty ? 'editing' : 'active',
        }),
      });
      await loadSnapshot(true);
    } catch {
      // Non-fatal presence heartbeat
    }
  };

  useEffect(() => {
    if (!roomId || !activeBuffer) return;
    const heartbeat = window.setInterval(() => {
      void handleHeartbeatPresence();
    }, 20_000);
    void handleHeartbeatPresence();
    return () => window.clearInterval(heartbeat);
  }, [roomId, activeBuffer?.id, activeBuffer?.filePath, isDirty, fetchJson]);

  const handleCopyToken = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedToken(true);
      window.setTimeout(() => setCopiedToken(false), 1800);
    } catch {
      notify('Copy failed — select and copy token manually');
    }
  };

  // ---- Render states ----
  if (loading) {
    return (
      <Panel title="Collaborative IDE & Team Management" className="min-h-[360px]">
        <div className="flex h-64 items-center justify-center gap-2 text-fg-subtle">
          <Spinner />
          <span>Connecting to local-first collaboration room…</span>
        </div>
      </Panel>
    );
  }

  if (disconnected || (!snapshot && error)) {
    return (
      <Panel title="Collaborative IDE & Team Management">
        <div className="p-6">
          <EmptyState
            icon={<WifiOff className="h-8 w-8 text-bad" />}
            title={disconnected ? 'Collaboration host disconnected' : 'Unable to load collaboration room'}
            body={error ?? 'Check your host connection or session token and retry.'}
            action={
              <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void loadSnapshot(false)}>
                Retry connection
              </Button>
            }
          />
        </div>
      </Panel>
    );
  }

  if (!snapshot) return null;

  const activePresence = snapshot.presence.filter((presence) =>
    presence.status !== 'offline' && presence.expiresAt > Date.now()
  );
  const lineCount = Math.max(1, draftContent.split('\n').length);

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {/* Header & Local-First Posture Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-ok" />
            <span className="text-[13px] font-semibold text-fg">{snapshot.room.name}</span>
          </div>
          <Badge tone="neutral" className="mono">
            {snapshot.room.code}
          </Badge>
          <RoleBadge role={effectiveRole} />
          <Badge
            tone={liveStatus === 'connected' ? 'ok' : liveStatus === 'reconnecting' ? 'warn' : 'neutral'}
            title={liveStatus === 'connected' ? 'Live transport connected' : `Live transport ${liveStatus}`}
          >
            <Dot tone={liveStatus === 'connected' ? 'ok' : liveStatus === 'reconnecting' ? 'warn' : 'neutral'} />
            {liveStatus === 'connected' ? 'Live' : liveStatus === 'reconnecting' ? 'Reconnecting' : liveStatus}
          </Badge>
          <Badge tone="ok" title={snapshot.posture.summary}>
            <Dot tone="ok" />
            Local-first · Host never exposed
          </Badge>
          {activePresence.length > 0 && (
            <div className="flex items-center gap-1 pl-1">
              {activePresence.slice(0, 5).map((p) => (
                <ParticipantAvatar
                  key={`${p.memberId}-${p.clientId}`}
                  name={p.displayName}
                  kind="human"
                  color={p.color}
                  status={p.status === 'editing' ? 'working' : p.status === 'active' ? 'active' : 'idle'}
                  size="sm"
                  title={`${p.displayName}${p.activeFilePath ? ` · ${p.activeFilePath}` : ''}${p.cursor ? `:${p.cursor.line}` : ''}`}
                />
              ))}
              <span className="pl-1 text-[11px] text-fg-faint">{activePresence.length} live</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {toast && (
            <span className="rounded border border-ok/30 bg-ok/10 px-2 py-0.5 text-[11.5px] text-ok">{toast}</span>
          )}
          <IconButton label="Refresh room snapshot" onClick={() => void loadSnapshot(true)}>
            <RefreshCw className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-bad/35 bg-bad/10 px-3 py-2 text-[12px] text-bad"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {error}
          </span>
          <button type="button" className="text-[11px] underline hover:opacity-80" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div
        role="tablist"
        aria-label="Collaborative IDE sections"
        onKeyDown={onRovingKeyDown}
        className="flex flex-wrap items-center gap-1 rounded-lg border border-line bg-canvas p-1"
      >
        {(
          [
            { key: 'editor', label: 'Shared Editor', icon: FileCode2, count: snapshot.buffers.length },
            { key: 'context', label: 'Project Context', icon: Pin, count: snapshot.pinnedFiles.length + snapshot.notes.length },
            { key: 'team', label: 'Team & Access', icon: Users, count: snapshot.members.filter((m) => !m.revokedAt).length },
            { key: 'audit', label: 'Audit & Replay', icon: History, count: snapshot.audit.length },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setTab(item.key)}
              className={cx(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition-colors',
                active ? 'bg-raised text-fg border border-line-strong' : 'border border-transparent text-fg-subtle hover:bg-hover hover:text-fg-muted',
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
              <span className="mono text-[10px] text-fg-faint">{item.count}</span>
            </button>
          );
        })}
      </div>

      {/* ---- TAB 1: SHARED EDITOR ---- */}
      {tab === 'editor' && (
        <div className="grid min-h-[420px] grid-cols-1 gap-3 lg:grid-cols-12">
          {/* Buffer sidebar */}
          <Panel
            title="Buffers"
            className="lg:col-span-3"
            actions={
              canEdit && (
                <IconButton label="New buffer" onClick={() => setShowNewBuffer((v) => !v)}>
                  <Plus className="h-3.5 w-3.5" />
                </IconButton>
              )
            }
          >
            <div className="space-y-2 p-2.5">
              {showNewBuffer && (
                <form onSubmit={handleCreateBuffer} className="space-y-2 rounded-md border border-line-strong bg-canvas p-2">
                  <input
                    className="field mono text-[11.5px]"
                    placeholder="src/example.ts"
                    value={newBufferPath}
                    onChange={(e) => setNewBufferPath(e.target.value)}
                    aria-label="New buffer file path"
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setShowNewBuffer(false)}>
                      Cancel
                    </Button>
                    <Button size="sm" variant="primary" type="submit" busy={busy}>
                      Create
                    </Button>
                  </div>
                </form>
              )}

              {snapshot.buffers.length === 0 ? (
                <EmptyState
                  className="py-8"
                  icon={<FileCode2 className="h-6 w-6" />}
                  title="No shared buffers"
                  body="Create a buffer to edit together with conflict-safe versioning."
                  action={
                    canEdit ? (
                      <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setShowNewBuffer(true)}>
                        New buffer
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <ul className="space-y-1">
                  {snapshot.buffers.map((b) => {
                    const selected = b.id === activeBuffer?.id;
                    return (
                      <li key={b.id}>
                        <button
                          type="button"
                          onClick={() => setSelectedBufferId(b.id)}
                          className={cx(
                            'flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left transition-colors',
                            selected ? 'border-brand/50 bg-brand/12 text-fg' : 'border-transparent text-fg-muted hover:bg-hover',
                          )}
                        >
                          <span className="min-w-0 truncate mono text-[11.5px]">{b.filePath}</span>
                          <span className="flex shrink-0 items-center gap-1">
                            {!b.shareConsent && (
                              <span title="Local-only (consent required)">
                                <Lock className="h-3 w-3 text-warn" />
                              </span>
                            )}
                            {b.lockedByMemberId && (
                              <span title="File locked">
                                <Lock className="h-3 w-3 text-needs" />
                              </span>
                            )}
                            <span className="mono text-[10px] text-fg-faint">v{b.version}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </Panel>

          {/* Main editor + conflicts */}
          <Panel
            className="lg:col-span-6"
            title={
              activeBuffer ? (
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate mono text-[12px] text-fg">{activeBuffer.filePath}</span>
                  <Badge tone="neutral" className="mono">
                    v{activeBuffer.version}
                  </Badge>
                  <Badge tone="faint" className="mono" title={activeBuffer.contentDigest}>
                    {shortDigest(activeBuffer.contentDigest)}
                  </Badge>
                </div>
              ) : (
                'Editor'
              )
            }
            actions={
              activeBuffer && (
                <div className="flex items-center gap-1.5">
                  {onOpenFile && (
                    <Button size="sm" variant="ghost" onClick={() => onOpenFile(activeBuffer.filePath, commentLine)}>
                      Open
                    </Button>
                  )}
                  <IconButton
                    label="Undo your last edit"
                    disabled={!canEdit || busy}
                    onClick={() => void handleUndoRedo('undo')}
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </IconButton>
                  <IconButton
                    label="Redo edit"
                    disabled={!canEdit || busy}
                    onClick={() => void handleUndoRedo('redo')}
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                  </IconButton>
                  {isHost && (
                    <>
                      <IconButton
                        label={activeBuffer.lockedByMemberId ? 'Unlock file' : 'Lock file'}
                        onClick={() => void handleToggleLock(activeBuffer)}
                      >
                        {activeBuffer.lockedByMemberId ? (
                          <Unlock className="h-3.5 w-3.5 text-needs" />
                        ) : (
                          <Lock className="h-3.5 w-3.5" />
                        )}
                      </IconButton>
                      <IconButton
                        label="Delete buffer"
                        className="hover:text-bad"
                        onClick={() => void handleDeleteBuffer(activeBuffer)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </IconButton>
                    </>
                  )}
                  <Button
                    size="sm"
                    variant={isDirty ? 'primary' : 'secondary'}
                    disabled={!canEdit || !isDirty || Boolean(activeBuffer.consentRequired)}
                    busy={busy}
                    onClick={() => void handleSavePatch()}
                  >
                    Sync patch
                  </Button>
                </div>
              )
            }
          >
            {!activeBuffer ? (
              <div className="p-6">
                <EmptyState
                  icon={<FileCode2 className="h-7 w-7" />}
                  title="Select or create a buffer"
                  body="Buffers keep source local until the host explicitly enables shareConsent."
                />
              </div>
            ) : (
              <div className="flex h-full flex-col gap-2 p-3">
                {/* Share consent bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-1.5 text-[11.5px]">
                  <div className="flex items-center gap-2 text-fg-muted">
                    {activeBuffer.shareConsent ? (
                      <>
                        <Dot tone="ok" />
                        <span>Shared with authorized room members (explicit host consent active)</span>
                      </>
                    ) : (
                      <>
                        <Dot tone="warn" />
                        <span>Local-only: explicit host shareConsent required before remote editors can read or patch</span>
                      </>
                    )}
                  </div>
                  {isHost && (
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-fg-faint">shareConsent</span>
                      <Switch
                        checked={activeBuffer.shareConsent}
                        onChange={(next) => void handleToggleConsent(activeBuffer, next)}
                        label="Toggle shareConsent"
                      />
                    </div>
                  )}
                </div>

                {activeBuffer.consentRequired ? (
                  <EmptyState
                    className="py-12"
                    icon={<Lock className="h-7 w-7 text-warn" />}
                    title="Consent required to view local source"
                    body="Source files remain local by default. Ask the room host to grant shareConsent for this buffer."
                  />
                ) : (
                  <div className="flex min-h-[260px] flex-1 overflow-hidden rounded-md border border-line-strong bg-canvas">
                    <div
                      aria-hidden="true"
                      className="select-none border-r border-line bg-surface/60 px-2.5 py-2 text-right mono text-[12px] leading-[1.55] text-fg-faint"
                    >
                      {Array.from({ length: lineCount }, (_, idx) => (
                        <div key={idx}>{idx + 1}</div>
                      ))}
                    </div>
                    <textarea
                      aria-label={`Code editor for ${activeBuffer.filePath}`}
                      value={draftContent}
                      readOnly={!canEdit}
                      onChange={(e) => {
                        setDraftContent(e.target.value);
                        draftContentRef.current = e.target.value;
                        const cursorPos = e.target.selectionStart ?? 0;
                        const ln = e.target.value.slice(0, cursorPos).split('\n').length;
                        setCommentLine(ln);
                      }}
                      onBlur={() => void handleHeartbeatPresence()}
                      spellCheck={false}
                      className="min-h-[260px] flex-1 resize-y bg-transparent px-3 py-2 mono text-[12px] leading-[1.55] text-fg focus:outline-none"
                    />
                  </div>
                )}

                {conflicts.length > 0 && (
                  <div className="space-y-2 rounded-md border border-bad/40 bg-bad/10 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-[12px] font-medium text-bad">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        {conflicts.length} conflicting hunk(s) detected
                      </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        if (!activeBuffer) return;
                        setDraftContent(activeBuffer.content);
                        setDraftBaseVersion(activeBuffer.version);
                        draftContentRef.current = activeBuffer.content;
                        draftBaseVersionRef.current = activeBuffer.version;
                        serverBufferRef.current = {
                          id: activeBuffer.id,
                          content: activeBuffer.content,
                          version: activeBuffer.version,
                        };
                        setConflicts([]);
                        setError(null);
                        notify('Discarded the local draft; server version restored');
                      }}
                    >
                      Discard local draft
                      </Button>
                    </div>
                    {conflicts.map((c, idx) => (
                      <div key={idx} className="grid grid-cols-1 gap-2 rounded border border-line bg-canvas p-2 text-[11px] mono sm:grid-cols-2">
                        <div>
                          <div className="mb-1 text-fg-faint">Current server (L{c.startLine}-{c.endLine})</div>
                          <pre className="overflow-x-auto text-ok">{c.oursLines.join('\n') || '(empty)'}</pre>
                        </div>
                        <div>
                          <div className="mb-1 text-fg-faint">Your patch</div>
                          <pre className="overflow-x-auto text-warn">{c.theirsLines.join('\n') || '(empty)'}</pre>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Panel>

          {/* Revision-aware comments */}
          <Panel
            title={
              <span className="flex items-center gap-1.5">
                <MessageSquare className="h-3.5 w-3.5" />
                Review Comments
              </span>
            }
            className="lg:col-span-3"
          >
            <div className="flex h-full flex-col gap-3 p-2.5">
              {activeBuffer && canEdit && (
                <form onSubmit={handleAddComment} className="space-y-2 rounded-md border border-line bg-canvas p-2">
                  <div className="flex items-center gap-2">
                    <label className="text-[11px] text-fg-faint" htmlFor="collab-comment-line">
                      Line
                    </label>
                    <input
                      id="collab-comment-line"
                      type="number"
                      min={1}
                      value={commentLine}
                      onChange={(e) => setCommentLine(Math.max(1, Number(e.target.value) || 1))}
                      className="field w-20 py-1 mono text-[11px]"
                    />
                    <span className="mono text-[10px] text-fg-faint">@{shortDigest(activeBuffer.contentDigest)}</span>
                  </div>
                  <textarea
                    rows={2}
                    placeholder="Comment bound to current digest…"
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    className="field resize-none text-[12px]"
                  />
                  <div className="flex justify-end">
                    <Button size="sm" variant="primary" type="submit" busy={busy} disabled={!commentBody.trim()}>
                      Post comment
                    </Button>
                  </div>
                </form>
              )}

              {activeComments.length === 0 ? (
                <p className="py-6 text-center text-[12px] text-fg-faint">No comments on this file yet.</p>
              ) : (
                <ul className="space-y-2 overflow-y-auto">
                  {activeComments.map((c) => (
                    <li
                      key={c.id}
                      className={cx(
                        'space-y-1.5 rounded-md border p-2.5 text-[12px]',
                        c.stale ? 'border-needs/40 bg-needs/8' : 'border-line bg-canvas',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-fg">{c.authorName}</span>
                        <div className="flex items-center gap-1">
                          <Badge tone="neutral" className="mono">
                            L{c.startLine}
                          </Badge>
                          {c.stale && <Badge tone="needs">Stale</Badge>}
                          {c.approvedDigest && <Badge tone="ok">Approved</Badge>}
                        </div>
                      </div>
                      <p className="text-fg-muted">{c.body}</p>
                      <div className="flex items-center justify-between gap-2 pt-1 text-[10.5px] text-fg-faint">
                        <span className="mono">{shortDigest(c.contentDigest)}</span>
                        <div className="flex items-center gap-1">
                          {canEdit && !c.approvedDigest && (
                            <Button
                              size="sm"
                              variant={c.stale ? 'ghost' : 'success'}
                              className="h-6 px-2 text-[11px]"
                              title={c.stale ? 'Stale revision — host will reject approval' : 'Approve at this digest'}
                              onClick={() => void handleApproveComment(c.id, activeBuffer?.contentDigest ?? c.contentDigest)}
                            >
                              Approve
                            </Button>
                          )}
                          {(isHost || c.authorId === snapshot.currentMember?.id) && (
                            <IconButton label="Delete comment" className="h-6 w-6 hover:text-bad" onClick={() => void handleDeleteComment(c.id)}>
                              <Trash2 className="h-3 w-3" />
                            </IconButton>
                          )}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Panel>
        </div>
      )}

      {/* ---- TAB 2: PROJECT CONTEXT ---- */}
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
                    <ParticipantAvatar name={m.displayName} kind="human" color={m.color} size="sm" />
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

                {createdInvite && (
                  <div className="space-y-1.5 rounded-md border border-ok/35 bg-ok/10 p-2.5 text-[11.5px]">
                    <div className="flex items-center justify-between text-ok">
                      <span className="font-medium">One-time raw token (stored as SHA-256 hash)</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-ok"
                        icon={copiedToken ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        onClick={() => void handleCopyToken(createdInvite.token)}
                      >
                        {copiedToken ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                    <div className="truncate rounded bg-canvas px-2 py-1 mono text-[11px] text-fg">
                      {createdInvite.token}
                    </div>
                  </div>
                )}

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
  );
};
