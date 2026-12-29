import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  Square,
  TerminalSquare,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  GitBranchesResponse,
  GitCompareResponse,
  GitConflictsResponse,
  GitPrResponse,
  GitWorkflowStatusResponse,
  GitWorktreeInfo,
  TerminalChunkDTO,
  TerminalOrigin,
  TerminalOutputResponse,
  TerminalSessionDTO,
  WorkbenchFileConflictPayload,
  WorkbenchFileEntry,
  WorkbenchFileReadResponse,
  WorkbenchFileTreeResponse,
  WorkbenchFileWriteResponse,
  WorkbenchLayoutConfig,
  WorkbenchPaneId,
  WorkbenchPreviewResponse,
  WorkbenchQuickOpenResponse,
} from '../../../../packages/protocol/src/workbench.ts';
import { Badge, Button, EmptyState, IconButton, Kbd, Modal, Spinner, cx } from './ui.tsx';

export interface WorkbenchPanelProps {
  projectId: string;
  worktreePath?: string | null;
  ownedPaths?: string[];
  apiFetch: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  role: 'host' | 'editor' | 'viewer' | 'owner' | 'member';
  initialFile?: string | null;
  initialLine?: number | null;
  renderReviewPane?: () => React.ReactNode;
  renderAgentPane?: () => React.ReactNode;
  renderPreviewPane?: (ctx: { path: string | null; digest: string | null; revision: string | null }) => React.ReactNode;
}

interface EditorTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  digest: string;
  revision: string | null;
  language: string;
  mimeType: string;
  binary: boolean;
  truncated: boolean;
  readonly: boolean;
  readOnlyReason: string | null;
  highlightLine: number | null;
  saving: boolean;
  saveError: string | null;
  conflict: WorkbenchFileConflictPayload | null;
}

interface TerminalTabState {
  session: TerminalSessionDTO;
  chunks: TerminalChunkDTO[];
  lastSeq: number;
  truncated: boolean;
  input: string;
}

interface Token {
  kind: 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'tag';
  text: string;
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from',
  'function', 'if', 'implements', 'import', 'in', 'interface', 'let', 'match', 'new', 'null',
  'of', 'package', 'private', 'protected', 'public', 'readonly', 'return', 'static', 'struct',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var',
  'void', 'while', 'with', 'yield',
]);

function tokenizeLine(line: string, language: string): Token[] {
  if (!line) return [{ kind: 'plain', text: '' }];
  if (language === 'text' || language === 'csv') {
    return [{ kind: 'plain', text: line }];
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    // Line comments
    if (
      (line[i] === '/' && line[i + 1] === '/') ||
      ((language === 'python' || language === 'bash' || language === 'yaml' || language === 'toml' || language === 'powershell' || language === 'ini') && line[i] === '#')
    ) {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }

    // Strings
    const ch = line[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: 'string', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/\d/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < line.length && /[0-9._a-fAxX]/.test(line[j]!)) j++;
      tokens.push({ kind: 'number', text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j++;
      const word = line.slice(i, j);
      tokens.push({ kind: KEYWORDS.has(word) ? 'keyword' : 'plain', text: word });
      i = j;
      continue;
    }

    // HTML/JSX tags
    if ((language === 'html' || language === 'xml' || language === 'tsx' || language === 'jsx') && ch === '<') {
      const m = /^<\/?[A-Za-z][A-Za-z0-9.-]*/.exec(line.slice(i));
      if (m) {
        tokens.push({ kind: 'tag', text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    tokens.push({ kind: 'plain', text: ch });
    i++;
  }

  return tokens;
}

const TOKEN_CLASS: Record<Token['kind'], string> = {
  plain: 'text-fg',
  keyword: 'text-run font-medium',
  string: 'text-ok',
  comment: 'text-fg-faint italic',
  number: 'text-warn',
  tag: 'text-bad',
};

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      parts.push(
        <code key={key++} className="rounded bg-raised px-1 py-0.5 mono text-[12px] text-brand-light">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      parts.push(
        <strong key={key++} className="font-semibold text-fg">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('*')) {
      parts.push(
        <em key={key++} className="italic text-fg-muted">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (match[2] && match[3]) {
      parts.push(
        <a
          key={key++}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-run underline decoration-run/40 hover:decoration-run"
        >
          {match[2]}
        </a>,
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

const SafeMarkdown: React.FC<{ content: string }> = ({ content }) => {
  const blocks = useMemo(() => {
    const lines = content.split(/\r?\n/);
    const out: React.ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i]!;
      if (line.startsWith('```')) {
        const lang = line.slice(3).trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i]!.startsWith('```')) {
          codeLines.push(lines[i]!);
          i++;
        }
        out.push(
          <pre
            key={key++}
            className="my-2 overflow-x-auto rounded-md border border-line bg-canvas p-3 mono text-[12px] leading-relaxed text-fg-muted"
            data-lang={lang || undefined}
          >
            <code>{codeLines.join('\n')}</code>
          </pre>,
        );
        i++;
        continue;
      }

      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        const level = heading[1]!.length;
        const cls =
          level === 1
            ? 'mt-3 mb-2 text-[17px] font-semibold text-fg border-b border-line pb-1'
            : level === 2
              ? 'mt-3 mb-1.5 text-[16px] font-semibold text-fg'
              : 'mt-2 mb-1 text-[14px] font-semibold text-fg-muted';
        out.push(
          <p key={key++} className={cls}>
            {renderInlineMarkdown(heading[2]!)}
          </p>,
        );
        i++;
        continue;
      }

      if (line.startsWith('> ')) {
        out.push(
          <blockquote key={key++} className="my-1.5 border-l-2 border-brand/60 pl-3 text-fg-subtle">
            {renderInlineMarkdown(line.slice(2))}
          </blockquote>,
        );
        i++;
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''));
          i++;
        }
        out.push(
          <ul key={key++} className="my-1.5 list-disc space-y-1 pl-5 text-fg-muted">
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineMarkdown(item)}</li>
            ))}
          </ul>,
        );
        continue;
      }

      if (line.trim() === '') {
        i++;
        continue;
      }

      out.push(
        <p key={key++} className="my-1 leading-relaxed text-fg-muted">
          {renderInlineMarkdown(line)}
        </p>,
      );
      i++;
    }
    return out;
  }, [content]);

  return <div className="space-y-1 text-[13.5px]">{blocks}</div>;
};

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return '—';
  return digest.slice(0, 10);
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

function isConflictError(err: unknown): err is { status?: number; payload?: WorkbenchFileConflictPayload } {
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  return e.status === 409 || (e.payload !== null && typeof e.payload === 'object' && (e.payload as Record<string, unknown>).code === 'FILE_CONFLICT');
}

const DEFAULT_PANES: Record<WorkbenchPaneId, boolean> = {
  editor: true,
  terminal: true,
  preview: false,
  review: false,
  agent: false,
};

