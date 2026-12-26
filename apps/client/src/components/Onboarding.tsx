import React, { useRef, useState } from 'react';
import type { Mission, Project, ProviderInfo } from '@forge/protocol';
import { Check, FolderGit2 } from 'lucide-react';
import { api, ApiError, type OnboardingRole, type OnboardingStatus, type OnboardingStep } from '../lib/api.ts';
import { FormError, Wordmark } from './AuthGate.tsx';
import { EMPTY_MISSION, EXAMPLE_MISSION, MissionFields, ProjectFields, splitCriteria } from './Modals.tsx';
import { Badge, Button, Field, cx } from './ui.tsx';

const STEPS: Array<{ id: OnboardingStep; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'preferences', label: 'Preferences' },
  { id: 'connect-project', label: 'Project' },
  { id: 'first-mission', label: 'First mission' },
];

const ROLES: Array<{ id: OnboardingRole; label: string; body: string }> = [
  { id: 'solo-builder', label: 'Solo builder', body: 'I run agents on my own projects.' },
  { id: 'team-lead', label: 'Team lead', body: 'I plan work and share the room.' },
  { id: 'reviewer', label: 'Reviewer', body: 'I read diffs and decide what merges.' },
  { id: 'evaluator', label: 'Evaluator', body: 'I am trying FORGE out.' },
];

const MIN_PASSWORD = 10;

interface OnboardingProps {
  status: OnboardingStatus;
  providers: ProviderInfo[];
  projects: Project[];
  activeProject: Project | null;
  onStatus: (status: OnboardingStatus) => void;
  onProject: (project: Project) => void;
  onMission: (mission: Mission, taskCount: number) => void;
  /** An account already exists (409): send the user to login instead. */
  onAccountExists: (email: string) => void;
  /** Optional bypass so owner-token users can jump straight into Mission Control without creating a password. */
  onSkip?: () => void;
}

export const Onboarding: React.FC<OnboardingProps> = (props) => {
  const { status, onStatus } = props;
  // Lets someone who skipped "connect project" go back to it from the mission step.
  const [revisit, setRevisit] = useState<OnboardingStep | null>(null);
  const step: OnboardingStep = status.needsSignup ? 'account' : revisit ?? status.onboarding.nextStep ?? 'first-mission';
  const index = STEPS.findIndex((s) => s.id === step);

  const update = async (body: Parameters<typeof api.updateOnboarding>[0]) => {
    const next = await api.updateOnboarding(body);
    setRevisit(null);
    onStatus(next);
  };

  return (
    <main className="flex h-full overflow-y-auto p-6">
      <div className="m-auto w-full max-w-lg py-4">
        <Wordmark />

        <ol className="mt-7 grid grid-cols-4 gap-2" aria-label="Setup progress">
          {STEPS.map((s, i) => {
            const done = status.onboarding.completedSteps.includes(s.id);
            const current = s.id === step;
            return (
              <li
                key={s.id}
                aria-current={current ? 'step' : undefined}
                className={cx(
                  'border-t-2 pt-2 text-[11.5px]',
                  current ? 'border-fg text-fg' : done ? 'border-ok text-fg-subtle' : 'border-line-strong text-fg-subtle',
                )}
              >
                <span className="flex items-center gap-1">
                  {done && !current && <Check className="h-3 w-3 shrink-0 text-ok" aria-label="Completed" />}
                  <span className={cx('truncate', !current && 'max-sm:sr-only')}>{s.label}</span>
                </span>
              </li>
            );
          })}
        </ol>
        <p className="sr-only" aria-live="polite">
          Step {index + 1} of {STEPS.length}: {STEPS[index]!.label}
        </p>

        <div className="mt-7">
          {step === 'account' && (
            <SignupStep
              onStatus={onStatus}
              onAccountExists={props.onAccountExists}
              onSkip={props.onSkip}
            />
          )}
          {step === 'preferences' && <PreferencesStep status={status} providers={props.providers} update={update} />}
          {step === 'connect-project' && <ProjectStep projects={props.projects} onProject={props.onProject} update={update} />}
          {step === 'first-mission' && (
            <MissionStep
              project={props.activeProject}
              onMission={props.onMission}
              onConnectProject={() => setRevisit('connect-project')}
              update={update}
            />
          )}
        </div>
      </div>
    </main>
  );
};

type Update = (body: Parameters<typeof api.updateOnboarding>[0]) => Promise<void>;

