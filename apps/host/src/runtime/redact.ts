// Keeps credentials and host secrets out of logs, databases, and agent environments.

const SECRET_FLAG = /(key|token|secret|passw(or)?d|passwd|auth|credential|bearer)/i;
const REDACTED = '[redacted]';

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{20,}/,
  /ghp_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /xox[baprs]-[A-Za-z0-9-]{20,}/,
  /fa_[A-Za-z0-9_-]{24,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
];

function looksLikeSecret(value: string): boolean {
  if (value.length < 24 || /[\s\\/]/.test(value)) return false;
  if (!/^[A-Za-z0-9_\-+=.:~]+$/.test(value)) return false;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

export function redactText(text: string, extraLiterals: readonly string[] = []): string {
  let out = text;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(new RegExp(pat.source, 'g'), REDACTED);
  }
  for (const literal of extraLiterals) {
    if (literal && literal.length >= 8) {
      out = out.split(literal).join(REDACTED);
    }
  }
  return out;
}

export function findSecretPatterns(text: string): string[] {
  const hits: string[] = [];
  for (const pat of SECRET_PATTERNS) {
    if (pat.test(text)) hits.push(pat.source.slice(0, 32));
  }
  return hits;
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
  options: AgentEnvOptions | boolean = {},
): Record<string, string> {
  const allowSet = new Set(
    typeof options === 'object' && options?.allowKeys
      ? options.allowKeys.map((k) => k.toUpperCase())
      : [],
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