export const WorkbenchPanel: React.FC<WorkbenchPanelProps> = ({
  projectId,
  worktreePath = null,
  ownedPaths = [],
  apiFetch,
  role,
  initialFile = null,
  initialLine = null,
  renderReviewPane,
  renderAgentPane,
  renderPreviewPane,
}) => {
  const isViewer = role === 'viewer';
  const ownedKey = ownedPaths.join(',');

  // Layout state
  const [splitRatio, setSplitRatio] = useState(0.62);
  const [bottomRatio, setBottomRatio] = useState(0.32);
  const [sidebarWidth, setSidebarWidth] = useState(248);
  const [panes, setPanes] = useState<Record<WorkbenchPaneId, boolean>>(DEFAULT_PANES);
  const [bottomTab, setBottomTab] = useState<'terminal' | 'review' | 'agent'>('terminal');
  const [sidebarTab, setSidebarTab] = useState<'files' | 'git'>('files');
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [layoutSavedAt, setLayoutSavedAt] = useState<number | null>(null);

  // File tree & quick open
  const [entries, setEntries] = useState<WorkbenchFileEntry[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickItems, setQuickItems] = useState<WorkbenchQuickOpenResponse['items']>([]);
  const [quickIndex, setQuickIndex] = useState(0);

  // Editor tabs
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [pendingClosePath, setPendingClosePath] = useState<string | null>(null);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Preview state
  const [preview, setPreview] = useState<WorkbenchPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Terminal state
  const [terminals, setTerminals] = useState<TerminalTabState[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [shellConsentModal, setShellConsentModal] = useState<TerminalOrigin | null>(null);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const terminalEndRef = useRef<HTMLDivElement>(null);

  // Git workflow state
  const [gitStatus, setGitStatus] = useState<GitWorkflowStatusResponse | null>(null);
  const [gitBranches, setGitBranches] = useState<GitBranchesResponse | null>(null);
  const [gitWorktrees, setGitWorktrees] = useState<GitWorktreeInfo[]>([]);
  const [gitCompare, setGitCompare] = useState<GitCompareResponse | null>(null);
  const [gitConflicts, setGitConflicts] = useState<GitConflictsResponse | null>(null);
  const [gitPr, setGitPr] = useState<GitPrResponse | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [gitMessage, setGitMessage] = useState<{ tone: 'ok' | 'bad' | 'warn'; text: string } | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [prModalOpen, setPrModalOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [newWtName, setNewWtName] = useState('');
  const [newWtBranch, setNewWtBranch] = useState('');
  const [cleanupTarget, setCleanupTarget] = useState<GitWorktreeInfo | null>(null);

  const activeTab = useMemo(() => tabs.find((t) => t.path === activeTabPath) ?? null, [tabs, activeTabPath]);
  const activeTerminal = useMemo(
    () => terminals.find((t) => t.session.id === activeTerminalId) ?? null,
    [terminals, activeTerminalId],
  );

  // Open file in editor tab
  const openFile = useCallback(
    async (filePath: string, line: number | null = null) => {
      const existing = tabs.find((t) => t.path === filePath);
      if (existing) {
        setActiveTabPath(filePath);
        if (line !== null) {
          setTabs((prev) => prev.map((t) => (t.path === filePath ? { ...t, highlightLine: line } : t)));
        }
        setPanes((prev) => ({ ...prev, editor: true }));
        return;
      }
      try {
        const res = await apiFetch<WorkbenchFileReadResponse>(
          `/api/workbench/files/read${buildQuery({
            projectId,
            worktreePath,
            path: filePath,
            ownedPaths: ownedKey || undefined,
          })}`,
        );
        const tab: EditorTab = {
          path: res.path,
          name: res.name,
          content: res.content,
          savedContent: res.content,
          digest: res.digest,
          revision: res.revision,
          language: res.language,
          mimeType: res.mimeType,
          binary: res.binary,
          truncated: res.truncated,
          readonly: res.readonly || isViewer,
          readOnlyReason: res.readOnlyReason ?? (isViewer ? 'Viewer role is read-only' : null),
          highlightLine: line,
          saving: false,
          saveError: null,
          conflict: null,
        };
        setTabs((prev) => (prev.some((t) => t.path === tab.path) ? prev : [...prev, tab]));
        setActiveTabPath(tab.path);
        setPanes((prev) => ({ ...prev, editor: true }));
      } catch (err) {
        setTreeError(err instanceof Error ? err.message : 'Failed to open file');
      }
    },
    [apiFetch, isViewer, ownedKey, projectId, tabs, worktreePath],
  );

  // Load persisted layout
  useEffect(() => {
    let cancelled = false;
    setLayoutLoaded(false);
    apiFetch<WorkbenchLayoutConfig>(`/api/workbench/layout${buildQuery({ projectId })}`)
      .then((layout) => {
        if (cancelled || !layout) return;
        setSplitRatio(layout.splitRatio);
        setBottomRatio(layout.bottomRatio);
        setSidebarWidth(layout.sidebarWidth);
        setPanes({ ...DEFAULT_PANES, ...layout.panes });
        if (layout.activePane === 'review' || layout.activePane === 'agent' || layout.activePane === 'terminal') {
          setBottomTab(layout.activePane);
        }
        setLayoutSavedAt(layout.updatedAt || null);
      })
      .catch(() => {
        // Use defaults if layout endpoint is unavailable
      })
      .finally(() => {
        if (!cancelled) setLayoutLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [apiFetch, projectId]);

  // Persist layout (debounced)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!layoutLoaded || isViewer) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      apiFetch<WorkbenchLayoutConfig>('/api/workbench/layout', {
        method: 'PUT',
        body: JSON.stringify({
          projectId,
          splitRatio,
          bottomRatio,
          sidebarWidth,
          activePane: bottomTab,
          panes,
          openTabs: tabs.map((t) => t.path),
          activeTab: activeTabPath,
        }),
      })
        .then((saved) => setLayoutSavedAt(saved.updatedAt))
        .catch(() => {
          // Non-fatal persistence failure
        });
    }, 450);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [activeTabPath, apiFetch, bottomRatio, bottomTab, isViewer, layoutLoaded, panes, projectId, sidebarWidth, splitRatio, tabs]);

  // Load file tree
  const refreshTree = useCallback(async () => {
    setTreeLoading(true);
    setTreeError(null);
    try {
      const res = await apiFetch<WorkbenchFileTreeResponse>(
        `/api/workbench/files/tree${buildQuery({
          projectId,
          worktreePath,
          ownedPaths: ownedKey || undefined,
        })}`,
      );
      setEntries(res.entries);
    } catch (err) {
      setTreeError(err instanceof Error ? err.message : 'Could not load file tree');
    } finally {
      setTreeLoading(false);
    }
  }, [apiFetch, ownedKey, projectId, worktreePath]);

  useEffect(() => {
    void refreshTree();
  }, [refreshTree]);

  // Navigate to initialFile/initialLine prop
  useEffect(() => {
    if (!initialFile) return;
    void openFile(initialFile, initialLine ?? null);
  }, [initialFile, initialLine]); // eslint-disable-line react-hooks/exhaustive-deps

  // Quick open search
  useEffect(() => {
    if (!quickOpenOpen) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch<WorkbenchQuickOpenResponse>(
        `/api/workbench/files/quick-open${buildQuery({
          projectId,
          worktreePath,
          q: quickQuery,
          ownedPaths: ownedKey || undefined,
          limit: 40,
        })}`,
      )
        .then((res) => {
          if (!cancelled) {
            setQuickItems(res.items);
            setQuickIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setQuickItems([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [apiFetch, ownedKey, projectId, quickOpenOpen, quickQuery, worktreePath]);

  // Keyboard shortcuts (Ctrl/Cmd+P quick open, Ctrl/Cmd+S save)
  const saveActiveTab = useCallback(async () => {
    const tab = tabs.find((t) => t.path === activeTabPath);
    if (!tab || tab.readonly || isViewer || tab.content === tab.savedContent) return;
    setTabs((prev) => prev.map((t) => (t.path === tab.path ? { ...t, saving: true, saveError: null, conflict: null } : t)));
    try {
      const res = await apiFetch<WorkbenchFileWriteResponse>('/api/workbench/files/write', {
        method: 'PUT',
        body: JSON.stringify({
          projectId,
          worktreePath,
          path: tab.path,
          content: tab.content,
          expectedDigest: tab.digest,
          ownedPaths,
        }),
      });
      setTabs((prev) =>
        prev.map((t) =>
          t.path === tab.path
            ? { ...t, saving: false, savedContent: t.content, digest: res.digest, saveError: null, conflict: null }
            : t,
        ),
      );
      void refreshTree();
    } catch (err) {
      if (isConflictError(err)) {
        const conflict = err.payload ?? null;
        setTabs((prev) =>
          prev.map((t) =>
            t.path === tab.path
              ? {
                  ...t,
                  saving: false,
                  conflict,
                  saveError: conflict?.error ?? 'File modified externally (409 conflict). Reload to resolve.',
                }
              : t,
          ),
        );
      } else {
        setTabs((prev) =>
          prev.map((t) =>
            t.path === tab.path
              ? { ...t, saving: false, saveError: err instanceof Error ? err.message : 'Save failed' }
              : t,
          ),
        );
      }
    }
  }, [activeTabPath, apiFetch, isViewer, ownedPaths, projectId, refreshTree, tabs, worktreePath]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setQuickOpenOpen(true);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (activeTabPath) {
          e.preventDefault();
          void saveActiveTab();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeTabPath, saveActiveTab]);

  // Reload active tab from disk
  const reloadTab = useCallback(
    async (filePath: string) => {
      try {
        const res = await apiFetch<WorkbenchFileReadResponse>(
          `/api/workbench/files/read${buildQuery({
            projectId,
            worktreePath,
            path: filePath,
            ownedPaths: ownedKey || undefined,
          })}`,
        );
        setTabs((prev) =>
          prev.map((t) =>
            t.path === filePath
              ? {
                  ...t,
                  content: res.content,
                  savedContent: res.content,
                  digest: res.digest,
                  revision: res.revision,
                  conflict: null,
                  saveError: null,
                }
              : t,
          ),
        );
      } catch (err) {
        setTreeError(err instanceof Error ? err.message : 'Failed to reload file');
      }
    },
    [apiFetch, ownedKey, projectId, worktreePath],
  );

  // Load preview for active tab when Preview pane is visible
  useEffect(() => {
    if (!panes.preview || !activeTabPath || renderPreviewPane) return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    apiFetch<WorkbenchPreviewResponse>(
      `/api/workbench/files/preview${buildQuery({
        projectId,
        worktreePath,
        path: activeTabPath,
        ownedPaths: ownedKey || undefined,
      })}`,
    )
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(err instanceof Error ? err.message : 'Preview unavailable');
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTabPath, apiFetch, ownedKey, panes.preview, projectId, renderPreviewPane, worktreePath]);

  // Scroll highlighted line into view
  useEffect(() => {
    if (!activeTab?.highlightLine || !editorScrollRef.current) return;
    const rowHeight = 20;
    editorScrollRef.current.scrollTop = Math.max(0, (activeTab.highlightLine - 4) * rowHeight);
  }, [activeTab?.path, activeTab?.highlightLine]);

  // Load existing terminal sessions
  useEffect(() => {
    let cancelled = false;
    apiFetch<{ sessions: TerminalSessionDTO[] }>(`/api/workbench/terminals${buildQuery({ projectId })}`)
      .then((res) => {
        if (cancelled) return;
        setTerminals(
          res.sessions.map((session) => ({
            session,
            chunks: [],
            lastSeq: 0,
            truncated: false,
            input: '',
          })),
        );
        if (res.sessions.length > 0 && !activeTerminalId) {
          setActiveTerminalId(res.sessions[0]!.id);
        }
      })
      .catch(() => {
        // ignore on initial load
      });
    return () => {
      cancelled = true;
    };
  }, [apiFetch, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll active terminal output
  useEffect(() => {
    if (!panes.terminal || !activeTerminalId) return;
    const current = terminals.find((t) => t.session.id === activeTerminalId);
    if (!current) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const out = await apiFetch<TerminalOutputResponse>(
          `/api/workbench/terminals/${encodeURIComponent(activeTerminalId)}/output${buildQuery({
            sinceSeq: current.lastSeq,
          })}`,
        );
        if (cancelled) return;
        if (out.chunks.length > 0 || out.status !== current.session.status) {
          setTerminals((prev) =>
            prev.map((t) =>
              t.session.id === activeTerminalId
                ? {
                    ...t,
                    session: {
                      ...t.session,
                      status: out.status,
                      exitCode: out.exitCode,
                      signal: out.signal,
                      lastSeq: out.lastSeq,
                    },
                    chunks: [...t.chunks, ...out.chunks].slice(-800),
                    lastSeq: out.lastSeq,
                    truncated: t.truncated || out.truncated,
                  }
                : t,
            ),
          );
          terminalEndRef.current?.scrollIntoView({ block: 'end' });
        }
      } catch {
        // ignore transient polling errors
      }
    };

    const timer = setInterval(() => {
      void poll();
    }, 650);
    void poll();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeTerminalId, apiFetch, panes.terminal, terminals]);

  const spawnTerminal = useCallback(
    async (origin: TerminalOrigin) => {
      setShellConsentModal(null);
      setTerminalError(null);
      try {
        const session = await apiFetch<TerminalSessionDTO>('/api/workbench/terminals', {
          method: 'POST',
          body: JSON.stringify({
            projectId,
            worktreePath,
            origin,
            shellAccessConsent: true,
          }),
        });
        setTerminals((prev) => [...prev, { session, chunks: [], lastSeq: 0, truncated: false, input: '' }]);
        setActiveTerminalId(session.id);
        setPanes((prev) => ({ ...prev, terminal: true }));
        setBottomTab('terminal');
      } catch (err) {
        setTerminalError(err instanceof Error ? err.message : 'Failed to start terminal');
      }
    },
    [apiFetch, projectId, worktreePath],
  );

  const sendTerminalInput = useCallback(async () => {
    if (!activeTerminal) return;
    const cmd = activeTerminal.input;
    try {
      await apiFetch(`/api/workbench/terminals/${encodeURIComponent(activeTerminal.session.id)}/input`, {
        method: 'POST',
        body: JSON.stringify({ data: `${cmd}\n` }),
      });
      setTerminals((prev) => prev.map((t) => (t.session.id === activeTerminal.session.id ? { ...t, input: '' } : t)));
    } catch (err) {
      setTerminalError(err instanceof Error ? err.message : 'Failed to send input');
    }
  }, [activeTerminal, apiFetch]);

  const interruptTerminal = useCallback(
    async (id: string) => {
      try {
        await apiFetch(`/api/workbench/terminals/${encodeURIComponent(id)}/interrupt`, { method: 'POST' });
      } catch (err) {
        setTerminalError(err instanceof Error ? err.message : 'Interrupt failed');
      }
    },
    [apiFetch],
  );

  const stopAndRemoveTerminal = useCallback(
    async (id: string) => {
      try {
        await apiFetch(`/api/workbench/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' });
        setTerminals((prev) => {
          const next = prev.filter((t) => t.session.id !== id);
          if (activeTerminalId === id) setActiveTerminalId(next[0]?.session.id ?? null);
          return next;
        });
      } catch (err) {
        setTerminalError(err instanceof Error ? err.message : 'Failed to close terminal');
      }
    },
    [activeTerminalId, apiFetch],
  );

  // Load Git workflows
  const refreshGit = useCallback(async () => {
    try {
      const qs = buildQuery({ projectId, worktreePath });
      const [status, branches, wtRes, conflicts, pr] = await Promise.all([
        apiFetch<GitWorkflowStatusResponse>(`/api/workbench/git/status${qs}`),
        apiFetch<GitBranchesResponse>(`/api/workbench/git/branches${qs}`),
        apiFetch<{ worktrees: GitWorktreeInfo[] }>(`/api/workbench/git/worktrees${buildQuery({ projectId })}`),
        apiFetch<GitConflictsResponse>(`/api/workbench/git/conflicts${qs}`),
        apiFetch<GitPrResponse>(`/api/workbench/git/pr${qs}`).catch(() => null),
      ]);
      setGitStatus(status);
      setGitBranches(branches);
      setGitWorktrees(wtRes.worktrees);
      setGitConflicts(conflicts);
      setGitPr(pr);
      if (branches.baseRef) {
        const cmp = await apiFetch<GitCompareResponse>(
          `/api/workbench/git/compare${buildQuery({ projectId, worktreePath, base: branches.baseRef })}`,
        ).catch(() => null);
        setGitCompare(cmp);
      }
    } catch (err) {
      setGitMessage({ tone: 'bad', text: err instanceof Error ? err.message : 'Failed to load Git status' });
    }
  }, [apiFetch, projectId, worktreePath]);

  useEffect(() => {
    if (sidebarTab === 'git' || panes.review) {
      void refreshGit();
    }
  }, [panes.review, refreshGit, sidebarTab]);

  const runGitAction = useCallback(
    async (fn: () => Promise<void>, successText?: string) => {
      setGitBusy(true);
      setGitMessage(null);
      try {
        await fn();
        if (successText) setGitMessage({ tone: 'ok', text: successText });
        await refreshGit();
      } catch (err) {
        setGitMessage({ tone: 'bad', text: err instanceof Error ? err.message : 'Git action failed' });
      } finally {
        setGitBusy(false);
      }
    },
    [refreshGit],
  );

  // Drag splitters
  const startVerticalSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const startX = e.clientX;
    const startRatio = splitRatio;
    const width = containerRef.current?.getBoundingClientRect().width ?? 900;
    const mainWidth = Math.max(300, width - sidebarWidth);
    const move = (ev: PointerEvent) => {
      const next = Math.max(0.25, Math.min(0.82, startRatio + (ev.clientX - startX) / mainWidth));
      setSplitRatio(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startBottomSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const startY = e.clientY;
    const startRatio = bottomRatio;
    const height = containerRef.current?.getBoundingClientRect().height ?? 600;
    const move = (ev: PointerEvent) => {
      const next = Math.max(0.16, Math.min(0.62, startRatio - (ev.clientY - startY) / height));
      setBottomRatio(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const togglePane = (id: WorkbenchPaneId) => {
    setPanes((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      if ((id === 'terminal' || id === 'review' || id === 'agent') && next[id]) {
        setBottomTab(id);
      }
      return next;
    });
  };

  const closeTab = (filePath: string) => {
    const tab = tabs.find((t) => t.path === filePath);
    if (tab && tab.content !== tab.savedContent) {
      setPendingClosePath(filePath);
      return;
    }
    setTabs((prev) => {
      const next = prev.filter((t) => t.path !== filePath);
      if (activeTabPath === filePath) setActiveTabPath(next[next.length - 1]?.path ?? null);
      return next;
    });
  };

  const forceCloseTab = (filePath: string) => {
    setPendingClosePath(null);
    setTabs((prev) => {
      const next = prev.filter((t) => t.path !== filePath);
      if (activeTabPath === filePath) setActiveTabPath(next[next.length - 1]?.path ?? null);
      return next;
    });
  };

  const visibleEntries = useMemo(() => {
    return entries.filter((entry) => {
      const parts = entry.path.split('/');
      if (parts.length <= 1) return true;
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        if (!expandedDirs.has(parent)) return false;
      }
      return true;
    });
  }, [entries, expandedDirs]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const showBottomDock = panes.terminal || panes.review || panes.agent;
  const activeLines = useMemo(() => (activeTab ? activeTab.content.split(/\r?\n/) : []), [activeTab]);

  return (
    <div ref={containerRef} className="flex h-full min-h-[520px] flex-col overflow-hidden rounded-lg border border-line bg-canvas text-fg">
      {/* Top Workbench Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge className="max-sm:hidden" tone={worktreePath ? 'run' : 'neutral'} title={worktreePath ?? 'Project root'}>
            <FolderGit2 className="h-3 w-3" />
            {worktreePath ? worktreePath.split(/[\\/]/).pop() : 'workspace'}
          </Badge>
          {gitStatus?.branch && (
            <Badge tone="neutral">
              <GitBranch className="h-3 w-3" />
              {gitStatus.branch}
            </Badge>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={<Search className="h-3.5 w-3.5" />}
            onClick={() => setQuickOpenOpen(true)}
            title="Quick Open (Ctrl/Cmd+P)"
          >
            Quick Open
            <span className="hidden sm:inline">
              <Kbd>Ctrl+P</Kbd>
            </span>
          </Button>
          {isViewer && (
            <Badge tone="warn">
              <Lock className="h-3 w-3" />
              Read-only
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1">
          {(['editor', 'preview', 'terminal', 'review', 'agent'] as WorkbenchPaneId[]).map((id) => {
            const label = id[0]!.toUpperCase() + id.slice(1);
            const Icon =
              id === 'editor'
                ? FileCode2
                : id === 'preview'
                  ? Eye
                  : id === 'terminal'
                    ? TerminalSquare
                    : id === 'review'
                      ? GitPullRequest
                      : Bot;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={panes[id]}
                onClick={() => togglePane(id)}
                className={cx(
                  'inline-flex h-7 items-center gap-1 rounded border px-2 text-[12px] transition-colors',
                  panes[id]
                    ? 'border-line-strong bg-raised text-fg'
                    : 'border-transparent text-fg-subtle hover:bg-hover hover:text-fg-muted',
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            );
          })}
          {layoutSavedAt ? (
            <span className="ml-1 hidden text-[11px] text-fg-faint lg:inline" title={`Layout saved at ${new Date(layoutSavedAt).toLocaleTimeString()}`}>
              saved
            </span>
          ) : null}
        </div>
      </div>

      {/* Main Horizontal Area: Sidebar + Editor/Preview */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Sidebar: Files & Git */}
        <aside
          className="flex max-h-[38%] w-full shrink-0 flex-col border-b border-line bg-surface md:max-h-none md:w-[var(--sidebar-w)] md:border-b-0 md:border-r"
          style={{ '--sidebar-w': `${sidebarWidth}px` } as React.CSSProperties}
        >
          <div className="flex h-8 shrink-0 items-center justify-between border-b border-line px-1.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setSidebarTab('files')}
                className={cx(
                  'rounded px-2 py-0.5 text-[12px] font-medium',
                  sidebarTab === 'files' ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
                )}
              >
                Files
              </button>
              <button
                type="button"
                onClick={() => setSidebarTab('git')}
                className={cx(
                  'inline-flex items-center gap-1 rounded px-2 py-0.5 text-[12px] font-medium',
                  sidebarTab === 'git' ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
                )}
              >
                Git
                {gitConflicts && gitConflicts.files.length > 0 && (
                  <span className="rounded bg-bad/20 px-1 text-[11px] text-bad">{gitConflicts.files.length}</span>
                )}
              </button>
            </div>
            <IconButton
              label={sidebarTab === 'files' ? 'Refresh files' : 'Refresh git'}
              onClick={() => void (sidebarTab === 'files' ? refreshTree() : refreshGit())}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </IconButton>
          </div>

          {sidebarTab === 'files' ? (
            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              {treeLoading && entries.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-fg-faint">
                  <Spinner />
                </div>
              ) : treeError ? (
                <p className="p-3 text-[13px] text-bad">{treeError}</p>
              ) : visibleEntries.length === 0 ? (
                <p className="p-3 text-[13px] text-fg-faint">No files found.</p>
              ) : (
                visibleEntries.map((entry) => {
                  const depth = entry.path.split('/').length - 1;
                  const isOpen = expandedDirs.has(entry.path);
                  const isActive = activeTabPath === entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => (entry.kind === 'dir' ? toggleDir(entry.path) : void openFile(entry.path))}
                      className={cx(
                        'flex w-full items-center gap-1.5 px-2 py-1 text-left text-[13px] transition-colors',
                        isActive ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-hover/60',
                      )}
                      style={{ paddingLeft: `${8 + depth * 12}px` }}
                      title={entry.path}
                    >
                      {entry.kind === 'dir' ? (
                        <>
                          {isOpen ? <ChevronDown className="h-3 w-3 shrink-0 text-fg-faint" /> : <ChevronRight className="h-3 w-3 shrink-0 text-fg-faint" />}
                          <Folder className="h-3.5 w-3.5 shrink-0 text-run/80" />
                        </>
                      ) : (
                        <>
                          <span className="w-3 shrink-0" />
                          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-subtle" />
                        </>
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {entry.modified && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" title="Modified" />}
                      {entry.readonly && <Lock className="h-3 w-3 shrink-0 text-fg-faint" />}
                    </button>
                  );
                })
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5 text-[12px]">
              {gitMessage && (
                <div
                  className={cx(
                    'rounded border px-2 py-1.5',
                    gitMessage.tone === 'ok'
                      ? 'border-ok/30 bg-ok/10 text-ok'
                      : gitMessage.tone === 'warn'
                        ? 'border-warn/30 bg-warn/10 text-warn'
                        : 'border-bad/30 bg-bad/10 text-bad',
                  )}
                >
                  {gitMessage.text}
                </div>
              )}

              {/* Base ref selector */}
              {gitBranches && (
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-fg-faint">
                    Base ref
                  </label>
                  <select
                    disabled={isViewer || gitBusy}
                    value={gitBranches.baseRef ?? ''}
                    onChange={(e) =>
                      void runGitAction(async () => {
                        await apiFetch('/api/workbench/git/base', {
                          method: 'PUT',
                          body: JSON.stringify({ projectId, baseRef: e.target.value }),
                        });
                      }, `Base ref set to ${e.target.value}`)
                    }
                    className="field py-1 text-[12px]"
                  >
                    {gitBranches.branches
                      .filter((b) => !b.isRemote || gitBranches.remotes.length > 0)
                      .map((b) => (
                        <option key={b.name} value={b.shortName}>
                          {b.shortName}
                        </option>
                      ))}
                  </select>
                  {gitCompare && (
                    <div className="flex items-center justify-between text-[12px] text-fg-subtle">
                      <span>
                        +{gitCompare.ahead} / -{gitCompare.behind} vs {gitCompare.baseRef}
                      </span>
                      <button
                        type="button"
                        disabled={isViewer || gitBusy || !gitCompare.hasRemote}
                        onClick={() =>
                          void runGitAction(async () => {
                            await apiFetch('/api/workbench/git/fetch', {
                              method: 'POST',
                              body: JSON.stringify({ projectId, worktreePath }),
                            });
                          }, 'Fetched remote')
                        }
                        className="text-run hover:underline disabled:opacity-40"
                      >
                        Fetch
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Conflicts */}
              {gitConflicts && (gitConflicts.merging || gitConflicts.rebasing || gitConflicts.files.length > 0) && (
                <div className="space-y-1.5 rounded border border-bad/40 bg-bad/10 p-2">
                  <div className="flex items-center gap-1.5 font-medium text-bad">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    {gitConflicts.files.length} conflict{gitConflicts.files.length === 1 ? '' : 's'}
                  </div>
                  {gitConflicts.files.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => void openFile(f.path)}
                      className="block w-full truncate text-left mono text-[12px] text-fg hover:underline"
                    >
                      {f.path} ({f.markersCount} markers)
                    </button>
                  ))}
                  {!isViewer && (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={gitBusy}
                      onClick={() =>
                        void runGitAction(async () => {
                          await apiFetch('/api/workbench/git/merge/abort', {
                            method: 'POST',
                            body: JSON.stringify({ projectId, worktreePath, confirmed: true }),
                          });
                        }, 'Aborted merge/rebase')
                      }
                    >
                      Abort {gitConflicts.rebasing ? 'rebase' : 'merge'}
                    </Button>
                  )}
                </div>
              )}

              {/* Status & stage */}
              {gitStatus && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium text-fg-faint">Changes</span>
                    {!isViewer && (
                      <button
                        type="button"
                        disabled={gitBusy || gitStatus.clean}
                        onClick={() =>
                          void runGitAction(async () => {
                            await apiFetch('/api/workbench/git/stage', {
                              method: 'POST',
                              body: JSON.stringify({ projectId, worktreePath, all: true }),
                            });
                          }, 'Staged all changes')
                        }
                        className="text-run hover:underline disabled:opacity-40"
                      >
                        Stage all
                      </button>
                    )}
                  </div>
                  {gitStatus.clean ? (
                    <p className="text-fg-faint">Working tree clean.</p>
                  ) : (
                    <div className="space-y-0.5">
                      {gitStatus.staged.map((p) => (
                        <div key={`s:${p}`} className="flex items-center justify-between gap-1 rounded bg-ok/10 px-1.5 py-0.5">
                          <button type="button" onClick={() => void openFile(p)} className="truncate mono text-[11px] text-ok">
                            S {p}
                          </button>
                          {!isViewer && (
                            <button
                              type="button"
                              className="text-[11px] text-fg-faint hover:text-fg"
                              onClick={() =>
                                void runGitAction(async () => {
                                  await apiFetch('/api/workbench/git/stage', {
                                    method: 'POST',
                                    body: JSON.stringify({ projectId, worktreePath, paths: [p], unstage: true }),
                                  });
                                })
                              }
                            >
                              -
                            </button>
                          )}
                        </div>
                      ))}
                      {[...gitStatus.unstaged, ...gitStatus.untracked].map((p) => (
                        <div key={`u:${p}`} className="flex items-center justify-between gap-1 rounded px-1.5 py-0.5 hover:bg-hover">
                          <button type="button" onClick={() => void openFile(p)} className="truncate mono text-[11px] text-warn">
                            M {p}
                          </button>
                          {!isViewer && (
                            <button
                              type="button"
                              className="text-[11px] text-fg-faint hover:text-fg"
                              onClick={() =>
                                void runGitAction(async () => {
                                  await apiFetch('/api/workbench/git/stage', {
                                    method: 'POST',
                                    body: JSON.stringify({ projectId, worktreePath, paths: [p] }),
                                  });
                                })
                              }
                            >
                              +
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Commit & Push */}
              {!isViewer && (
                <div className="space-y-1.5 border-t border-line pt-2">
                  <textarea
                    rows={2}
                    placeholder="Commit message..."
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    className="field resize-none py-1.5 text-[12px]"
                  />
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<GitCommitHorizontal className="h-3.5 w-3.5" />}
                      disabled={gitBusy || !commitMsg.trim()}
                      onClick={() =>
                        void runGitAction(async () => {
                          await apiFetch('/api/workbench/git/commit', {
                            method: 'POST',
                            body: JSON.stringify({ projectId, worktreePath, message: commitMsg, confirmed: true }),
                          });
                          setCommitMsg('');
                        }, 'Committed staged changes')
                      }
                    >
                      Commit
                    </Button>
                    <Button
                      size="sm"
                      icon={<Upload className="h-3.5 w-3.5" />}
                      disabled={gitBusy || !gitStatus?.remotes.length}
                      title={gitStatus?.remotes.length ? 'Push branch (never force-pushes)' : 'No remote configured'}
                      onClick={() => setPushModalOpen(true)}
                    >
                      Push
                    </Button>
                  </div>
                </div>
              )}

              {/* PR Status */}
              <div className="space-y-1.5 border-t border-line pt-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-fg-faint">Pull Request</span>
                  {!isViewer && gitPr?.available && !gitPr.pr && (
                    <button type="button" onClick={() => setPrModalOpen(true)} className="text-run hover:underline">
                      New PR
                    </button>
                  )}
                </div>
                {!gitPr?.available ? (
                  <p className="text-[12px] text-fg-faint">{gitPr?.reason ?? 'GitHub CLI (gh) unavailable.'}</p>
                ) : gitPr.pr ? (
                  <div className="space-y-1 rounded border border-line bg-canvas p-2">
                    <a href={gitPr.pr.url} target="_blank" rel="noopener noreferrer" className="font-medium text-run hover:underline">
                      #{gitPr.pr.number} {gitPr.pr.title}
                    </a>
                    <div className="flex flex-wrap gap-1">
                      <Badge tone={gitPr.pr.state === 'OPEN' ? 'ok' : 'neutral'}>{gitPr.pr.state}</Badge>
                      {gitPr.pr.reviewDecision && <Badge tone="neutral">{gitPr.pr.reviewDecision}</Badge>}
                    </div>
                    {gitPr.pr.checks.length > 0 && (
                      <p className="text-[11px] text-fg-subtle">{gitPr.pr.checks.length} CI check(s)</p>
                    )}
                    {gitPr.pr.comments.length > 0 && (
                      <p className="text-[11px] text-fg-subtle">{gitPr.pr.comments.length} comment(s)</p>
                    )}
                  </div>
                ) : (
                  <p className="text-[12px] text-fg-faint">{gitPr.reason ?? 'No PR for this branch.'}</p>
                )}
              </div>

              {/* Worktrees */}
              <div className="space-y-1.5 border-t border-line pt-2">
                <span className="block text-[11px] font-medium text-fg-faint">Worktrees</span>
                {gitWorktrees.map((wt) => (
                  <div key={wt.path} className="flex items-center justify-between gap-1 rounded border border-line bg-canvas px-2 py-1">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-fg-muted">{wt.name}</p>
                      <p className="truncate mono text-[11px] text-fg-faint">
                        {wt.branch ?? 'detached'} {wt.dirty ? '· dirty' : ''}
                      </p>
                    </div>
                    {!isViewer && !wt.isMain && (
                      <IconButton label={`Remove worktree ${wt.name}`} onClick={() => setCleanupTarget(wt)}>
                        <Trash2 className="h-3 w-3 text-bad" />
                      </IconButton>
                    )}
                  </div>
                ))}
                {!isViewer && (
                  <div className="space-y-1 pt-1">
                    <input
                      placeholder="Worktree name"
                      value={newWtName}
                      onChange={(e) => setNewWtName(e.target.value)}
                      className="field py-1 text-[12px]"
                    />
                    <input
                      placeholder="Branch (e.g. feat/task)"
                      value={newWtBranch}
                      onChange={(e) => setNewWtBranch(e.target.value)}
                      className="field py-1 text-[12px]"
                    />
                    <Button
                      size="sm"
                      disabled={gitBusy || !newWtName.trim() || !newWtBranch.trim()}
                      onClick={() =>
                        void runGitAction(async () => {
                          await apiFetch('/api/workbench/git/worktrees', {
                            method: 'POST',
                            body: JSON.stringify({
                              projectId,
                              name: newWtName.trim(),
                              branch: newWtBranch.trim(),
                              baseRef: gitBranches?.baseRef ?? undefined,
                            }),
                          });
                          setNewWtName('');
                          setNewWtBranch('');
                        }, 'Created worktree')
                      }
                    >
                      Create worktree
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>

        {/* Center Editor + Optional Preview Split */}
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {panes.editor && (
            <div
              className="flex min-h-0 min-w-0 flex-col overflow-hidden"
              style={{ flex: panes.preview ? `0 0 ${splitRatio * 100}%` : '1 1 auto' }}
            >
              {/* Editor Tab Bar */}
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-line bg-surface">
                <div className="flex min-w-0 flex-1 items-center overflow-x-auto">
                  {tabs.map((tab) => {
                    const dirty = tab.content !== tab.savedContent;
                    const active = tab.path === activeTabPath;
                    return (
                      <div
                        key={tab.path}
                        className={cx(
                          'flex h-8 shrink-0 items-center gap-1.5 border-r border-line px-2.5 text-[13px]',
                          active ? 'bg-canvas text-fg' : 'text-fg-subtle hover:bg-hover/60',
                        )}
                      >
                        <button type="button" onClick={() => setActiveTabPath(tab.path)} className="flex items-center gap-1.5">
                          {dirty && <span className="h-1.5 w-1.5 rounded-full bg-warn" title="Unsaved changes" />}
                          {tab.readonly && <Lock className="h-3 w-3 text-fg-faint" />}
                          <span>{tab.name}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Close ${tab.name}`}
                          onClick={() => closeTab(tab.path)}
                          className="rounded p-0.5 text-fg-faint hover:bg-hover hover:text-fg"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
                {activeTab && (
                  <div className="flex shrink-0 items-center gap-1.5 px-2">
                    <span className="hidden mono text-[11px] text-fg-faint md:inline" title={`SHA-256: ${activeTab.digest}`}>
                      {activeTab.revision ? `${activeTab.revision} · ` : ''}
                      {shortDigest(activeTab.digest)}
                    </span>
                    <Button
                      size="sm"
                      variant={activeTab.content !== activeTab.savedContent ? 'primary' : 'ghost'}
                      icon={<Save className="h-3 w-3" />}
                      busy={activeTab.saving}
                      disabled={activeTab.readonly || isViewer || activeTab.content === activeTab.savedContent}
                      onClick={() => void saveActiveTab()}
                    >
                      Save
                    </Button>
                  </div>
                )}
              </div>

              {/* Editor Banners */}
              {activeTab?.readonly && (
                <div className="flex items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-[12px] text-warn">
                  <Lock className="h-3.5 w-3.5 shrink-0" />
                  <span>{activeTab.readOnlyReason ?? 'Read-only mode'}</span>
                </div>
              )}
              {activeTab?.conflict && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bad/40 bg-bad/10 px-3 py-2 text-[12px] text-bad">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>
                      External change conflict (disk: <span className="mono">{shortDigest(activeTab.conflict.currentDigest)}</span> vs yours:{' '}
                      <span className="mono">{shortDigest(activeTab.digest)}</span>).
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" onClick={() => void reloadTab(activeTab.path)}>
                      Reload disk
                    </Button>
                  </div>
                </div>
              )}
              {activeTab?.saveError && !activeTab.conflict && (
                <div className="border-b border-bad/30 bg-bad/10 px-3 py-1.5 text-[12px] text-bad">
                  {activeTab.saveError}
                </div>
              )}

              {/* Editor Body */}
              {!activeTab ? (
                <div className="flex flex-1 items-center justify-center p-6">
                  <EmptyState
                    icon={<FileCode2 className="h-7 w-7" />}
                    title="No file open"
                    body="Select a file from the tree or press Ctrl+P to quick-open."
                    action={
                      <Button size="sm" icon={<Search className="h-3.5 w-3.5" />} onClick={() => setQuickOpenOpen(true)}>
                        Quick Open
                      </Button>
                    }
                  />
                </div>
              ) : activeTab.binary ? (
                <div className="flex flex-1 items-center justify-center p-6">
                  <EmptyState
                    title="Binary file"
                    body="Use the Preview pane to inspect images or view metadata."
                    action={
                      <Button size="sm" icon={<Eye className="h-3.5 w-3.5" />} onClick={() => setPanes((p) => ({ ...p, preview: true }))}>
                        Open Preview
                      </Button>
                    }
                  />
                </div>
              ) : (
                <div ref={editorScrollRef} className="relative min-h-0 flex-1 overflow-auto bg-canvas">
                  <div className="relative flex min-h-full mono text-[13px] leading-[20px]">
                    {/* Line numbers gutter */}
                    <div className="sticky left-0 z-10 select-none border-r border-line bg-surface px-2.5 py-2 text-right text-fg-faint">
                      {activeLines.map((_, idx) => {
                        const ln = idx + 1;
                        return (
                          <div
                            key={ln}
                            className={cx(
                              'h-[20px]',
                              activeTab.highlightLine === ln && 'bg-run/25 text-run font-semibold',
                            )}
                          >
                            {ln}
                          </div>
                        );
                      })}
                    </div>

                    {/* Highlighted layer + transparent editable textarea */}
                    <div className="relative min-w-0 flex-1">
                      <pre
                        aria-hidden="true"
                        className="pointer-events-none m-0 min-h-full whitespace-pre p-2 mono text-[13px] leading-[20px]"
                      >
                        {activeLines.map((line, idx) => {
                          const ln = idx + 1;
                          return (
                            <div
                              key={ln}
                              className={cx('h-[20px]', activeTab.highlightLine === ln && 'bg-run/15')}
                            >
                              {tokenizeLine(line, activeTab.language).map((tok, ti) => (
                                <span key={ti} className={TOKEN_CLASS[tok.kind]}>
                                  {tok.text}
                                </span>
                              ))}
                              {line.length === 0 ? ' ' : null}
                            </div>
                          );
                        })}
                      </pre>
                      <textarea
                        aria-label={`Editor for ${activeTab.path}`}
                        spellCheck={false}
                        readOnly={activeTab.readonly || isViewer}
                        value={activeTab.content}
                        onChange={(e) =>
                          setTabs((prev) =>
                            prev.map((t) =>
                              t.path === activeTab.path
                                ? { ...t, content: e.target.value, saveError: null }
                                : t,
                            ),
                          )
                        }
                        className="absolute inset-0 h-full w-full resize-none overflow-hidden whitespace-pre bg-transparent p-2 mono text-[13px] leading-[20px] text-transparent caret-fg focus:outline-none"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Vertical Splitter */}
          {panes.editor && panes.preview && (
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize editor and preview panes"
              aria-valuenow={Math.round(splitRatio * 100)}
              aria-valuemin={25}
              aria-valuemax={82}
              onPointerDown={startVerticalSplitDrag}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') setSplitRatio((r) => Math.max(0.25, r - 0.03));
                if (e.key === 'ArrowRight') setSplitRatio((r) => Math.min(0.82, r + 0.03));
              }}
              className="w-1.5 shrink-0 cursor-col-resize border-x border-line bg-surface hover:bg-run/30 focus:bg-run/40"
            />
          )}

          {/* Preview Pane */}
          {panes.preview && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface">
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-line px-3 text-[12px]">
                <span className="truncate font-medium text-fg-muted">
                  Preview {activeTab ? `· ${activeTab.path}` : ''}
                </span>
                {preview && (
                  <span className="shrink-0 mono text-[11px] text-fg-faint">
                    {preview.revision ? `${preview.revision} · ` : ''}
                    {shortDigest(preview.digest)}
                  </span>
                )}
              </div>
              <div className="min-h-0 flex-1 overflow-auto p-3">
                {renderPreviewPane ? (
                  renderPreviewPane({
                    path: activeTab?.path ?? null,
                    digest: activeTab?.digest ?? null,
                    revision: activeTab?.revision ?? null,
                  })
                ) : !activeTabPath ? (
                  <p className="text-[13px] text-fg-faint">Open a file to preview Markdown, JSON, CSV, images, or sandboxed HTML.</p>
                ) : previewLoading ? (
                  <div className="flex items-center justify-center py-8">
                    <Spinner />
                  </div>
                ) : previewError ? (
                  <p className="text-[13px] text-bad">{previewError}</p>
                ) : !preview ? null : preview.kind === 'markdown' ? (
                  <SafeMarkdown content={preview.content} />
                ) : preview.kind === 'image' && preview.dataUrl ? (
                  <div className="flex items-center justify-center rounded border border-line bg-canvas p-4">
                    <img src={preview.dataUrl} alt={preview.path} className="max-h-[420px] max-w-full object-contain" />
                  </div>
                ) : preview.kind === 'json' ? (
                  preview.jsonError ? (
                    <p className="text-[13px] text-bad">Invalid JSON: {preview.jsonError}</p>
                  ) : (
                    <pre className="overflow-auto rounded border border-line bg-canvas p-3 mono text-[12px] text-fg-muted">
                      {JSON.stringify(preview.jsonValue, null, 2)}
                    </pre>
                  )
                ) : preview.kind === 'csv' && preview.csvHeaders ? (
                  <div className="overflow-auto rounded border border-line">
                    <table className="w-full border-collapse text-left text-[12px]">
                      <thead className="bg-raised text-fg-muted">
                        <tr>
                          {preview.csvHeaders.map((h, i) => (
                            <th key={i} className="border-b border-r border-line px-2 py-1 font-medium">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(preview.csvRows ?? []).map((row, ri) => (
                          <tr key={ri} className="border-b border-line hover:bg-hover/40">
                            {row.map((cell, ci) => (
                              <td key={ci} className="border-r border-line px-2 py-1 mono text-fg-subtle">
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : preview.kind === 'html' ? (
                  <div className="flex h-full min-h-[300px] flex-col gap-2">
                    <p className="text-[12px] text-fg-faint">Sandboxed HTML preview (scripts &amp; same-origin disabled).</p>
                    <iframe
                      title={`Preview ${preview.path}`}
                      sandbox=""
                      srcDoc={preview.content}
                      className="min-h-[280px] w-full flex-1 rounded border border-line bg-white"
                    />
                  </div>
                ) : (
                  <pre className="overflow-auto rounded border border-line bg-canvas p-3 mono text-[12px] text-fg-muted">
                    {preview.content || '(Binary or empty file)'}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Horizontal Splitter for Bottom Dock */}
      {showBottomDock && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="Resize bottom panel"
          aria-valuenow={Math.round(bottomRatio * 100)}
          aria-valuemin={16}
          aria-valuemax={62}
          onPointerDown={startBottomSplitDrag}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') setBottomRatio((r) => Math.min(0.62, r + 0.03));
            if (e.key === 'ArrowDown') setBottomRatio((r) => Math.max(0.16, r - 0.03));
          }}
          className="h-1.5 shrink-0 cursor-row-resize border-y border-line bg-surface hover:bg-run/30 focus:bg-run/40"
        />
      )}

      {/* Bottom Dock: Terminal / Review / Agent */}
      {showBottomDock && (
        <div className="flex shrink-0 flex-col overflow-hidden bg-surface" style={{ height: `${Math.round(bottomRatio * 100)}%` }}>
          <div className="flex h-8 shrink-0 items-center justify-between border-b border-line px-2">
            <div className="flex items-center gap-1">
              {panes.terminal && (
                <button
                  type="button"
                  onClick={() => setBottomTab('terminal')}
                  className={cx(
                    'rounded px-2 py-0.5 text-[12px] font-medium',
                    bottomTab === 'terminal' ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
                  )}
                >
                  Terminal ({terminals.length})
                </button>
              )}
              {panes.review && (
                <button
                  type="button"
                  onClick={() => setBottomTab('review')}
                  className={cx(
                    'rounded px-2 py-0.5 text-[12px] font-medium',
                    bottomTab === 'review' ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
                  )}
                >
                  Review
                </button>
              )}
              {panes.agent && (
                <button
                  type="button"
                  onClick={() => setBottomTab('agent')}
                  className={cx(
                    'rounded px-2 py-0.5 text-[12px] font-medium',
                    bottomTab === 'agent' ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
                  )}
                >
                  Agent
                </button>
              )}
            </div>

            {bottomTab === 'terminal' && !isViewer && (
              <div className="flex items-center gap-1">
                <Button size="sm" variant="ghost" icon={<Plus className="h-3 w-3" />} onClick={() => setShellConsentModal('human')}>
                  Human
                </Button>
                <Button size="sm" variant="ghost" icon={<Bot className="h-3 w-3" />} onClick={() => setShellConsentModal('agent')}>
                  Agent
                </Button>
              </div>
            )}
          </div>

          {bottomTab === 'terminal' && panes.terminal ? (
            isViewer ? (
              <div className="flex flex-1 items-center justify-center p-4 text-[13px] text-fg-faint">
                Viewer role cannot open or interact with terminal sessions.
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                {terminalError && (
                  <div className="border-b border-bad/30 bg-bad/10 px-3 py-1 text-[12px] text-bad">{terminalError}</div>
                )}
                {terminals.length > 0 && (
                  <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-canvas px-2 py-1">
                    {terminals.map((t) => (
                      <div
                        key={t.session.id}
                        className={cx(
                          'flex items-center gap-1.5 rounded border px-2 py-0.5 text-[12px]',
                          t.session.id === activeTerminalId
                            ? 'border-line-strong bg-raised text-fg'
                            : 'border-transparent text-fg-subtle hover:bg-hover',
                        )}
                      >
                        <button type="button" onClick={() => setActiveTerminalId(t.session.id)} className="flex items-center gap-1">
                          <span className={t.session.origin === 'agent' ? 'text-brand-light' : 'text-ok'}>
                            {t.session.origin}
                          </span>
                          <span>{t.session.title}</span>
                          <span className="mono text-[11px] text-fg-faint">
                            {t.session.mode === 'pty' ? 'PTY' : 'PIPE'}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Close terminal ${t.session.title}`}
                          onClick={() => void stopAndRemoveTerminal(t.session.id)}
                          className="text-fg-faint hover:text-bad"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {!activeTerminal ? (
                  <div className="flex flex-1 items-center justify-center gap-2 p-4 text-[13px] text-fg-faint">
                    <span>No active shell sessions.</span>
                    <Button size="sm" onClick={() => setShellConsentModal('human')}>
                      Open terminal
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="min-h-0 flex-1 overflow-y-auto bg-canvas p-2 mono text-[12px] leading-relaxed">
                      {activeTerminal.truncated && (
                        <div className="mb-1 text-[11px] text-warn">[older output truncated]</div>
                      )}
                      {activeTerminal.chunks.map((c) => (
                        <span
                          key={c.seq}
                          className={cx(
                            'whitespace-pre-wrap break-all',
                            c.stream === 'stderr' ? 'text-bad' : c.stream === 'system' ? 'text-fg-faint' : 'text-fg-muted',
                          )}
                        >
                          {c.data}
                        </span>
                      ))}
                      <div ref={terminalEndRef} />
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void sendTerminalInput();
                      }}
                      className="flex shrink-0 items-center gap-1.5 border-t border-line bg-canvas px-2 py-1.5"
                    >
                      <input
                        aria-label="Terminal command input"
                        placeholder={activeTerminal.session.status === 'running' ? 'Enter command...' : `Session ${activeTerminal.session.status}`}
                        disabled={activeTerminal.session.status !== 'running'}
                        value={activeTerminal.input}
                        onChange={(e) =>
                          setTerminals((prev) =>
                            prev.map((t) =>
                              t.session.id === activeTerminal.session.id ? { ...t, input: e.target.value } : t,
                            ),
                          )
                        }
                        className="field flex-1 py-1 mono text-[12px]"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        icon={<Send className="h-3 w-3" />}
                        disabled={activeTerminal.session.status !== 'running'}
                      >
                        Run
                      </Button>
                      <IconButton
                        label="Interrupt (Ctrl+C)"
                        disabled={activeTerminal.session.status !== 'running'}
                        onClick={() => void interruptTerminal(activeTerminal.session.id)}
                      >
                        <Square className="h-3.5 w-3.5 text-warn" />
                      </IconButton>
                    </form>
                  </>
                )}
              </div>
            )
          ) : bottomTab === 'review' && panes.review ? (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              {renderReviewPane ? (
                renderReviewPane()
              ) : (
                <div className="space-y-2 text-[13px] text-fg-muted">
                  <p>
                    Branch: <span className="mono">{gitStatus?.branch ?? '—'}</span> · Ahead {gitCompare?.ahead ?? 0} / Behind{' '}
                    {gitCompare?.behind ?? 0}
                  </p>
                  <p>
                    Staged: {gitStatus?.staged.length ?? 0} · Unstaged: {gitStatus?.unstaged.length ?? 0} · Conflicts:{' '}
                    {gitConflicts?.files.length ?? 0}
                  </p>
                </div>
              )}
            </div>
          ) : bottomTab === 'agent' && panes.agent ? (
            <div className="min-h-0 flex-1 overflow-auto p-3">
              {renderAgentPane ? (
                renderAgentPane()
              ) : (
                <p className="text-[13px] text-fg-faint">
                  No agent pane attached. Use Terminal &rarr; Agent to open an agent-tagged shell session.
                </p>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Quick Open Modal */}
      {quickOpenOpen && (
        <Modal title="Quick Open" onClose={() => setQuickOpenOpen(false)} width="md">
          <input
            autoFocus
            placeholder="Search files..."
            value={quickQuery}
            onChange={(e) => setQuickQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setQuickIndex((i) => Math.min(Math.max(0, quickItems.length - 1), i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setQuickIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && quickItems[quickIndex]) {
                e.preventDefault();
                const picked = quickItems[quickIndex]!;
                setQuickOpenOpen(false);
                setQuickQuery('');
                void openFile(picked.path);
              }
            }}
            className="field"
          />
          <div className="max-h-72 space-y-0.5 overflow-y-auto">
            {quickItems.length === 0 ? (
              <p className="py-4 text-center text-[13px] text-fg-faint">No matching files.</p>
            ) : (
              quickItems.map((item, idx) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => {
                    setQuickOpenOpen(false);
                    setQuickQuery('');
                    void openFile(item.path);
                  }}
                  className={cx(
                    'flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-[13px]',
                    idx === quickIndex ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-hover/60',
                  )}
                >
                  <span className="truncate mono">{item.path}</span>
                  {item.readonly && <Lock className="h-3 w-3 shrink-0 text-fg-faint" />}
                </button>
              ))
            )}
          </div>
        </Modal>
      )}

      {/* Unsaved Changes Confirm Close Modal */}
      {pendingClosePath && (
        <Modal
          title="Unsaved changes"
          description={`Close '${pendingClosePath}' and discard unsaved edits?`}
          onClose={() => setPendingClosePath(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPendingClosePath(null)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => forceCloseTab(pendingClosePath)}>
                Discard changes
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-fg-subtle">Save your file first with Ctrl/Cmd+S if you want to keep your changes.</p>
        </Modal>
      )}

      {/* Shell Access Consent Modal */}
      {shellConsentModal && (
        <Modal
          title="Allow shell access?"
          description={`Open a new ${shellConsentModal} terminal session inside ${worktreePath ?? 'the project root'}.`}
          onClose={() => setShellConsentModal(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setShellConsentModal(null)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void spawnTerminal(shellConsentModal)}>
                Allow &amp; open shell
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-fg-subtle">
            Commands run with your local OS user permissions. FORGE strips host <span className="mono">FORGE_*</span> tokens and redacts detected secrets in buffered output.
          </p>
        </Modal>
      )}

      {/* Push Confirmation Modal */}
      {pushModalOpen && (
        <Modal
          title="Confirm Git push"
          description="Push local commits to the configured remote. Force pushing is permanently disabled."
          onClose={() => setPushModalOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPushModalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setPushModalOpen(false);
                  void runGitAction(async () => {
                    await apiFetch('/api/workbench/git/push', {
                      method: 'POST',
                      body: JSON.stringify({
                        projectId,
                        worktreePath,
                        branch: gitStatus?.branch ?? undefined,
                        setUpstream: !gitStatus?.upstream,
                        confirmed: true,
                      }),
                    });
                  }, 'Pushed branch to remote');
                }}
              >
                Push branch
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-fg-muted">
            Branch: <span className="mono">{gitStatus?.branch ?? '—'}</span> &rarr; remote:{' '}
            <span className="mono">{gitStatus?.remotes[0] ?? 'origin'}</span>
          </p>
        </Modal>
      )}

      {/* Create PR Modal */}
      {prModalOpen && (
        <Modal
          title="Create pull request"
          onClose={() => setPrModalOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPrModalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={!prTitle.trim()}
                onClick={() => {
                  setPrModalOpen(false);
                  void runGitAction(async () => {
                    await apiFetch('/api/workbench/git/pr', {
                      method: 'POST',
                      body: JSON.stringify({
                        projectId,
                        worktreePath,
                        title: prTitle.trim(),
                        body: prBody,
                        base: gitBranches?.baseRef ?? undefined,
                        confirmed: true,
                      }),
                    });
                    setPrTitle('');
                    setPrBody('');
                  }, 'Created pull request');
                }}
              >
                Create PR
              </Button>
            </>
          }
        >
          <input
            placeholder="Pull request title"
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
            className="field"
          />
          <textarea
            rows={4}
            placeholder="Description (optional)"
            value={prBody}
            onChange={(e) => setPrBody(e.target.value)}
            className="field resize-none"
          />
        </Modal>
      )}

      {/* Worktree Cleanup Confirmation Modal */}
      {cleanupTarget && (
        <Modal
          title="Remove worktree?"
          description={`Remove clean worktree '${cleanupTarget.name}' (${cleanupTarget.branch ?? 'detached'}). Dirty worktrees are refused.`}
          onClose={() => setCleanupTarget(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCleanupTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const target = cleanupTarget;
                  setCleanupTarget(null);
                  void runGitAction(async () => {
                    await apiFetch('/api/workbench/git/worktrees/cleanup', {
                      method: 'POST',
                      body: JSON.stringify({ projectId, name: target.name, deleteBranch: false, confirmed: true }),
                    });
                  }, `Removed worktree ${target.name}`);
                }}
              >
                Remove worktree
              </Button>
            </>
          }
        >
          <p className="text-[13px] mono text-fg-faint">{cleanupTarget.path}</p>
        </Modal>
      )}
    </div>
  );
};
