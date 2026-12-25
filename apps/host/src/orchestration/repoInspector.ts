import { existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RepoProfile } from '@forge/protocol';

export const IGNORED_REPO_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.desktop-build',
  'dist',
  'out',
  'artifacts',
  'coverage',
  '.forge',
  'target',
  'build',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.gradle',
]);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.o', '.a', '.lib',
  '.class', '.jar', '.war', '.pyc', '.pyo', '.pyd',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.avi', '.mov',
  '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
]);

const EXT_LANGUAGE: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.cs': 'C#',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.c': 'C',
  '.h': 'C',
  '.cpp': 'C++',
  '.hpp': 'C++',
  '.swift': 'Swift',
  '.sh': 'Shell',
  '.ps1': 'PowerShell',
  '.sql': 'SQL',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.html': 'HTML',
  '.md': 'Markdown',
  '.json': 'JSON',
  '.toml': 'TOML',
  '.yaml': 'YAML',
  '.yml': 'YAML',
};

const SOURCE_DIR_NAMES = new Set(['src', 'lib', 'app', 'apps', 'packages', 'pkg', 'cmd', 'internal', 'server', 'client', 'core']);
const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'integration']);
const ENTRY_FILE_NAMES = new Set([
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
  'README.md',
  'main.ts',
  'main.js',
  'main.py',
  'main.go',
  'main.rs',
  'index.ts',
  'index.js',
  'app.ts',
  'app.js',
  'app.py',
  'lib.rs',
  'server.ts',
  'server.js',
  '__init__.py',
  'manage.py',
]);

export interface InspectRepoOptions {
  /** Maximum number of files to record during inspection. Default: 500. */
  maxFiles?: number;
  /** Maximum directory traversal depth from rootPath. Default: 5. */
  maxDepth?: number;
  /** Maximum number of candidatePaths to return. Default: 60. */
  maxCandidatePaths?: number;
}

export function isIgnoredRepoSegment(segment: string): boolean {
  return IGNORED_REPO_DIRS.has(segment);
}

export function isIgnoredRepoPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return norm.split('/').some((seg) => seg && IGNORED_REPO_DIRS.has(seg));
}

function toRelPosix(rootPath: string, absPath: string): string {
  return path.relative(rootPath, absPath).split(path.sep).join('/');
}

