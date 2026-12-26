import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Signup + onboarding for the local-first FORGE host (Dev 4 — security).
 *
 * Model: FORGE already boots with a single owner bearer token printed by the
 * host. Signup lets that owner create a named local account (name / email /
 * password) exactly once, then walk a short onboarding checklist. Afterwards
 * email + password can be exchanged for the owner token via login, so the
 * token URL is no longer the only way in.
 *
 * Security notes:
 * - Signup requires the owner token (enforced by the route), so a stranger on
 *   the LAN cannot claim the first account before the owner does.
 * - Passwords are stored only as scrypt hashes with per-account salts.
 * - Login failures are generic and rate-limited; unknown emails run the same
 *   scrypt work against a dummy hash to avoid an account-enumeration oracle.
 * - State is a single JSON file written atomically with mode 0600.
 */

export const ONBOARDING_STEPS = [
  'account',
  'preferences',
  'connect-project',
  'first-mission',
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const ONBOARDING_ROLES = ['solo-builder', 'team-lead', 'reviewer', 'evaluator'] as const;
export type OnboardingRole = (typeof ONBOARDING_ROLES)[number];

export interface PublicAccount {
  id: string;
  name: string;
  email: string;
  createdAt: number;
}

export const EXPERIENCE_LEVELS = ['new', 'intermediate', 'advanced'] as const;
export const ONBOARDING_GOALS = ['ship-faster','review-quality','learn','team-coordination','automate','evaluate'] as const;
export const AUTONOMY_LEVELS = ['ask-first','balanced','fast'] as const;
export const REVIEW_STRICTNESS = ['light','standard','strict'] as const;
export const VERBOSITY_LEVELS = ['brief','balanced','detailed'] as const;
export const DENSITIES = ['comfortable','compact'] as const;
export const NOTIFICATION_LEVELS = ['all','needs-you','off'] as const;

export interface OnboardingPreferences {
  role: OnboardingRole | null;
  /** Provider ids the user plans to use, e.g. ["claude", "simulator"]. Free-form ids, validated for shape only. */
  providers: string[];
  experience: (typeof EXPERIENCE_LEVELS)[number] | null;
  goals: Array<(typeof ONBOARDING_GOALS)[number]>;
  stack: string[];
  autonomy: (typeof AUTONOMY_LEVELS)[number];
  reviewStrictness: (typeof REVIEW_STRICTNESS)[number];
  verbosity: (typeof VERBOSITY_LEVELS)[number];
  density: (typeof DENSITIES)[number];
  reduceMotion: boolean;
  notifications: (typeof NOTIFICATION_LEVELS)[number];
  /** Explicit opt-ins only. Both default false; nothing is shared by default. */
  privacy: { shareUsageStats: boolean; agentMemory: boolean };
}
export function defaultPreferences(): OnboardingPreferences {
  return { role:null, providers:[], experience:null, goals:[], stack:[], autonomy:'balanced',
    reviewStrictness:'standard', verbosity:'balanced',
    density:'comfortable', reduceMotion:false, notifications:'needs-you',
    privacy:{ shareUsageStats:false, agentMemory:false } };
}

const STACK_ID_RE = /^[a-z0-9][a-z0-9+#.-]{0,29}$/;

/**
 * Coerce stored preferences (older app versions, hand-edited or partially
 * corrupt files) into a valid profile: known fields only, enum/list/boolean
 * values re-validated, anything unrecognized falls back to the default.
 * In particular a non-boolean privacy value must never read as an opt-in,
 * and legacy theme fields are dropped (themes live in the theme system).
 */
export function sanitizePreferences(raw: unknown): OnboardingPreferences {
  const prefs = defaultPreferences();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prefs;
  const r = raw as Record<string, unknown>;
  const pick = <T extends string>(key: string, allowed: readonly T[], nullable = false): T | null | undefined => {
    if (nullable && r[key] === null) return null;
    return typeof r[key] === 'string' && (allowed as readonly string[]).includes(r[key])
      ? (r[key] as T)
      : undefined;
  };
  const list = (key: string, max: number, re: RegExp): string[] | undefined =>
    Array.isArray(r[key])
      ? [...new Set(r[key].filter((x): x is string => typeof x === 'string' && re.test(x)))].slice(0, max)
      : undefined;

  prefs.role = pick('role', ONBOARDING_ROLES, true) ?? null;
  prefs.experience = pick('experience', EXPERIENCE_LEVELS, true) ?? null;
  prefs.autonomy = pick('autonomy', AUTONOMY_LEVELS) ?? prefs.autonomy;
  prefs.reviewStrictness = pick('reviewStrictness', REVIEW_STRICTNESS) ?? prefs.reviewStrictness;
  prefs.verbosity = pick('verbosity', VERBOSITY_LEVELS) ?? prefs.verbosity;
  prefs.density = pick('density', DENSITIES) ?? prefs.density;
  prefs.notifications = pick('notifications', NOTIFICATION_LEVELS) ?? prefs.notifications;
  prefs.providers = list('providers', 12, PROVIDER_ID_RE) ?? prefs.providers;
  prefs.goals = (list('goals', ONBOARDING_GOALS.length, new RegExp(`^(${ONBOARDING_GOALS.join('|')})$`)) ?? prefs.goals) as OnboardingPreferences['goals'];
  prefs.stack = list('stack', 12, STACK_ID_RE) ?? prefs.stack;
  if (typeof r.reduceMotion === 'boolean') prefs.reduceMotion = r.reduceMotion;
  const privacy = r.privacy;
  if (privacy && typeof privacy === 'object' && !Array.isArray(privacy)) {
    const p = privacy as Record<string, unknown>;
    if (typeof p.shareUsageStats === 'boolean') prefs.privacy.shareUsageStats = p.shareUsageStats;
    if (typeof p.agentMemory === 'boolean') prefs.privacy.agentMemory = p.agentMemory;
  }
  return prefs;
}

export interface OnboardingState {
  completedSteps: OnboardingStep[];
  skippedSteps: OnboardingStep[];
  preferences: OnboardingPreferences;
  completedAt: number | null;
}

export interface OnboardingStatus {
  needsSignup: boolean;
  account: PublicAccount | null;
  onboarding: OnboardingState & { nextStep: OnboardingStep | null };
}

interface StoredAccount extends PublicAccount {
  passwordHash: string; // "scrypt:<saltHex>:<hashHex>"
}

interface StoredState {
  account: StoredAccount | null;
  onboarding: OnboardingState;
}

export class OnboardingError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCRYPT_KEYLEN = 64;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_MAX_IP_FAILURES = 15;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
// Precomputed-shape dummy so unknown-email logins cost the same scrypt work.
const DUMMY_HASH = `scrypt:${'00'.repeat(16)}:${'00'.repeat(SCRYPT_KEYLEN)}`;

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) return false;
  const actual = scryptSync(password, salt, SCRYPT_KEYLEN);
  return timingSafeEqual(actual, expected);
}

