import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { OnboardingError, OnboardingStore } from '../src/verification/onboarding.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'forge-onboarding-'));
  temps.push(d);
  return d;
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const GOOD = {
  name: 'Ada Lovelace',
  email: 'Ada@Example.com',
  password: 'correct horse battery',
  confirmPassword: 'correct horse battery',
};

describe('OnboardingStore', () => {
  it('starts needing signup, then completes the account step on signup', () => {
    const store = new OnboardingStore(path.join(makeTempDir(), 'onboarding.json'));
    expect(store.status().needsSignup).toBe(true);
    expect(store.status().onboarding.nextStep).toBe('account');

    const status = store.signup(GOOD);
    expect(status.needsSignup).toBe(false);
    expect(status.account?.email).toBe('ada@example.com'); // normalized
    expect(status.onboarding.completedSteps).toEqual(['account']);
    expect(status.onboarding.nextStep).toBe('preferences');
    expect(JSON.stringify(status)).not.toContain('passwordHash');
    expect(JSON.stringify(status)).not.toContain('scrypt');
  });

  it('rejects invalid input and a second signup', () => {
    const store = new OnboardingStore(path.join(makeTempDir(), 'onboarding.json'));
    expect(() => store.signup({ ...GOOD, name: 'A' })).toThrowError(OnboardingError);
    expect(() => store.signup({ ...GOOD, email: 'not-an-email' })).toThrow(/valid email/);
    expect(() => store.signup({ ...GOOD, password: 'short', confirmPassword: 'short' })).toThrow(/at least 10/);
    expect(() => store.signup({ ...GOOD, confirmPassword: 'different password' })).toThrow(/does not match/);
    store.signup(GOOD);
    expect(() => store.signup(GOOD)).toThrow(/already exists/);
  });

  it('persists hashed-only state with 0600 and reloads it', () => {
    const file = path.join(makeTempDir(), 'nested', 'onboarding.json');
    new OnboardingStore(file).signup(GOOD);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(GOOD.password);
    expect(raw).toContain('scrypt:');
    // POSIX mode bits don't exist on Windows (stat reports 0o666); the
    // store still requests 0600, which NTFS ACLs simply don't model.
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const reloaded = new OnboardingStore(file);
    expect(reloaded.status().account?.name).toBe('Ada Lovelace');
    expect(reloaded.login('ada@example.com', GOOD.password, '127.0.0.1').email).toBe('ada@example.com');
  });

  it('login is generic on failure and rate-limited', () => {
    const store = new OnboardingStore(path.join(makeTempDir(), 'onboarding.json'));
    store.signup(GOOD);
    expect(() => store.login('ada@example.com', 'wrong password!', 'ip1')).toThrow(/Invalid email or password/);
    expect(() => store.login('nobody@example.com', GOOD.password, 'ip1')).toThrow(/Invalid email or password/);
    for (let i = 0; i < 5; i++) {
      expect(() => store.login('ada@example.com', 'wrong password!', 'ip2')).toThrow(OnboardingError);
    }
    expect(() => store.login('ada@example.com', GOOD.password, 'ip2')).toThrow(/Too many failed/);
    // A different rate key is unaffected.
    expect(store.login('ada@example.com', GOOD.password, 'ip3').name).toBe('Ada Lovelace');
  });

  it('walks onboarding steps, preferences, skip, and completion', () => {
    const store = new OnboardingStore(path.join(makeTempDir(), 'onboarding.json'));
    expect(() => store.update({ completeStep: 'preferences' })).toThrow(/Create your account/);
    store.signup(GOOD);

    let status = store.update({
      preferences: { role: 'team-lead', providers: ['claude', 'simulator', 'claude'] },
      completeStep: 'preferences',
    });
    expect(status.onboarding.preferences).toMatchObject({ role: 'team-lead', providers: ['claude', 'simulator'], privacy: { shareUsageStats: false, agentMemory: false } });
    expect(status.onboarding.nextStep).toBe('connect-project');

    expect(() => store.update({ preferences: { role: 'ceo' } })).toThrow(/Role must be/);
    expect(() => store.update({ preferences: { providers: ['../evil'] } })).toThrow(/Provider ids/);
    expect(() => store.update({ completeStep: 'nope' })).toThrow(/Unknown onboarding step/);
    expect(() => store.update({ skipStep: 'account' })).toThrow(/completed by signup/);

    status = store.update({ skipStep: 'connect-project' });
    expect(status.onboarding.nextStep).toBe('first-mission');
    expect(status.onboarding.completedAt).toBeNull();

    status = store.update({ completeStep: 'first-mission' });
    expect(status.onboarding.nextStep).toBeNull();
    expect(status.onboarding.completedAt).toBeGreaterThan(0);

    // Personalization: full profile round-trips; bad values reject atomically.
    status = store.update({ preferences: {
      experience: 'advanced', goals: ['ship-faster','ship-faster'], stack: ['typescript','rust'],
      autonomy: 'ask-first', reviewStrictness: 'strict', verbosity: 'brief',
      density: 'compact', reduceMotion: true, notifications: 'off',
      privacy: { agentMemory: true },
    }});
    expect(status.onboarding.preferences).toMatchObject({ experience:'advanced', goals:['ship-faster'],
      density:'compact', reduceMotion:true, privacy:{ shareUsageStats:false, agentMemory:true } });
    expect(() => store.update({ preferences: { goals:['world-domination'] } })).toThrow(/Goals/);
    expect(() => store.update({ preferences: { privacy:{ shareUsageStats:'yes' } } })).toThrow(/Privacy/);
    // Rejected updates above left the saved profile untouched.
    expect(store.status().onboarding.preferences).not.toHaveProperty('theme');
    expect(store.status().onboarding.preferences.density).toBe('compact');
    expect(store.status().onboarding.preferences.privacy.shareUsageStats).toBe(false);

    // Re-completing is idempotent; completing a skipped step moves it.
    status = store.update({ completeStep: 'connect-project' });
    expect(status.onboarding.skippedSteps).toEqual([]);
    expect(status.onboarding.completedSteps).toContain('connect-project');
  });

  it('rejects a combined update atomically when any part is invalid', () => {
    const store = new OnboardingStore(path.join(makeTempDir(), 'onboarding.json'));
    store.signup(GOOD);
    store.update({ preferences: { density: 'compact' } });

    // Valid preferences + invalid step: neither is applied.
    expect(() => store.update({
      preferences: { density: 'comfortable' },
      completeStep: 'nope',
    })).toThrow(/Unknown onboarding step/);
    expect(store.status().onboarding.preferences.density).toBe('compact');
    expect(store.status().onboarding.completedSteps).toEqual(['account']);

    // Invalid preferences + valid step: neither is applied.
    expect(() => store.update({
      preferences: { density: 'roomy' },
      completeStep: 'preferences',
    })).toThrow(/Density must be/);
    expect(store.status().onboarding.preferences.density).toBe('compact');
    expect(store.status().onboarding.completedSteps).toEqual(['account']);
    expect(store.status().onboarding.nextStep).toBe('preferences');
  });

  it('sanitizes legacy/corrupt stored preferences on load', () => {
    const file = path.join(makeTempDir(), 'onboarding.json');
    writeFileSync(file, JSON.stringify({
      account: null,
      onboarding: {
        completedSteps: ['account', 'bogus-step', 'account'],
        skippedSteps: 'not-a-list',
        completedAt: 'yesterday',
        preferences: {
          role: 'team-lead',
          providers: ['claude', '../evil', 'claude'],
          experience: 'guru',
          goals: ['learn', 'world-domination', 'learn'],
          stack: ['typescript', 'Not A Stack'],
          autonomy: 'yolo',
          density: 'compact',
          reduceMotion: 'yes',
          notifications: 'off',
          // Non-boolean privacy must never read as an opt-in.
          privacy: { shareUsageStats: 'yes', agentMemory: true, extra: true },
          theme: 'temper',
          customTheme: { accent: '#fff' },
          unknownField: 'drop me',
        },
      },
    }));
    const prefs = new OnboardingStore(file).status().onboarding;
    expect(prefs.completedSteps).toEqual(['account']);
    expect(prefs.skippedSteps).toEqual([]);
    expect(prefs.completedAt).toBeNull();
    expect(prefs.preferences).toEqual({
      role: 'team-lead',
      providers: ['claude'],
      experience: null,
      goals: ['learn'],
      stack: ['typescript'],
      autonomy: 'balanced',
      reviewStrictness: 'standard',
      verbosity: 'balanced',
      density: 'compact',
      reduceMotion: false,
      notifications: 'off',
      privacy: { shareUsageStats: false, agentMemory: true },
    });
  });
});

