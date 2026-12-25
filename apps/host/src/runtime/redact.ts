// Keeps credentials and host secrets out of logs, databases, and agent environments.

const SECRET_FLAG = /(key|token|secret|passw(or)?d|passwd|auth|credential|bearer)/i;
const REDACTED = '[redacted]';

export interface SecretPatternRule {
  name: string;
  re: RegExp;
}

/**
 * Canonical secret detection & redaction patterns shared across session output
 * streaming, verification diffs, and PostToolUse hook scanning.
 */
export const EXTRA_SECRET_PATTERNS: readonly SecretPatternRule[] = [
  { name: 'OpenAI/Anthropic-like key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'FORGE agent token', re: /\bfa_[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'PGP private key block', re: /-----BEGIN PGP PRIVATE KEY BLOCK-----/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/ },
  { name: 'Stripe live key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: 'Database URL with password', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@]+:[^\s/@]+@/ },
  {
    name: 'Generic secret assignment',
    re: /\b(?:[A-Z0-9_]*_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN|SECRET|SECRET_KEY)|api[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd)\s*[:=]\s*(['"]?)(?!\[redacted\])(?=[A-Za-z0-9._~+/=-]*\d)(?=[A-Za-z0-9._~+/=-]*[A-Za-z])[A-Za-z0-9._~+/=-]{16,}\1/i,
  },
];

function looksLikeSecret(value: string): boolean {
  if (value.length < 24 || /[\s\\/]/.test(value)) return false;
  if (!/^[A-Za-z0-9_\-+=.:~]+$/.test(value)) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

/**
 * Returns deduplicated human-readable rule names matched in `text`.
 * Never returns the raw secret value.
 */
export function detectSecrets(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const rule of EXTRA_SECRET_PATTERNS) {
    if (rule.re.test(text)) hits.push(rule.name);
  }
  return hits;
}

export function redactText(text: string, extraLiterals: readonly string[] = []): string {
  if (!text) return text;
  let out = text;
  for (const rule of EXTRA_SECRET_PATTERNS) {
    const flags = rule.re.flags.includes('i') ? 'gi' : 'g';
    out = out.replace(new RegExp(rule.re.source, flags), REDACTED);
  }
  for (const literal of extraLiterals) {
    if (literal && literal.length >= 8) {
      out = out.split(literal).join(REDACTED);
    }
  }
  return out;
}

/** Recursively redacts string values inside an object/array before JSON serialization. */
export function redactValue<T>(value: T, extraLiterals: readonly string[] = [], seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactText(value, extraLiterals) as T;
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]' as T;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, extraLiterals, seen)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactValue(v, extraLiterals, seen);
  }
  return out as T;
}

export function findSecretPatterns(text: string): string[] {
  return detectSecrets(text);
}

export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push(REDACTED);
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) {
      out.push(`${arg.slice(0, eq)}=${REDACTED}`);
    } else if (arg.startsWith('-') && SECRET_FLAG.test(arg)) {
      out.push(arg);
      redactNext = true;
    } else if (looksLikeSecret(arg)) {
      out.push(REDACTED);
    } else {
      out.push(arg);
    }
  }
  return out;
}

const SAFE_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432', 'PUBLIC', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'OS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'NUMBER_OF_PROCESSORS', 'PSMODULEPATH', 'SESSIONNAME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM', 'SHELL', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR',
  'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR',
]);

export interface AgentEnvOptions {
  /** Provider-scoped env variable names explicitly allowed for this agent. */
  allowKeys?: readonly string[];
}

/**
 * Builds a strict allow-listed environment for agent subprocesses.
 * Strips all host `FORGE_*` variables and any unapproved keys (including cloud/DB/GitHub tokens),
 * allowing only safe OS/runtime vars plus optional provider-scoped keys and explicit `extra` vars.
 */
export function buildAgentEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  options: AgentEnvOptions = {},
): Record<string, string> {
  const allowSet = new Set(
    options.allowKeys ? options.allowKeys.map((k) => k.toUpperCase()) : [],
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    // Never leak host FORGE_* tokens or config from parent environment
    if (upper.startsWith('FORGE_')) continue;
    if (SAFE_ENV.has(upper) || allowSet.has(upper)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}
