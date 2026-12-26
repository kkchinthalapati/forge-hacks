import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AppendPreviewLogRequest,
  CreateBrowserTabRequest,
  CreateDesignFeedbackRequest,
  DesignFeedbackAnnotation,
  PreviewActionRequest,
  PreviewActionResponse,
  ReadinessProbeRequest,
  StartupRecoveryStatus,
  TriggerRepairRequest,
  TriggerRepairResponse,
  UpdateBrowserTabRequest,
  UpdateDesignFeedbackRequest,
} from '../../../../packages/protocol/src/previewDesign.ts';
import {
  DesignFeedbackService,
  PreviewDesignError,
  runDesktopDiagnostics,
} from './designFeedbackStore.ts';

export interface PreviewStateSnapshot {
  previewDigest?: string | null;
  currentDigest?: string | null;
  branchName?: string | null;
  commitHash?: string | null;
  url?: string | null;
  status?: string | null;
}

export interface TriggerRepairCallbackResult {
  verificationInvalidated?: boolean;
  repairTriggered?: boolean;
  summary?: string;
}

export interface PreviewActionCallbackResult {
  status?: string;
  message?: string;
}

export interface PreviewDesignRouteDeps {
  service: DesignFeedbackService;
  requireRead?: (req: FastifyRequest, reply: FastifyReply) => Promise<void> | void;
  requireEditor?: (req: FastifyRequest, reply: FastifyReply) => Promise<void> | void;
  getAuthor?: (req: FastifyRequest) => { id?: string | null; name?: string | null } | undefined;
  dataDir?: string | null;
  getStartupRecovery?: () => Partial<StartupRecoveryStatus> | undefined;
  getPreviewState?: (taskId: string) => Promise<PreviewStateSnapshot | null> | PreviewStateSnapshot | null;
  onTriggerRepair?: (
    feedback: DesignFeedbackAnnotation,
    opts: { requestedBy?: string; note?: string },
  ) => Promise<TriggerRepairCallbackResult | void> | TriggerRepairCallbackResult | void;
  onRestartPreview?: (
    taskId: string,
    body: PreviewActionRequest,
  ) => Promise<PreviewActionCallbackResult | void> | PreviewActionCallbackResult | void;
  onStopPreview?: (
    taskId: string,
    body: PreviewActionRequest,
  ) => Promise<PreviewActionCallbackResult | void> | PreviewActionCallbackResult | void;
}

async function handleDesignError(reply: FastifyReply, fn: () => Promise<unknown> | unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PreviewDesignError) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    throw err;
  }
}