describe('Onboarding HTTP API', () => {
  it('gates signup behind the owner token and exchanges login for it', async () => {
    const data = makeTempDir();
    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const orch = new OrchestrationService({
      db, git, sessions: new SessionManager(), verifier: new VerificationEngine(git),
      binDir: ensureForgeShims(data), apiUrl: 'http://127.0.0.1:0', enableSimulator: true,
    });
    const ownerToken = 'owner-test-token-1234567890';
    const server = await createServer({
      orchestration: orch,
      ownerToken,
      clientDistDir: path.join(data, 'none'),
      onboarding: new OnboardingStore(path.join(data, 'onboarding.json')),
    });
    const auth = { authorization: `Bearer ${ownerToken}` };
    try {
      // No owner token -> cannot claim the first account or read status.
      expect((await server.inject({ method: 'GET', url: '/api/onboarding/status' })).statusCode).toBe(401);
      expect((await server.inject({ method: 'POST', url: '/api/onboarding/signup', payload: GOOD })).statusCode).toBe(401);

      const before = await server.inject({ method: 'GET', url: '/api/onboarding/status', headers: auth });
      expect(before.json().needsSignup).toBe(true);

      const created = await server.inject({ method: 'POST', url: '/api/onboarding/signup', headers: auth, payload: GOOD });
      expect(created.statusCode).toBe(201);
      expect(created.json().onboarding.nextStep).toBe('preferences');

      const duplicate = await server.inject({ method: 'POST', url: '/api/onboarding/signup', headers: auth, payload: GOOD });
      expect(duplicate.statusCode).toBe(409);

      const badLogin = await server.inject({
        method: 'POST', url: '/api/onboarding/login',
        payload: { email: GOOD.email, password: 'wrong password!' },
      });
      expect(badLogin.statusCode).toBe(401);
      expect(badLogin.json().token).toBeUndefined();

      const login = await server.inject({
        method: 'POST', url: '/api/onboarding/login',
        payload: { email: GOOD.email, password: GOOD.password },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json().token).toBe(ownerToken);
      expect(login.json().account.email).toBe('ada@example.com');

      const crossOrigin = await server.inject({
        method: 'POST', url: '/api/onboarding/login',
        headers: { origin: 'https://evil.example' },
        payload: { email: GOOD.email, password: GOOD.password },
      });
      expect(crossOrigin.statusCode).toBe(403);

      const patched = await server.inject({
        method: 'PATCH', url: '/api/onboarding', headers: auth,
        payload: { completeStep: 'preferences', preferences: { role: 'solo-builder', providers: ['simulator'] } },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().onboarding.nextStep).toBe('connect-project');
    } finally {
      await server.close();
      orch.close();
      db.close();
    }
  });
});