function emptyState(): StoredState {
  return {
    account: null,
    onboarding: {
      completedSteps: [],
      skippedSteps: [],
      preferences: defaultPreferences(),
      completedAt: null,
    },
  };
}

export interface SignupInput {
  name?: unknown;
  email?: unknown;
  password?: unknown;
  confirmPassword?: unknown;
}

export interface OnboardingUpdateInput {
  completeStep?: unknown;
  skipStep?: unknown;
  preferences?: Record<string, unknown>;
}

export class OnboardingStore {
  private state: StoredState;
  private loginFailures = new Map<string, number[]>();
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = this.load();
  }

  private load(): StoredState {
    if (!existsSync(this.filePath)) return emptyState();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredState>;
      const base = emptyState();
      const ob = parsed.onboarding ?? base.onboarding;
      const steps = (value: unknown): OnboardingStep[] =>
        Array.isArray(value)
          ? [...new Set(value.filter((s): s is OnboardingStep =>
              (ONBOARDING_STEPS as readonly unknown[]).includes(s)))]
          : [];
      return {
        account: parsed.account ?? null,
        onboarding: {
          completedSteps: steps(ob.completedSteps),
          skippedSteps: steps(ob.skippedSteps),
          preferences: sanitizePreferences(ob.preferences),
          completedAt: typeof ob.completedAt === 'number' ? ob.completedAt : null,
        },
      };
    } catch {
      // Corrupt state must not lock the owner out of their own host; start
      // fresh rather than crash. The owner token still gates signup.
      return emptyState();
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  status(): OnboardingStatus {
    const { account, onboarding } = this.state;
    const done = new Set([...onboarding.completedSteps, ...onboarding.skippedSteps]);
    const nextStep = ONBOARDING_STEPS.find((s) => !done.has(s)) ?? null;
    return {
      needsSignup: account === null,
      account: account
        ? { id: account.id, name: account.name, email: account.email, createdAt: account.createdAt }
        : null,
      onboarding: { ...structuredClone(onboarding), nextStep },
    };
  }

  signup(input: SignupInput): OnboardingStatus {
    if (this.state.account) {
      throw new OnboardingError(409, 'An account already exists on this FORGE host. Log in instead.');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const password = typeof input.password === 'string' ? input.password : '';
    const confirm = typeof input.confirmPassword === 'string' ? input.confirmPassword : '';

    if (name.length < 2 || name.length > 80) {
      throw new OnboardingError(400, 'Name must be between 2 and 80 characters.');
    }
    if (!EMAIL_RE.test(email) || email.length > 254) {
      throw new OnboardingError(400, 'Enter a valid email address.');
    }
    if (password.length < 10 || password.length > 200) {
      throw new OnboardingError(400, 'Password must be at least 10 characters.');
    }
    if (confirm !== password) {
      throw new OnboardingError(400, 'Password confirmation does not match.');
    }

    this.state.account = {
      id: `acct_${randomBytes(8).toString('hex')}`,
      name,
      email,
      createdAt: Date.now(),
      passwordHash: hashPassword(password),
    };
    this.state.onboarding.completedSteps = ['account'];
    this.save();
    return this.status();
  }

  private pruneLoginFailures(now: number): void {
    for (const [k, timestamps] of this.loginFailures) {
      const fresh = timestamps.filter((t) => now - t < LOGIN_WINDOW_MS);
      if (fresh.length === 0) this.loginFailures.delete(k);
      else if (fresh.length !== timestamps.length) this.loginFailures.set(k, fresh);
    }
  }

  /** Returns the public account on success; throws generic 401 / 429 otherwise. */
  login(emailInput: unknown, passwordInput: unknown, rateKey: string): PublicAccount {
    const email = typeof emailInput === 'string' ? emailInput.trim().toLowerCase() : '';
    const password = typeof passwordInput === 'string' ? passwordInput : '';
    const now = Date.now();
    this.pruneLoginFailures(now);

    const key = `${rateKey}:${email}`;
    const ipKey = `ip:${rateKey}`;
    const failures = this.loginFailures.get(key) ?? [];
    const ipFailures = this.loginFailures.get(ipKey) ?? [];
    if (failures.length >= LOGIN_MAX_FAILURES || ipFailures.length >= LOGIN_MAX_IP_FAILURES) {
      throw new OnboardingError(429, 'Too many failed login attempts. Try again in a few minutes.');
    }

    const account = this.state.account;
    const matches =
      account !== null && account.email === email
        ? verifyPassword(password, account.passwordHash)
        : verifyPassword(password, DUMMY_HASH) && false;

    if (!matches || !account) {
      failures.push(now);
      ipFailures.push(now);
      this.loginFailures.set(key, failures);
      this.loginFailures.set(ipKey, ipFailures);
      throw new OnboardingError(401, 'Invalid email or password.');
    }
    this.loginFailures.delete(key);
    return { id: account.id, name: account.name, email: account.email, createdAt: account.createdAt };
  }

  update(input: OnboardingUpdateInput): OnboardingStatus {
    if (!this.state.account) {
      throw new OnboardingError(409, 'Create your account before continuing onboarding.');
    }
    const ob = this.state.onboarding;

    // Validate into a clone first: a rejected update must not half-apply.
    let nextPreferences: OnboardingPreferences | null = null;
    if (input.preferences !== undefined) {
      if (typeof input.preferences !== 'object' || input.preferences === null || Array.isArray(input.preferences)) {
        throw new OnboardingError(400, 'Preferences must be an object.');
      }
      const raw = input.preferences as Record<string, unknown>;
      const next = structuredClone(ob.preferences);
      const enumField = (key: string, allowed: readonly string[], nullable = false) => {
        if (raw[key] === undefined) return;
        if (nullable && raw[key] === null) { (next as unknown as Record<string, unknown>)[key] = null; return; }
        if (typeof raw[key] !== 'string' || !allowed.includes(raw[key])) {
          throw new OnboardingError(400, `${key[0]!.toUpperCase()}${key.slice(1)} must be one of: ${allowed.join(', ')}.`);
        }
        (next as unknown as Record<string, unknown>)[key] = raw[key];
      };
      const listField = (key: string, max: number, re: RegExp, label: string) => {
        if (raw[key] === undefined) return;
        const v = raw[key];
        if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !re.test(x))) {
          throw new OnboardingError(400, `${label} must be a list of up to ${max} entries.`);
        }
        (next as unknown as Record<string, unknown>)[key] = [...new Set(v as string[])];
      };
      const boolField = (key: 'reduceMotion') => {
        if (raw[key] === undefined) return;
        if (typeof raw[key] !== 'boolean') throw new OnboardingError(400, `${key} must be true or false.`);
        next[key] = raw[key];
      };
      enumField('role', ONBOARDING_ROLES, true);
      enumField('experience', EXPERIENCE_LEVELS, true);
      enumField('autonomy', AUTONOMY_LEVELS);
      enumField('reviewStrictness', REVIEW_STRICTNESS);
      enumField('verbosity', VERBOSITY_LEVELS);
      enumField('density', DENSITIES);
      enumField('notifications', NOTIFICATION_LEVELS);
      listField('providers', 12, PROVIDER_ID_RE, 'Provider ids');
      listField('goals', ONBOARDING_GOALS.length, new RegExp(`^(${ONBOARDING_GOALS.join('|')})$`), 'Goals');
      listField('stack', 12, STACK_ID_RE, 'Stack');
      boolField('reduceMotion');
      if (raw.privacy !== undefined) {
        const pr = raw.privacy as Record<string, unknown>;
        if (!pr || typeof pr !== 'object' || Array.isArray(pr) ||
            ['shareUsageStats','agentMemory'].some((k) => pr[k] !== undefined && typeof pr[k] !== 'boolean')) {
          throw new OnboardingError(400, 'Privacy choices must be true or false.');
        }
        next.privacy = { shareUsageStats: pr.shareUsageStats ?? next.privacy.shareUsageStats,
                         agentMemory: pr.agentMemory ?? next.privacy.agentMemory } as OnboardingPreferences['privacy'];
      }
      nextPreferences = next;
    }
    // Validate steps before mutating anything.
    for (const [rawStep, verb] of [[input.completeStep,'completed manually'],[input.skipStep,'skipped']] as const) {
      if (rawStep === undefined) continue;
      if (!(ONBOARDING_STEPS as readonly unknown[]).includes(rawStep)) {
        throw new OnboardingError(400, `Unknown onboarding step. Valid steps: ${ONBOARDING_STEPS.join(', ')}.`);
      }
      if (rawStep === 'account') throw new OnboardingError(400, `The account step is completed by signup and cannot be ${verb}.`);
    }
    if (nextPreferences) ob.preferences = nextPreferences;

    const applyStep = (raw: unknown, list: OnboardingStep[], verb: string) => {
      if (raw === undefined) return;
      if (!(ONBOARDING_STEPS as readonly unknown[]).includes(raw)) {
        throw new OnboardingError(400, `Unknown onboarding step. Valid steps: ${ONBOARDING_STEPS.join(', ')}.`);
      }
      const step = raw as OnboardingStep;
      if (step === 'account') {
        throw new OnboardingError(400, `The account step is completed by signup and cannot be ${verb}.`);
      }
      if (!list.includes(step)) list.push(step);
      // A step is either completed or skipped, never both.
      const other = list === ob.completedSteps ? ob.skippedSteps : ob.completedSteps;
      const idx = other.indexOf(step);
      if (idx >= 0) other.splice(idx, 1);
    };
    applyStep(input.completeStep, ob.completedSteps, 'completed manually');
    applyStep(input.skipStep, ob.skippedSteps, 'skipped');

    const done = new Set([...ob.completedSteps, ...ob.skippedSteps]);
    ob.completedAt = ONBOARDING_STEPS.every((s) => done.has(s)) ? (ob.completedAt ?? Date.now()) : null;
    this.save();
    return this.status();
  }
}