/** Shared chrome: heading, error, and a footer with Skip on the left and the primary action on the right. */
const StepForm: React.FC<{
  title: string;
  body: React.ReactNode;
  submitLabel: string;
  canSubmit: boolean;
  onSubmit: () => Promise<void>;
  onSkip?: () => Promise<void>;
  extra?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, body, submitLabel, canSubmit, onSubmit, onSkip, extra, children }) => {
  const [busy, setBusy] = useState<'submit' | 'skip' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (kind: 'submit' | 'skip', fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) void run('submit', onSubmit);
      }}
    >
      <h1 className="text-[20px] font-semibold tracking-tight text-fg">{title}</h1>
      <p className="mt-1.5 text-[13px] leading-relaxed text-fg-subtle">{body}</p>
      <div className="mt-6 space-y-4">{children}</div>
      {error && (
        <div className="mt-4">
          <FormError>{error}</FormError>
        </div>
      )}
      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-line pt-4">
        {onSkip && (
          <Button variant="ghost" className="-ml-3" busy={busy === 'skip'} disabled={busy !== null} onClick={() => run('skip', onSkip)}>
            Skip for now
          </Button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {extra}
          <Button type="submit" variant="primary" busy={busy === 'submit'} disabled={!canSubmit || busy !== null}>
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
};

/* ---------------------------------------------------------------- */

const SignupStep: React.FC<Pick<OnboardingProps, 'onStatus' | 'onAccountExists' | 'onSkip'>> = ({ onStatus, onAccountExists, onSkip }) => {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [touched, setTouched] = useState({ password: false, confirm: false });

  const tooShort = password.length < MIN_PASSWORD;
  const mismatch = confirmPassword !== password;

  return (
    <StepForm
      title="Create your account"
      body="It lives on this machine only. Next time you can log in with your email instead of the token link."
      submitLabel="Create account"
      canSubmit={Boolean(name.trim() && email.trim()) && !tooShort && !mismatch}
      onSkip={onSkip ? async () => { onSkip(); } : undefined}
      onSubmit={async () => {
        try {
          onStatus(await api.signup({ name: name.trim(), email: email.trim(), password, confirmPassword }));
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) onAccountExists(email.trim());
          else throw err;
        }
      }}
    >
      <Field label="Name">
        {(id) => (
          <input id={id} className="field" autoComplete="name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
        )}
      </Field>
      <Field label="Email">
        {(id) => (
          <input id={id} type="email" className="field" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        )}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Password"
          hint={`At least ${MIN_PASSWORD} characters.`}
          error={touched.password && tooShort ? `Use at least ${MIN_PASSWORD} characters.` : null}
        >
          {(id) => (
            <input
              id={id}
              type="password"
              className="field"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, password: password.length > 0 }))}
              required
            />
          )}
        </Field>
        <Field label="Confirm password" error={touched.confirm && mismatch ? 'Passwords do not match.' : null}>
          {(id) => (
            <input
              id={id}
              type="password"
              className="field"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, confirm: confirmPassword.length > 0 }))}
              required
            />
          )}
        </Field>
      </div>
    </StepForm>
  );
};

