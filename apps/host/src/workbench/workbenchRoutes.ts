import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  CreateTerminalRequest,
  GitAbortMergeRequest,
  GitBaseRefRequest,
  GitCommitRequest,
  GitCreatePrRequest,
  GitFetchRequest,
  GitPushRequest,
  GitStageRequest,
  GitWorktreeCleanupRequest,
  GitWorktreeCreateRequest,
  TerminalInputRequest,
  TerminalResizeRequest,
  UpdateWorkbenchLayoutRequest,
  WorkbenchFileWriteRequest,
  WorkbenchLayoutConfig,
  WorkbenchPaneId,
  WorkbenchRole,
} from '../../../../packages/protocol/src/workbench.ts';
import { isInside, isInternalSegment, PathError } from '../fs/pathGuard.ts';
import { safeBranchName, WORKTREE_DIR } from '../git/gitService.ts';
import { GitError } from '../git/run.ts';
import {
  WorkbenchConflictError,
  WorkbenchEditorService,
  WorkbenchReadOnlyError,
} from './editorService.ts';
import { GitWorkflowService } from './gitWorkflowService.ts';
import { TerminalError, TerminalManager } from './terminalManager.ts';

export interface WorkbenchProjectRef {
  id: string;
  rootPath: string;
  defaultBranch?: string;
}

export interface WorkbenchIdentity {
  role: WorkbenchRole | 'owner' | 'member';
  displayName?: string;
  participantId?: string;
}

export interface WorkbenchRouteDeps {
  db: DatabaseSync;
  resolveProject: (projectId: string) => WorkbenchProjectRef | null | Promise<WorkbenchProjectRef | null>;
  authenticate: (req: FastifyRequest, reply: FastifyReply) => WorkbenchIdentity | null | Promise<WorkbenchIdentity | null>;
  editor?: WorkbenchEditorService;
  terminals?: TerminalManager;
  gitWorkflow?: GitWorkflowService;
  onFileSaved?: (info: { projectId: string; path: string; digest: string; worktreePath: string | null; rootPath?: string }) => void | Promise<void>;
}

export interface WorkbenchRouteHandle {
  editor: WorkbenchEditorService;
  terminals: TerminalManager;
  gitWorkflow: GitWorkflowService;
  dispose: () => Promise<void>;
}

const VALID_PANES = new Set<WorkbenchPaneId>(['editor', 'terminal', 'preview', 'review', 'agent']);

function normalizeRole(role: WorkbenchIdentity['role']): WorkbenchRole {
  if (role === 'host' || role === 'owner') return 'host';
  if (role === 'viewer') return 'viewer';
  return 'editor';
}

