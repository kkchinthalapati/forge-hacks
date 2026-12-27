// Shared wire types and DTOs for FORGE Workstream 1: Collaborative IDE & Team Management.
// Shared DTOs and the durable event vocabulary used by the live parser.

export type CollabRole = 'host' | 'editor' | 'viewer';

export type CollabPresenceStatus = 'active' | 'editing' | 'idle' | 'offline';

export type CollabContextNoteKind = 'decision' | 'handoff' | 'note';

export type CollabCommentStatus = 'open' | 'resolved';

export const COLLAB_EVENT_TYPES = [
  'room.created',
  'member.joined',
  'member.updated',
  'member.removed',
  'invite.created',
  'invite.revoked',
  'session.created',
  'session.revoked',
  'buffer.created',
  'buffer.patched',
  'buffer.merged',
  'buffer.undone',
  'buffer.redone',
  'buffer.consent_updated',
  'buffer.permissions_updated',
  'buffer.deleted',
  'presence.updated',
  'comment.created',
  'comment.updated',
  'comment.approved',
  'comment.stale',
  'comment.deleted',
  'context.pinned',
  'context.pin_consent_updated',
  'context.pin_stale',
  'context.pin_deleted',
  'context.note_created',
  'context.note_consent_updated',
  'context.note_deleted',
] as const;

export type CollabEventType = typeof COLLAB_EVENT_TYPES[number];

export interface CollabPosture {
  localFirst: true;
  exposeLocalHostToInternet: false;
  sourceKeptLocalByDefault: true;
  shareConsentRequired: true;
  transport: 'local-only' | 'encrypted-relay-required';
  relayConfigured: boolean;
  summary: string;
}