const PreferencesStep: React.FC<{ status: OnboardingStatus; providers: ProviderInfo[]; update: Update }> = ({ status, providers, update }) => {
  const saved = status.onboarding.preferences;
  const [role, setRole] = useState<OnboardingRole | null>(saved.role);
  // Until the user changes something, follow what is installed on this machine.
  const [picked, setPicked] = useState<string[] | null>(saved.providers.length ? saved.providers : null);
  const selected = picked ?? providers.filter((p) => p.installed).map((p) => p.id);

  return (
    <StepForm
      title="How will you use FORGE?"
      body="Tell us your role and the agents you plan to work with."
      submitLabel="Continue"
      canSubmit
      onSubmit={() => update({ completeStep: 'preferences', preferences: { role, providers: selected } })}
      onSkip={() => update({ skipStep: 'preferences' })}
    >
      <fieldset>
        <legend className="mb-1.5 text-[12px] font-medium text-fg-muted">Your role</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {ROLES.map((r) => (
            <label
              key={r.id}
              className={cx(
                'flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors',
                role === r.id ? 'border-fg-subtle bg-raised' : 'border-line-strong bg-surface hover:bg-raised',
              )}
            >
              <input type="radio" name="role" className="mt-0.5 accent-[#f0f0f3]" checked={role === r.id} onChange={() => setRole(r.id)} />
              <span>
                <span className="block text-[13px] font-medium text-fg">{r.label}</span>
                <span className="mt-0.5 block text-[12px] text-fg-subtle">{r.body}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {providers.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-[12px] font-medium text-fg-muted">Agents</legend>
          <div className="divide-y divide-line rounded-lg border border-line-strong bg-surface">
            {providers.map((p) => (
              <label key={p.id} className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[12.5px] hover:bg-raised">
                <input
                  type="checkbox"
                  className="accent-[#f0f0f3]"
                  checked={selected.includes(p.id)}
                  onChange={(e) => setPicked(e.target.checked ? [...selected, p.id] : selected.filter((id) => id !== p.id))}
                />
                <span className="flex-1 text-fg">{p.name}</span>
                <Badge tone={p.installed ? 'ok' : 'faint'}>{p.installed ? 'Installed' : 'Not installed'}</Badge>
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </StepForm>
  );
};

const ProjectStep: React.FC<{ projects: Project[]; onProject: (p: Project) => void; update: Update }> = ({ projects, onProject, update }) => {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [existingId, setExistingId] = useState<string | null>(null);
  const existing = path.trim() ? null : projects.find((p) => p.id === existingId) ?? null;

  return (
    <StepForm
      title="Connect a project"
      body="Point FORGE at a Git repository on this machine. Agents work in separate worktrees, so your branch stays as it is until you merge."
      submitLabel="Connect project"
      canSubmit={Boolean(path.trim() || existing)}
      onSubmit={async () => {
        const project = existing ?? (await api.addProject({ rootPath: path.trim(), name: name.trim() || undefined }));
        onProject(project);
        await update({ completeStep: 'connect-project' });
      }}
      onSkip={() => update({ skipStep: 'connect-project' })}
    >
      {projects.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-[12px] font-medium text-fg-muted">Already open on this host</legend>
          <div className="divide-y divide-line rounded-lg border border-line-strong bg-surface">
            {projects.map((p) => (
              <label key={p.id} className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[12.5px] hover:bg-raised">
                <input
                  type="radio"
                  name="existing-project"
                  className="accent-[#f0f0f3]"
                  checked={existing?.id === p.id}
                  onChange={() => {
                    setExistingId(p.id);
                    setPath('');
                  }}
                />
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-fg-faint" />
                <span className="text-fg">{p.name}</span>
                <span className="min-w-0 flex-1 truncate mono text-[11px] text-fg-faint">{p.rootPath}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <ProjectFields path={path} name={name} onPath={setPath} onName={setName} />
    </StepForm>
  );
};

const MissionStep: React.FC<{
  project: Project | null;
  onMission: (mission: Mission, taskCount: number) => void;
  onConnectProject: () => void;
  update: Update;
}> = ({ project, onMission, onConnectProject, update }) => {
  const [draft, setDraft] = useState(EMPTY_MISSION);
  // If saving progress fails after the mission was created, a retry must not create a second one.
  const created = useRef<{ mission: Mission; count: number } | null>(null);
  const skip = () => update({ skipStep: 'first-mission' });

  if (!project) {
    return (
      <StepForm
        title="Start your first mission"
        body="A mission needs a repository to work in. Connect one now, or skip and do it later from the sidebar."
        submitLabel="Connect a project"
        canSubmit
        onSubmit={async () => onConnectProject()}
        onSkip={skip}
      >
        {null}
      </StepForm>
    );
  }

  return (
    <StepForm
      title="Start your first mission"
      body={
        <>
          Describe what you want done in <span className="text-fg-muted">{project.name}</span>. FORGE proposes a plan, and nothing runs until you approve it.
        </>
      }
      submitLabel="Propose plan"
      canSubmit={Boolean(draft.title.trim() && draft.objective.trim())}
      onSubmit={async () => {
        if (!created.current) {
          const res = await api.createMission({
            projectId: project.id,
            title: draft.title.trim(),
            objective: draft.objective.trim(),
            acceptanceCriteria: splitCriteria(draft.criteria),
            maxConcurrent: 2,
            autoPropose: true,
            useSimulator: draft.simulator,
          });
          created.current = { mission: res.mission, count: res.tasks.length };
        }
        await update({ completeStep: 'first-mission' });
        onMission(created.current.mission, created.current.count);
      }}
      onSkip={skip}
      extra={
        <Button variant="secondary" onClick={() => setDraft(EXAMPLE_MISSION)}>
          Use demo example
        </Button>
      }
    >
      <MissionFields value={draft} onChange={setDraft} />
    </StepForm>
  );
};