export function registerPreviewDesignRoutes(
  app: FastifyInstance,
  deps: PreviewDesignRouteDeps,
): void {
  const { service } = deps;
  const readHooks = deps.requireRead ? [deps.requireRead] : [];
  const editorHooks = deps.requireEditor ? [deps.requireEditor] : [];

  // ---- Persisted browser tabs per worktree ----

  app.get('/api/preview-design/tabs', { preHandler: readHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const q = (req.query ?? {}) as { worktreePath?: string };
      const tabs = service.listTabs(q.worktreePath ?? '');
      return { tabs };
    });
  });

  app.post('/api/preview-design/tabs', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const body = (req.body ?? {}) as CreateBrowserTabRequest;
      const tab = service.createTab(body);
      return reply.code(201).send(tab);
    });
  });

  app.patch('/api/preview-design/tabs/:id', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as UpdateBrowserTabRequest;
      return service.updateTab(id, body);
    });
  });

  app.delete('/api/preview-design/tabs/:id', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { id } = req.params as { id: string };
      const result = service.deleteTab(id);
      if (!result.deleted) {
        return reply.code(404).send({ error: `Browser tab not found: ${id}` });
      }
      return result;
    });
  });

  // ---- Live bounded redacted logs with seq cursor polling ----

  app.get('/api/preview-design/logs/:taskId', { preHandler: readHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { taskId } = req.params as { taskId: string };
      const q = (req.query ?? {}) as { sinceSeq?: string; limit?: string };
      const sinceSeq = q.sinceSeq !== undefined ? Number(q.sinceSeq) : 0;
      const limit = q.limit !== undefined ? Number(q.limit) : 200;
      return service.pollLogs(taskId, sinceSeq, limit);
    });
  });

  app.post('/api/preview-design/logs/:taskId', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { taskId } = req.params as { taskId: string };
      const body = (req.body ?? {}) as AppendPreviewLogRequest;
      const stream = body.stream === 'stderr' || body.stream === 'system' ? body.stream : 'stdout';
      const entries = service.appendLog(taskId, stream, String(body.chunk ?? ''));
      return { appended: entries.length, entries };
    });
  });

  // ---- Real HTTP readiness probe (localhost only) ----

  app.post('/api/preview-design/probe', { preHandler: readHooks }, async (req, reply) => {
    return handleDesignError(reply, async () => {
      const body = (req.body ?? {}) as ReadinessProbeRequest;
      return service.probeReadiness(body.url, body.timeoutMs);
    });
  });

  // ---- Preview staleness status ----

  app.get('/api/preview-design/staleness/:taskId', { preHandler: readHooks }, async (req, reply) => {
    return handleDesignError(reply, async () => {
      const { taskId } = req.params as { taskId: string };
      const q = (req.query ?? {}) as {
        previewDigest?: string;
        currentDigest?: string;
        branchName?: string;
        commitHash?: string;
      };
      const live = deps.getPreviewState ? await deps.getPreviewState(taskId) : null;
      return service.computeStaleness({
        previewDigest: q.previewDigest ?? live?.previewDigest ?? null,
        currentDigest: q.currentDigest ?? live?.currentDigest ?? null,
        branchName: q.branchName ?? live?.branchName ?? null,
        commitHash: q.commitHash ?? live?.commitHash ?? null,
      });
    });
  });

  // ---- Preview manager stop / restart hooks ----

  app.post('/api/preview-design/preview/stop', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, async () => {
      const body = (req.body ?? {}) as PreviewActionRequest;
      if (!body.taskId?.trim()) {
        throw new PreviewDesignError(400, 'taskId is required.');
      }
      if (!deps.onStopPreview) {
        const res: PreviewActionResponse = {
          ok: false,
          action: 'stop',
          taskId: body.taskId.trim(),
          callbackInvoked: false,
          previewStatus: 'unwired',
          message: 'No preview manager stop hook is wired on this host instance.',
        };
        return reply.code(501).send(res);
      }
      const outcome = await deps.onStopPreview(body.taskId.trim(), body);
      const res: PreviewActionResponse = {
        ok: true,
        action: 'stop',
        taskId: body.taskId.trim(),
        callbackInvoked: true,
        previewStatus: outcome?.status ?? 'stopped',
        message: outcome?.message ?? 'Preview stop hook completed.',
      };
      return res;
    });
  });

  app.post('/api/preview-design/preview/restart', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, async () => {
      const body = (req.body ?? {}) as PreviewActionRequest;
      if (!body.taskId?.trim()) {
        throw new PreviewDesignError(400, 'taskId is required.');
      }
      if (!deps.onRestartPreview) {
        const res: PreviewActionResponse = {
          ok: false,
          action: 'restart',
          taskId: body.taskId.trim(),
          callbackInvoked: false,
          previewStatus: 'unwired',
          message: 'No preview manager restart hook is wired on this host instance.',
        };
        return reply.code(501).send(res);
      }
      const outcome = await deps.onRestartPreview(body.taskId.trim(), body);
      const res: PreviewActionResponse = {
        ok: true,
        action: 'restart',
        taskId: body.taskId.trim(),
        callbackInvoked: true,
        previewStatus: outcome?.status ?? 'running',
        message: outcome?.message ?? 'Preview restart hook completed.',
      };
      return res;
    });
  });

  // ---- Design feedback annotations ----

  app.get('/api/preview-design/feedback', { preHandler: readHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const q = (req.query ?? {}) as {
        taskId?: string;
        missionId?: string;
        projectId?: string;
        worktreePath?: string;
        currentDigest?: string;
      };
      const items = service.listFeedback({
        taskId: q.taskId,
        missionId: q.missionId,
        projectId: q.projectId,
        worktreePath: q.worktreePath,
        currentDigest: q.currentDigest !== undefined ? q.currentDigest : undefined,
      });
      return { annotations: items };
    });
  });

  app.post('/api/preview-design/feedback', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const body = (req.body ?? {}) as CreateDesignFeedbackRequest;
      const author = deps.getAuthor ? deps.getAuthor(req) : undefined;
      const annotation = service.createFeedback(body, author);
      return reply.code(201).send(annotation);
    });
  });

  app.patch('/api/preview-design/feedback/:id', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as UpdateDesignFeedbackRequest;
      return service.updateFeedbackStatus(id, body.status);
    });
  });

  app.delete('/api/preview-design/feedback/:id', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, () => {
      const { id } = req.params as { id: string };
      const result = service.deleteFeedback(id);
      if (!result.deleted) {
        return reply.code(404).send({ error: `Design feedback annotation not found: ${id}` });
      }
      return result;
    });
  });

  app.post('/api/preview-design/feedback/:id/repair', { preHandler: editorHooks }, async (req, reply) => {
    return handleDesignError(reply, async () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as TriggerRepairRequest;
      const existing = service.getFeedback(id);
      if (!existing) {
        throw new PreviewDesignError(404, `Design feedback annotation not found: ${id}`);
      }
      const author = deps.getAuthor ? deps.getAuthor(req) : undefined;
      const requestedBy = body.requestedBy?.trim() || author?.name || undefined;

      let callbackInvoked = false;
      let verificationInvalidated = true;
      let repairTriggered = false;
      let summary = 'No repair callback wired; feedback queued and marked for verification invalidation.';

      if (deps.onTriggerRepair) {
        callbackInvoked = true;
        const result = await deps.onTriggerRepair(existing, {
          requestedBy,
          note: body.note,
        });
        verificationInvalidated = result?.verificationInvalidated !== false;
        repairTriggered = result?.repairTriggered !== false;
        summary =
          result?.summary ??
          (repairTriggered
            ? 'Repair attempt triggered and verification invalidated.'
            : 'Repair callback completed; verification invalidated.');
      }

      const updated = service.markRepairTriggered(id, {
        verificationInvalidated,
        repairTriggered,
        summary,
      });

      const response: TriggerRepairResponse = {
        feedback: updated,
        verificationInvalidated: updated.verificationInvalidated,
        repairTriggered: updated.repairTriggered,
        callbackInvoked,
        message: summary,
      };
      return response;
    });
  });

  // ---- Desktop diagnostics ----

  app.get('/api/preview-design/diagnostics', { preHandler: readHooks }, async () => {
    return runDesktopDiagnostics({
      dataDir: deps.dataDir ?? null,
      startupRecovery: deps.getStartupRecovery?.(),
    });
  });
}