function looksBinary(absPath: string): boolean {
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  let fd: number | null = null;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.alloc(512);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function safeReadText(absPath: string, maxBytes = 64_000): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

function detectNodeScripts(rootPath: string): {
  ecosystem: 'node-ts' | 'node-js';
  scripts: Record<string, string>;
  typecheckCmd: string | null;
  testCmd: string | null;
  buildCmd: string | null;
  regressionCmd: string | null;
} | null {
  const pkgPath = path.join(rootPath, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const raw = safeReadText(pkgPath, 256_000);
  if (!raw) return null;
  let parsed: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return {
      ecosystem: existsSync(path.join(rootPath, 'tsconfig.json')) ? 'node-ts' : 'node-js',
      scripts: {},
      typecheckCmd: null,
      testCmd: null,
      buildCmd: null,
      regressionCmd: null,
    };
  }
  const scripts: Record<string, string> = {};
  if (parsed.scripts && typeof parsed.scripts === 'object') {
    for (const [k, v] of Object.entries(parsed.scripts)) {
      if (typeof v === 'string') scripts[k] = v;
    }
  }
  const pm = existsSync(path.join(rootPath, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : existsSync(path.join(rootPath, 'yarn.lock'))
      ? 'yarn'
      : 'npm';
  const runCmd = (name: string) => (pm === 'npm' ? (name === 'test' ? 'npm test' : `npm run ${name}`) : `${pm} ${name}`);

  const hasTs = Boolean(
    existsSync(path.join(rootPath, 'tsconfig.json')) ||
    parsed.dependencies?.typescript ||
    parsed.devDependencies?.typescript,
  );

  return {
    ecosystem: hasTs ? 'node-ts' : 'node-js',
    scripts,
    typecheckCmd: scripts.typecheck ? runCmd('typecheck') : scripts.check ? runCmd('check') : null,
    testCmd: scripts.test ? runCmd('test') : null,
    buildCmd: scripts.build ? runCmd('build') : null,
    regressionCmd: scripts.regression ? runCmd('regression') : null,
  };
}

function detectPython(rootPath: string, hasTestDir: boolean): {
  present: boolean;
  scripts: Record<string, string>;
  typecheckCmd: string | null;
  testCmd: string | null;
  buildCmd: string | null;
} {
  const pyprojectPath = path.join(rootPath, 'pyproject.toml');
  const setupPath = path.join(rootPath, 'setup.py');
  const reqPath = path.join(rootPath, 'requirements.txt');
  const hasPyproject = existsSync(pyprojectPath);
  const present = hasPyproject || existsSync(setupPath) || existsSync(reqPath);
  if (!present) return { present: false, scripts: {}, typecheckCmd: null, testCmd: null, buildCmd: null };

  const scripts: Record<string, string> = {};
  let typecheckCmd: string | null = null;
  let testCmd: string | null = null;
  let buildCmd: string | null = null;

  if (hasPyproject) {
    const raw = safeReadText(pyprojectPath) ?? '';
    if (/\[tool\.pytest/i.test(raw) || /\bpytest\b/i.test(raw)) {
      testCmd = 'pytest';
      scripts.test = 'pytest';
    }
    if (/\[tool\.mypy/i.test(raw) || /\bmypy\b/i.test(raw)) {
      typecheckCmd = 'mypy .';
      scripts.typecheck = 'mypy .';
    }
    if (/\[tool\.ruff/i.test(raw)) {
      scripts.lint = 'ruff check .';
    }
    if (/\[build-system\]/i.test(raw)) {
      buildCmd = 'python -m build';
      scripts.build = 'python -m build';
    }
  }
  if (!testCmd && existsSync(reqPath)) {
    const raw = safeReadText(reqPath) ?? '';
    if (/\bpytest\b/i.test(raw)) {
      testCmd = 'pytest';
      scripts.test = 'pytest';
    }
  }
  if (!testCmd && hasTestDir) {
    // Do not claim pytest unless configured; leave testCmd null for explicit configuration.
    scripts['test-hint'] = 'pytest (not declared in manifest)';
  }
  return { present: true, scripts, typecheckCmd, testCmd, buildCmd };
}

function detectRust(rootPath: string): {
  present: boolean;
  scripts: Record<string, string>;
  typecheckCmd: string | null;
  testCmd: string | null;
  buildCmd: string | null;
} {
  if (!existsSync(path.join(rootPath, 'Cargo.toml'))) {
    return { present: false, scripts: {}, typecheckCmd: null, testCmd: null, buildCmd: null };
  }
  return {
    present: true,
    scripts: { typecheck: 'cargo check', test: 'cargo test', build: 'cargo build' },
    typecheckCmd: 'cargo check',
    testCmd: 'cargo test',
    buildCmd: 'cargo build',
  };
}

function detectGo(rootPath: string): {
  present: boolean;
  scripts: Record<string, string>;
  typecheckCmd: string | null;
  testCmd: string | null;
  buildCmd: string | null;
} {
  if (!existsSync(path.join(rootPath, 'go.mod'))) {
    return { present: false, scripts: {}, typecheckCmd: null, testCmd: null, buildCmd: null };
  }
  return {
    present: true,
    scripts: { typecheck: 'go vet ./...', test: 'go test ./...', build: 'go build ./...' },
    typecheckCmd: 'go vet ./...',
    testCmd: 'go test ./...',
    buildCmd: 'go build ./...',
  };
}

function detectJavaGradle(rootPath: string): {
  present: boolean;
  scripts: Record<string, string>;
  testCmd: string | null;
  buildCmd: string | null;
} {
  const hasGradle = existsSync(path.join(rootPath, 'build.gradle')) || existsSync(path.join(rootPath, 'build.gradle.kts'));
  const hasMaven = existsSync(path.join(rootPath, 'pom.xml'));
  if (!hasGradle && !hasMaven) return { present: false, scripts: {}, testCmd: null, buildCmd: null };
  if (hasGradle) {
    const wrapper = process.platform === 'win32'
      ? existsSync(path.join(rootPath, 'gradlew.bat')) ? 'gradlew.bat' : 'gradle'
      : existsSync(path.join(rootPath, 'gradlew')) ? './gradlew' : 'gradle';
    return {
      present: true,
      scripts: { test: `${wrapper} test`, build: `${wrapper} build` },
      testCmd: `${wrapper} test`,
      buildCmd: `${wrapper} build`,
    };
  }
  const wrapper = process.platform === 'win32'
    ? existsSync(path.join(rootPath, 'mvnw.cmd')) ? 'mvnw.cmd' : 'mvn'
    : existsSync(path.join(rootPath, 'mvnw')) ? './mvnw' : 'mvn';
  return {
    present: true,
    scripts: { test: `${wrapper} test`, build: `${wrapper} package` },
    testCmd: `${wrapper} test`,
    buildCmd: `${wrapper} package`,
  };
}

/**
 * Performs bounded, deterministic filesystem inspection of a repository root
 * without executing any untrusted code or inventing paths/scripts/metrics.
 */
export function inspectRepository(rootPath: string, options: InspectRepoOptions = {}): RepoProfile {
  const resolvedRoot = path.resolve(rootPath);
  const maxFiles = Math.max(10, Math.min(options.maxFiles ?? 500, 5000));
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 5, 12));
  const maxCandidatePaths = Math.max(10, Math.min(options.maxCandidatePaths ?? 60, 200));

  const topLevelDirs: string[] = [];
  const sourceDirsSet = new Set<string>();
  const testDirsSet = new Set<string>();
  const entryFilesSet = new Set<string>();
  const languagesCount = new Map<string, number>();
  const allFiles: string[] = [];
  let truncated = false;

  if (!existsSync(resolvedRoot)) {
    return {
      rootPath: resolvedRoot,
      ecosystems: ['generic'],
      languages: [],
      topLevelDirs: [],
      sourceDirs: [],
      testDirs: [],
      entryFiles: [],
      candidatePaths: [],
      scripts: {},
      detectedCommands: {
        typecheckCmd: null,
        testCmd: null,
        buildCmd: null,
        regressionCmd: null,
      },
      fileCount: 0,
      truncated: false,
    };
  }

  const walk = (dir: string, depth: number): void => {
    if (allFiles.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (allFiles.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_REPO_DIRS.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const rel = toRelPosix(resolvedRoot, abs);
        const lower = entry.name.toLowerCase();
        if (depth === 0) topLevelDirs.push(rel);
        if (depth <= 2 && SOURCE_DIR_NAMES.has(lower)) sourceDirsSet.add(rel);
        if (depth <= 2 && TEST_DIR_NAMES.has(lower)) testDirsSet.add(rel);
        if (depth + 1 < maxDepth) walk(abs, depth + 1);
      } else if (entry.isFile()) {
        const abs = path.join(dir, entry.name);
        if (looksBinary(abs)) continue;
        const rel = toRelPosix(resolvedRoot, abs);
        allFiles.push(rel);
        const ext = path.extname(entry.name).toLowerCase();
        const lang = EXT_LANGUAGE[ext];
        if (lang) languagesCount.set(lang, (languagesCount.get(lang) ?? 0) + 1);
        if (depth <= 2 && ENTRY_FILE_NAMES.has(entry.name)) entryFilesSet.add(rel);
      }
    }
  };

  walk(resolvedRoot, 0);

  const ecosystems: string[] = [];
  const scripts: Record<string, string> = {};
  let typecheckCmd: string | null = null;
  let testCmd: string | null = null;
  let buildCmd: string | null = null;
  let regressionCmd: string | null = null;

  const node = detectNodeScripts(resolvedRoot);
  if (node) {
    ecosystems.push(node.ecosystem);
    Object.assign(scripts, node.scripts);
    typecheckCmd = typecheckCmd ?? node.typecheckCmd;
    testCmd = testCmd ?? node.testCmd;
    buildCmd = buildCmd ?? node.buildCmd;
    regressionCmd = regressionCmd ?? node.regressionCmd;
  }

  const py = detectPython(resolvedRoot, testDirsSet.size > 0);
  if (py.present) {
    ecosystems.push('python');
    for (const [k, v] of Object.entries(py.scripts)) {
      if (!(k in scripts)) scripts[k] = v;
    }
    typecheckCmd = typecheckCmd ?? py.typecheckCmd;
    testCmd = testCmd ?? py.testCmd;
    buildCmd = buildCmd ?? py.buildCmd;
  }

  const rust = detectRust(resolvedRoot);
  if (rust.present) {
    ecosystems.push('rust');
    for (const [k, v] of Object.entries(rust.scripts)) {
      if (!(k in scripts)) scripts[k] = v;
    }
    typecheckCmd = typecheckCmd ?? rust.typecheckCmd;
    testCmd = testCmd ?? rust.testCmd;
    buildCmd = buildCmd ?? rust.buildCmd;
  }

  const go = detectGo(resolvedRoot);
  if (go.present) {
    ecosystems.push('go');
    for (const [k, v] of Object.entries(go.scripts)) {
      if (!(k in scripts)) scripts[k] = v;
    }
    typecheckCmd = typecheckCmd ?? go.typecheckCmd;
    testCmd = testCmd ?? go.testCmd;
    buildCmd = buildCmd ?? go.buildCmd;
  }

  const java = detectJavaGradle(resolvedRoot);
  if (java.present) {
    ecosystems.push('java-gradle');
    for (const [k, v] of Object.entries(java.scripts)) {
      if (!(k in scripts)) scripts[k] = v;
    }
    testCmd = testCmd ?? java.testCmd;
    buildCmd = buildCmd ?? java.buildCmd;
  }

  if (!ecosystems.length) ecosystems.push('generic');

  const NON_CODE_LANGS = new Set(['JSON', 'YAML', 'TOML', 'Markdown']);
  const languages = [...languagesCount.entries()]
    .sort((a, b) => {
      const tierA = NON_CODE_LANGS.has(a[0]) ? 1 : 0;
      const tierB = NON_CODE_LANGS.has(b[0]) ? 1 : 0;
      return (tierA - tierB) || (b[1] - a[1]) || a[0].localeCompare(b[0]);
    })
    .map(([lang]) => lang);

  // Prioritize entry files, then source/test files, then remaining files for candidatePaths.
  const entryList = [...entryFilesSet].sort();
  const sourceDirs = [...sourceDirsSet].sort();
  const testDirs = [...testDirsSet].sort();
  const isUnder = (file: string, dirs: string[]) => dirs.some((d) => file === d || file.startsWith(`${d}/`));

  const prioritized = [
    ...entryList,
    ...allFiles.filter((f) => isUnder(f, sourceDirs) && !entryFilesSet.has(f)),
    ...allFiles.filter((f) => isUnder(f, testDirs) && !entryFilesSet.has(f)),
    ...allFiles.filter((f) => !entryFilesSet.has(f) && !isUnder(f, sourceDirs) && !isUnder(f, testDirs)),
  ];
  const candidatePaths = [...new Set(prioritized)].slice(0, maxCandidatePaths);

  return {
    rootPath: resolvedRoot,
    ecosystems,
    languages,
    topLevelDirs: topLevelDirs.sort(),
    sourceDirs,
    testDirs,
    entryFiles: entryList,
    candidatePaths,
    scripts,
    detectedCommands: {
      typecheckCmd,
      testCmd,
      buildCmd,
      regressionCmd,
    },
    fileCount: allFiles.length,
    truncated,
  };
}