export function initWorkbenchTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_layouts (
      project_id TEXT PRIMARY KEY,
      split_ratio REAL NOT NULL DEFAULT 0.62,
      bottom_ratio REAL NOT NULL DEFAULT 0.30,
      sidebar_width REAL NOT NULL DEFAULT 240,
      active_pane TEXT NOT NULL DEFAULT 'editor',
      panes_json TEXT NOT NULL DEFAULT '{"editor":true,"terminal":true,"preview":false,"review":false,"agent":false}',
      open_tabs_json TEXT NOT NULL DEFAULT '[]',
      active_tab TEXT,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );

    CREATE TABLE IF NOT EXISTS workbench_project_prefs (
      project_id TEXT PRIMARY KEY,
      base_ref TEXT,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );
  `);
}

function defaultLayout(projectId: string): WorkbenchLayoutConfig {
  return {
    projectId,
    splitRatio: 0.62,
    bottomRatio: 0.3,
    sidebarWidth: 240,
    activePane: 'editor',
    panes: {
      editor: true,
      terminal: true,
      preview: false,
      review: false,
      agent: false,
    },
    openTabs: [],
    activeTab: null,
    updatedAt: 0,
    updatedBy: null,
  };
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function parseOwnedPaths(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
      } catch {
        // Fall through to comma-separated parsing
      }
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function readLayout(db: DatabaseSync, projectId: string): WorkbenchLayoutConfig {
  const row = db
    .prepare(
      `SELECT project_id, split_ratio, bottom_ratio, sidebar_width, active_pane,
              panes_json, open_tabs_json, active_tab, updated_at, updated_by
       FROM workbench_layouts WHERE project_id = ?`,
    )
    .get(projectId) as Record<string, unknown> | undefined;

  if (!row) return defaultLayout(projectId);

  const fallback = defaultLayout(projectId);
  let panes = { ...fallback.panes };
  try {
    const parsed = JSON.parse(String(row.panes_json ?? '{}')) as Partial<Record<WorkbenchPaneId, boolean>>;
    for (const key of VALID_PANES) {
      if (typeof parsed[key] === 'boolean') panes[key] = parsed[key]!;
    }
  } catch {
    panes = { ...fallback.panes };
  }

  let openTabs: string[] = [];
  try {
    const parsed = JSON.parse(String(row.open_tabs_json ?? '[]'));
    if (Array.isArray(parsed)) openTabs = parsed.filter((t): t is string => typeof t === 'string').slice(0, 50);
  } catch {
    openTabs = [];
  }

  const activePaneRaw = String(row.active_pane ?? 'editor') as WorkbenchPaneId;
  const activePane: WorkbenchPaneId = VALID_PANES.has(activePaneRaw) ? activePaneRaw : 'editor';

  return {
    projectId: String(row.project_id),
    splitRatio: clampNum(Number(row.split_ratio), 0.2, 0.85, fallback.splitRatio),
    bottomRatio: clampNum(Number(row.bottom_ratio), 0.15, 0.65, fallback.bottomRatio),
    sidebarWidth: clampNum(Number(row.sidebar_width), 160, 480, fallback.sidebarWidth),
    activePane,
    panes,
    openTabs,
    activeTab: typeof row.active_tab === 'string' && row.active_tab ? row.active_tab : null,
    updatedAt: Number(row.updated_at ?? 0),
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : null,
  };
}

function readBaseRef(db: DatabaseSync, projectId: string): string | null {
  const row = db
    .prepare('SELECT base_ref FROM workbench_project_prefs WHERE project_id = ?')
    .get(projectId) as { base_ref?: string | null } | undefined;
  return row?.base_ref ? String(row.base_ref) : null;
}

async function resolveScopedRoot(
  project: WorkbenchProjectRef,
  worktreePath?: string | null,
): Promise<{ rootPath: string; worktreePath: string | null }> {
  const realProjectRoot = await realpath(project.rootPath);
  if (!worktreePath || !worktreePath.trim()) {
    return { rootPath: realProjectRoot, worktreePath: null };
  }
  const realWorktree = await realpath(worktreePath.trim()).catch(() => {
    throw new PathError('Requested worktree path does not exist');
  });
  if (!isInside(realProjectRoot, realWorktree)) {
    throw new PathError('Worktree path escapes the project root');
  }
  // Otherwise `<project>/.git` could be named as the root and its files read as plain paths.
  const segments = path.relative(realProjectRoot, realWorktree).split(path.sep);
  const isTaskWorktree = segments.length > 2 && `${segments[0]}/${segments[1]}`.toLowerCase() === WORKTREE_DIR;
  if ((isTaskWorktree ? segments.slice(3) : segments).some(isInternalSegment)) {
    throw new PathError('Access to internal directory is not allowed');
  }
  return { rootPath: realWorktree, worktreePath: realWorktree };
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof WorkbenchConflictError) {
    return reply.code(err.statusCode).send(err.payload);
  }
  if (err instanceof WorkbenchReadOnlyError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  if (err instanceof PathError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  if (err instanceof TerminalError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  if (err instanceof GitError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
    return reply.code(404).send({ error: 'File not found' });
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  return reply.code(500).send({ error: message });
}

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  deps: WorkbenchRouteDeps,
): WorkbenchRouteHandle {
  initWorkbenchTables(deps.db);

  const editor = deps.editor ?? new WorkbenchEditorService();
  const terminals = deps.terminals ?? new TerminalManager();
  const gitWorkflow = deps.gitWorkflow ?? new GitWorkflowService();

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply): Promise<{ role: WorkbenchRole; name: string } | null> => {
    const id = await deps.authenticate(req, reply);
    if (!id) {
      if (!reply.sent) reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return {
      role: normalizeRole(id.role),
      name: id.displayName ?? id.participantId ?? id.role,
    };
  };

  const requireProject = async (projectId: unknown, reply: FastifyReply): Promise<WorkbenchProjectRef | null> => {
    if (typeof projectId !== 'string' || !projectId.trim()) {
      reply.code(400).send({ error: 'projectId is required' });
      return null;
    }
    const project = await deps.resolveProject(projectId.trim());
    if (!project) {
      reply.code(404).send({ error: `Project not found: ${projectId}` });
      return null;
    }
    return project;
  };

  const requireWritable = (role: WorkbenchRole, reply: FastifyReply, action: string): boolean => {
    if (role === 'viewer') {
      reply.code(403).send({ error: `Viewer role is not permitted to ${action}` });
      return false;
    }
    return true;
  };

  /* ---------- Editor & File Routes ---------- */

  app.get('/api/workbench/files/tree', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const maxEntries = q.maxEntries ? Math.max(10, Math.min(5000, Number(q.maxEntries) || 2000)) : undefined;
      const result = await editor.listTree(project.id, scoped.rootPath, scoped.worktreePath, {
        role: auth.role,
        ownedPaths: parseOwnedPaths(q.ownedPaths),
        maxEntries,
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/files/quick-open', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const query = typeof q.q === 'string' ? q.q : '';
      const limit = q.limit ? Number(q.limit) || 50 : 50;
      const result = await editor.quickOpen(scoped.rootPath, query, {
        role: auth.role,
        ownedPaths: parseOwnedPaths(q.ownedPaths),
        limit,
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/files/read', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    if (typeof q.path !== 'string' || !q.path.trim()) {
      return reply.code(400).send({ error: 'path is required' });
    }
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const result = await editor.readFile(scoped.rootPath, q.path, {
        role: auth.role,
        ownedPaths: parseOwnedPaths(q.ownedPaths),
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/workbench/files/write', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'save files')) return;
    const body = (req.body ?? {}) as Partial<WorkbenchFileWriteRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    if (typeof body.path !== 'string' || !body.path.trim() || typeof body.content !== 'string') {
      return reply.code(400).send({ error: 'path and content are required' });
    }
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      const result = await editor.writeFile(
        scoped.rootPath,
        {
          path: body.path,
          content: body.content,
          expectedDigest: body.expectedDigest ?? null,
          ownedPaths: parseOwnedPaths(body.ownedPaths),
          createDirs: Boolean(body.createDirs),
        },
        {
          role: auth.role,
          ownedPaths: parseOwnedPaths(body.ownedPaths),
        },
      );
      await deps.onFileSaved?.({
        projectId: project.id,
        path: result.path,
        digest: result.digest,
        worktreePath: scoped.worktreePath,
        rootPath: scoped.rootPath,
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/files/preview', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    if (typeof q.path !== 'string' || !q.path.trim()) {
      return reply.code(400).send({ error: 'path is required' });
    }
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const result = await editor.buildPreview(scoped.rootPath, q.path, {
        role: auth.role,
        ownedPaths: parseOwnedPaths(q.ownedPaths),
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /* ---------- Terminal Routes ---------- */

  app.get('/api/workbench/terminals', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const projectId = typeof q.projectId === 'string' && q.projectId.trim() ? q.projectId.trim() : undefined;
    return reply.send({ sessions: terminals.listSessions(projectId) });
  });

  app.post('/api/workbench/terminals', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'create terminal sessions')) return;
    const body = (req.body ?? {}) as Partial<CreateTerminalRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      const allowedRoots = scoped.worktreePath ? [scoped.worktreePath, project.rootPath] : [project.rootPath];
      const session = await terminals.createSession(
        {
          projectId: project.id,
          worktreePath: scoped.worktreePath,
          cwd: body.cwd ?? scoped.rootPath,
          title: body.title,
          origin: body.origin === 'agent' ? 'agent' : 'human',
          cols: body.cols,
          rows: body.rows,
          shellAccessConsent: body.shellAccessConsent === true,
          env: body.env,
        },
        allowedRoots,
        { createdBy: auth.name, allowShell: auth.role !== 'viewer' },
      );
      return reply.code(201).send(session);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/terminals/:id/output', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, unknown>;
    const sinceSeq = q.sinceSeq !== undefined ? Number(q.sinceSeq) || 0 : 0;
    try {
      return reply.send(terminals.readOutput(id, sinceSeq));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/terminals/:id/input', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'send terminal input')) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Partial<TerminalInputRequest>;
    try {
      terminals.writeInput(id, typeof body.data === 'string' ? body.data : '');
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/terminals/:id/resize', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'resize terminal')) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Partial<TerminalResizeRequest>;
    try {
      return reply.send(terminals.resize(id, Number(body.cols), Number(body.rows)));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/terminals/:id/interrupt', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'interrupt terminal')) return;
    const { id } = req.params as { id: string };
    try {
      return reply.send(await terminals.interrupt(id));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/terminals/:id/stop', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'stop terminal')) return;
    const { id } = req.params as { id: string };
    try {
      return reply.send(await terminals.stopSession(id));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete('/api/workbench/terminals/:id', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'remove terminal')) return;
    const { id } = req.params as { id: string };
    try {
      const removed = await terminals.removeSession(id);
      if (!removed) return reply.code(404).send({ error: `Terminal session not found: ${id}` });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /* ---------- Layout Persistence Routes ---------- */

  app.get('/api/workbench/layout', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    return reply.send(readLayout(deps.db, project.id));
  });

  app.put('/api/workbench/layout', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'save workspace layout')) return;
    const body = (req.body ?? {}) as Partial<UpdateWorkbenchLayoutRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;

    const current = readLayout(deps.db, project.id);
    const nextPanes = { ...current.panes };
    if (body.panes && typeof body.panes === 'object') {
      for (const key of VALID_PANES) {
        if (typeof body.panes[key] === 'boolean') nextPanes[key] = body.panes[key]!;
      }
    }
    const activePane: WorkbenchPaneId =
      body.activePane && VALID_PANES.has(body.activePane) ? body.activePane : current.activePane;
    const openTabs = Array.isArray(body.openTabs)
      ? body.openTabs.filter((t): t is string => typeof t === 'string' && t.length <= 512).slice(0, 50)
      : current.openTabs;
    const activeTab = body.activeTab === null ? null : typeof body.activeTab === 'string' ? body.activeTab : current.activeTab;
    const splitRatio = clampNum(body.splitRatio, 0.2, 0.85, current.splitRatio);
    const bottomRatio = clampNum(body.bottomRatio, 0.15, 0.65, current.bottomRatio);
    const sidebarWidth = clampNum(body.sidebarWidth, 160, 480, current.sidebarWidth);
    const now = Date.now();

    deps.db
      .prepare(
        `INSERT INTO workbench_layouts (
          project_id, split_ratio, bottom_ratio, sidebar_width, active_pane,
          panes_json, open_tabs_json, active_tab, updated_at, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          split_ratio = excluded.split_ratio,
          bottom_ratio = excluded.bottom_ratio,
          sidebar_width = excluded.sidebar_width,
          active_pane = excluded.active_pane,
          panes_json = excluded.panes_json,
          open_tabs_json = excluded.open_tabs_json,
          active_tab = excluded.active_tab,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`,
      )
      .run(
        project.id,
        splitRatio,
        bottomRatio,
        sidebarWidth,
        activePane,
        JSON.stringify(nextPanes),
        JSON.stringify(openTabs),
        activeTab,
        now,
        auth.name,
      );

    return reply.send(readLayout(deps.db, project.id));
  });

  /* ---------- Git Workflow Routes ---------- */

  app.get('/api/workbench/git/status', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const baseRef = readBaseRef(deps.db, project.id) ?? project.defaultBranch ?? null;
      return reply.send(await gitWorkflow.getStatus(scoped.rootPath, baseRef));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/git/branches', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const baseRef = readBaseRef(deps.db, project.id) ?? project.defaultBranch ?? null;
      return reply.send(await gitWorkflow.listBranches(scoped.rootPath, baseRef));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/workbench/git/base', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'change base branch ref')) return;
    const body = (req.body ?? {}) as Partial<GitBaseRefRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const safeRef = safeBranchName(String(body.baseRef ?? '').trim());
      deps.db
        .prepare(
          `INSERT INTO workbench_project_prefs (project_id, base_ref, updated_at, updated_by)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             base_ref = excluded.base_ref,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
        )
        .run(project.id, safeRef, Date.now(), auth.name);
      return reply.send({ projectId: project.id, baseRef: safeRef });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/git/worktrees', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      return reply.send({ worktrees: await gitWorkflow.listWorktrees(project.rootPath) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/worktrees', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'create worktrees')) return;
    const body = (req.body ?? {}) as Partial<GitWorktreeCreateRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const created = await gitWorkflow.createWorktree(project.rootPath, {
        name: String(body.name ?? ''),
        branch: String(body.branch ?? ''),
        baseRef: body.baseRef ?? (readBaseRef(deps.db, project.id) ?? undefined),
      });
      return reply.code(201).send(created);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/worktrees/cleanup', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'clean up worktrees')) return;
    const body = (req.body ?? {}) as Partial<GitWorktreeCleanupRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const result = await gitWorkflow.cleanupWorktree(project.rootPath, {
        name: String(body.name ?? ''),
        deleteBranch: Boolean(body.deleteBranch),
        confirmed: body.confirmed === true,
      });
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/fetch', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'fetch from remote')) return;
    const body = (req.body ?? {}) as Partial<GitFetchRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      return reply.send(await gitWorkflow.fetch(scoped.rootPath, { remote: body.remote, prune: body.prune }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/git/compare', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const baseRef =
        typeof q.base === 'string' && q.base.trim()
          ? q.base.trim()
          : (readBaseRef(deps.db, project.id) ?? project.defaultBranch ?? 'main');
      const targetRef = typeof q.target === 'string' && q.target.trim() ? q.target.trim() : 'HEAD';
      return reply.send(await gitWorkflow.compare(scoped.rootPath, baseRef, targetRef));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/stage', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'stage files')) return;
    const body = (req.body ?? {}) as Partial<GitStageRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      return reply.send(
        await gitWorkflow.stage(scoped.rootPath, {
          paths: Array.isArray(body.paths) ? body.paths : undefined,
          all: Boolean(body.all),
          unstage: Boolean(body.unstage),
        }),
      );
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/commit', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'commit changes')) return;
    const body = (req.body ?? {}) as Partial<GitCommitRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      return reply.send(
        await gitWorkflow.commit(scoped.rootPath, {
          message: String(body.message ?? ''),
          stageAll: Boolean(body.stageAll),
          confirmed: body.confirmed === true,
          authorName: body.authorName,
          authorEmail: body.authorEmail,
        }),
      );
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/push', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'push to remote')) return;
    const body = (req.body ?? {}) as Partial<GitPushRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      return reply.send(
        await gitWorkflow.push(scoped.rootPath, {
          remote: body.remote,
          branch: body.branch,
          setUpstream: Boolean(body.setUpstream),
          force: body.force === true,
          confirmed: body.confirmed === true,
        }),
      );
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/git/conflicts', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      return reply.send(await gitWorkflow.detectConflicts(scoped.rootPath));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/merge/abort', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'abort merge')) return;
    const body = (req.body ?? {}) as Partial<GitAbortMergeRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      return reply.send(await gitWorkflow.abortMerge(scoped.rootPath, { confirmed: body.confirmed === true }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/workbench/git/pr', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const q = req.query as Record<string, unknown>;
    const project = await requireProject(q.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, typeof q.worktreePath === 'string' ? q.worktreePath : null);
      const branch = typeof q.branch === 'string' && q.branch.trim() ? q.branch.trim() : null;
      return reply.send(await gitWorkflow.getPullRequestStatus(scoped.rootPath, branch));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/workbench/git/pr', async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!requireWritable(auth.role, reply, 'create pull requests')) return;
    const body = (req.body ?? {}) as Partial<GitCreatePrRequest>;
    const project = await requireProject(body.projectId, reply);
    if (!project) return;
    try {
      const scoped = await resolveScopedRoot(project, body.worktreePath ?? null);
      const created = await gitWorkflow.createPullRequest(scoped.rootPath, {
        title: String(body.title ?? ''),
        body: body.body,
        base: body.base,
        head: body.head,
        draft: Boolean(body.draft),
        confirmed: body.confirmed === true,
      });
      return reply.code(201).send(created);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return {
    editor,
    terminals,
    gitWorkflow,
    dispose: () => terminals.disposeAll(),
  };
}
