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

export interface OnboardingPreferences {
  role: OnboardingRole | null;
  /** Provider ids the user plans to use, e.g. ["claude", "simulator"]. Free-form ids, validated for shape only. */
  providers: string[];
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
      preferences: { role: null, providers: [] },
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
  preferences?: { role?: unknown; providers?: unknown };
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
      return {
        account: parsed.account ?? null,
        onboarding: { ...base.onboarding, ...(parsed.onboarding ?? {}) },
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

    if (input.preferences !== undefined) {
      const { role, providers } = input.preferences;
      if (role !== undefined) {
        if (role !== null && !(ONBOARDING_ROLES as readonly unknown[]).includes(role)) {
          throw new OnboardingError(400, `Role must be one of: ${ONBOARDING_ROLES.join(', ')}.`);
        }
        ob.preferences.role = role as OnboardingRole | null;
      }
      if (providers !== undefined) {
        if (
          !Array.isArray(providers) ||
          providers.length > 12 ||
          providers.some((p) => typeof p !== 'string' || !PROVIDER_ID_RE.test(p))
        ) {
          throw new OnboardingError(400, 'Providers must be a list of up to 12 provider ids.');
        }
        ob.preferences.providers = [...new Set(providers as string[])];
      }
    }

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