export interface CollabRoom {
  id: string;
  tenantId: string;
  projectId: string | null;
  name: string;
  code: string;
  localFirst: true;
  shareConsentRequired: true;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface CollabMember {
  id: string;
  roomId: string;
  tenantId: string;
  userId: string;
  displayName: string;
  email: string | null;
  role: CollabRole;
  color: string;
  ownedPaths: string[];
  shareConsent: boolean;
  joinedAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface CollabInvite {
  id: string;
  roomId: string;
  tenantId: string;
  role: Exclude<CollabRole, 'host'>;
  label: string | null;
  createdBy: string;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
  revokedAt: number | null;
  createdAt: number;
}

export interface CollabInviteCreated {
  invite: CollabInvite;
  token: string;
  joinUrlHint: string;
}

export interface CollabSession {
  id: string;
  roomId: string;
  tenantId: string;
  memberId: string;
  userId: string;
  displayName: string;
  role: CollabRole;
  clientId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface CollabAuthContext {
  sessionId: string;
  memberId: string;
  userId: string;
  displayName: string;
  roomId: string;
  tenantId: string;
  role: CollabRole;
  clientId: string;
}

export interface CollabEvent {
  seq: number;
  id: string;
  roomId: string;
  tenantId: string;
  type: CollabEventType;
  actorId: string;
  actorName: string;
  actorRole: CollabRole;
  clientEventId: string | null;
  targetId: string | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface CollabEventReplayResponse {
  events: CollabEvent[];
  nextSeq: number;
  latestSeq: number;
  hasMore: boolean;
}

export interface CollabBuffer {
  id: string;
  roomId: string;
  tenantId: string;
  projectId: string | null;
  taskId: string | null;
  filePath: string;
  content: string;
  contentDigest: string;
  version: number;
  shareConsent: boolean;
  consentRequired?: boolean;
  consentGrantedBy: string | null;
  consentGrantedAt: number | null;
  lockedByMemberId: string | null;
  permittedMemberIds: string[];
  updatedBy: string;
  updatedByName: string;
  createdAt: number;
  updatedAt: number;
}

export type CollabPatchOperation =
  | {
      kind: 'replace-lines';
      /** 1-indexed inclusive start line. */
      startLine: number;
      /** 1-indexed inclusive end line; use startLine - 1 for pure insert. */
      endLine: number;
      lines: string[];
    }
  | {
      kind: 'replace-range';
      start: number;
      end: number;
      text: string;
    }
  | {
      kind: 'set-content';
      content: string;
    };

export interface CollabPatchConflict {
  startLine: number;
  endLine: number;
  baseLines: string[];
  oursLines: string[];
  theirsLines: string[];
  reason: string;
}

export interface CollabPatchResult {
  status: 'applied' | 'merged' | 'conflict' | 'duplicate';
  buffer: CollabBuffer;
  seq: number;
  event: CollabEvent | null;
  undoRevisionId: string | null;
  conflicts: CollabPatchConflict[];
  reason?: string;
}

export interface CollabUndoRedoResult {
  status: 'undone' | 'redone' | 'noop' | 'conflict';
  buffer: CollabBuffer;
  revisionId: string | null;
  seq: number | null;
  conflicts?: CollabPatchConflict[];
  reason?: string;
}

export interface CollabCursor {
  line: number;
  column: number;
  selectionEndLine?: number | null;
  selectionEndColumn?: number | null;
}

export interface CollabPresence {
  roomId: string;
  tenantId: string;
  memberId: string;
  userId: string;
  displayName: string;
  role: CollabRole;
  color: string;
  clientId: string;
  activeFilePath: string | null;
  cursor: CollabCursor | null;
  status: CollabPresenceStatus;
  updatedAt: number;
  expiresAt: number;
}

export interface CollabComment {
  id: string;
  roomId: string;
  tenantId: string;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  filePath: string;
  contentDigest: string;
  currentDigest: string | null;
  startLine: number;
  endLine: number;
  authorId: string;
  authorName: string;
  authorRole: CollabRole;
  body: string;
  status: CollabCommentStatus;
  stale: boolean;
  approvedDigest: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CollabPinnedFile {
  id: string;
  roomId: string;
  tenantId: string;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  filePath: string;
  pinnedDigest: string;
  currentDigest: string;
  stale: boolean;
  note: string | null;
  shareConsent: boolean;
  pinnedBy: string;
  pinnedByName: string;
  createdAt: number;
  updatedAt: number;
}

export interface CollabContextNote {
  id: string;
  roomId: string;
  tenantId: string;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  kind: CollabContextNoteKind;
  title: string;
  body: string;
  tags: string[];
  scopePaths: string[];
  fromName: string | null;
  toName: string | null;
  branchName: string | null;
  authorId: string;
  authorName: string;
  shareConsent: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CollabSearchResult {
  kind: 'pinned-file' | 'decision' | 'handoff' | 'note' | 'comment';
  id: string;
  title: string;
  snippet: string;
  filePath: string | null;
  taskId: string | null;
  missionId: string | null;
  stale: boolean;
  score: number;
  createdAt: number;
}

export interface CollabAuditEntry {
  seq: number;
  id: string;
  roomId: string;
  tenantId: string;
  actorId: string;
  actorName: string;
  actorRole: CollabRole;
  action: string;
  targetType: string;
  targetId: string | null;
  detail: string;
  prevHash: string;
  entryHash: string;
  createdAt: number;
}

export interface CollabAuditVerifyResult {
  valid: boolean;
  total: number;
  headHash: string;
  brokenAtSeq: number | null;
}

export interface CollabRoomSnapshot {
  posture: CollabPosture;
  room: CollabRoom;
  currentMember: CollabMember | null;
  members: CollabMember[];
  invites: CollabInvite[];
  sessions: CollabSession[];
  buffers: CollabBuffer[];
  presence: CollabPresence[];
  comments: CollabComment[];
  pinnedFiles: CollabPinnedFile[];
  notes: CollabContextNote[];
  audit: CollabAuditEntry[];
  latestSeq: number;
}

// ---- Request DTOs ----

export interface CreateCollabRoomRequest {
  name: string;
  tenantId?: string;
  projectId?: string | null;
}

export interface CreateCollabInviteRequest {
  role?: Exclude<CollabRole, 'host'>;
  ttlMinutes?: number;
  maxUses?: number;
  label?: string | null;
}

export interface AcceptCollabInviteRequest {
  token: string;
  displayName: string;
  email?: string | null;
  clientId?: string;
  roomId?: string;
  ttlMinutes?: number;
}

export interface AcceptCollabInviteResponse {
  sessionToken: string;
  session: CollabSession;
  member: CollabMember;
  room: CollabRoom;
  posture: CollabPosture;
}

export interface UpdateCollabMemberRequest {
  role?: CollabRole;
  ownedPaths?: string[];
  shareConsent?: boolean;
  displayName?: string;
}

export interface CreateCollabBufferRequest {
  projectId?: string | null;
  taskId?: string | null;
  filePath: string;
  content?: string;
  shareConsent?: boolean;
  lockedByMemberId?: string | null;
  permittedMemberIds?: string[];
  clientEventId?: string | null;
}

export interface PatchCollabBufferRequest {
  baseVersion: number;
  operations: CollabPatchOperation[];
  clientId?: string;
  clientEventId?: string | null;
  summary?: string | null;
  taskId?: string | null;
}

export interface UpdateCollabBufferConsentRequest {
  shareConsent: boolean;
}

export interface UpdateCollabBufferPermissionsRequest {
  lockedByMemberId?: string | null;
  permittedMemberIds?: string[];
  taskId?: string | null;
}

export interface UpdateCollabPresenceRequest {
  clientId?: string;
  activeFilePath?: string | null;
  cursor?: CollabCursor | null;
  status?: CollabPresenceStatus;
  ttlMs?: number;
}

export interface CreateCollabCommentRequest {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  filePath: string;
  contentDigest?: string;
  startLine: number;
  endLine?: number;
  body: string;
  clientEventId?: string | null;
}

export interface UpdateCollabCommentRequest {
  body?: string;
  status?: CollabCommentStatus;
}

export interface ApproveCollabCommentRequest {
  expectedDigest: string;
  note?: string | null;
}

export interface CreateCollabPinnedFileRequest {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  filePath: string;
  pinnedDigest?: string;
  note?: string | null;
  shareConsent?: boolean;
  clientEventId?: string | null;
}

export interface CreateCollabContextNoteRequest {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  kind: CollabContextNoteKind;
  title: string;
  body: string;
  tags?: string[];
  scopePaths?: string[];
  fromName?: string | null;
  toName?: string | null;
  branchName?: string | null;
  shareConsent?: boolean;
  clientEventId?: string | null;
}
