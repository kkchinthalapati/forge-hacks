import React, { useEffect, useId, useRef, useState } from 'react';
import { Bot, FlaskConical, ShieldAlert, X } from 'lucide-react';
import type { ParticipantKind, ParticipantStatus, ProviderInfo, RoomRole } from '@forge/protocol';
import { initials } from '../lib/mentions.ts';
import { participantStatusTone, providerReadinessMeta, roleLabel, roleTone, toneClass, type StatusMeta, type Tone } from '../lib/status.ts';

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');
export { cx };

/* ---------- Button ---------- */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success' | 'needs';
type ButtonSize = 'sm' | 'md';

const variantClass: Record<ButtonVariant, string> = {
  primary: 'bg-brand text-on-brand hover:bg-brand-hover border border-transparent font-semibold',
  secondary: 'bg-raised text-fg border border-line-strong hover:bg-hover hover:border-line-hover',
  ghost: 'text-fg-muted border border-transparent hover:bg-hover hover:text-fg',
  danger: 'bg-bad/12 text-bad border border-bad/30 hover:bg-bad/20',
  success: 'bg-ok text-on-ok border border-transparent hover:bg-ok/85 font-semibold',
  needs: 'bg-needs text-on-needs border border-transparent hover:bg-needs/85 font-semibold',
};

const sizeClass: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-[12px] gap-1.5 rounded-md',
  md: 'h-8 px-3 text-[13px] gap-2 rounded-md',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: React.ReactNode;
  busy?: boolean;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  icon,
  busy,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    disabled={disabled || busy}
    className={cx(
      'inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45',
      variantClass[variant],
      sizeClass[size],
      className,
    )}
    {...rest}
  >
    {busy ? <Spinner /> : icon}
    {children}
  </button>
);

export const IconButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }> = ({
  label,
  className,
  children,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    aria-label={label}
    title={label}
    className={cx(
      'inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-hover hover:text-fg disabled:opacity-40',
      className,
    )}
    {...rest}
  >
    {children}
  </button>
);

export const Spinner: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={cx('h-3.5 w-3.5 animate-spin', className)} aria-hidden="true">
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
    <path d="M14 8a6 6 0 0 0-6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/**
 * Arrow-key support for tablists and radiogroups: the group is one Tab stop,
 * and Left/Right/Home/End move to and activate a sibling.
 */
export function onRovingKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"]'));
  const cur = items.indexOf(document.activeElement as HTMLElement);
  if (cur < 0) return;
  e.preventDefault();
  const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown';
  const next =
    e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (cur + (forward ? 1 : -1) + items.length) % items.length;
  items[next]!.focus();
  items[next]!.click();
}

/* ---------- Status ---------- */

export const Dot: React.FC<{ tone: Tone; live?: boolean; className?: string }> = ({ tone, live, className }) => (
  <span
    aria-hidden="true"
    className={cx('inline-block h-1.5 w-1.5 shrink-0 rounded-full', toneClass[tone].dot, live && 'animate-pulse-soft', className)}
  />
);

export const Badge: React.FC<{ tone?: Tone; children: React.ReactNode; className?: string; title?: string }> = ({
  tone = 'neutral',
  children,
  className,
  title,
}) => (
  <span
    title={title}
    className={cx(
      'inline-flex h-5 shrink-0 items-center gap-1.5 rounded border px-1.5 text-[11px] font-medium leading-none',
      toneClass[tone].badge,
      className,
    )}
  >
    {children}
  </span>
);

export const StatusBadge: React.FC<{ meta: StatusMeta; className?: string }> = ({ meta, className }) => (
  <Badge tone={meta.tone} className={className} title={meta.hint}>
    <Dot tone={meta.tone} live={meta.live} />
    {meta.label}
  </Badge>
);

export const RoleBadge: React.FC<{ role: RoomRole | 'agent'; className?: string }> = ({ role, className }) => (
  <Badge tone={roleTone(role)} className={cx('h-[18px] px-1 text-[10px] uppercase tracking-[0.04em]', className)}>
    {roleLabel(role)}
  </Badge>
);

export const SimulatorBadge: React.FC<{ className?: string; label?: string }> = ({ className, label = 'SIMULATED' }) => (
  <Badge
    tone="warn"
    className={cx('h-[18px] px-1.5 text-[10px] font-semibold uppercase tracking-[0.05em]', className)}
    title="Offline simulator provider — generates scripted demo changes, not real AI execution."
  >
    <FlaskConical className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
    {label}
  </Badge>
);

export const ReadinessBadge: React.FC<{ provider: ProviderInfo | undefined | null; className?: string }> = ({ provider, className }) => {
  const meta = providerReadinessMeta(provider);
  if (meta.isSimulator) return <SimulatorBadge className={className} />;
  return (
    <Badge tone={meta.tone} className={cx('h-[18px] px-1.5 text-[10px]', className)} title={meta.hint}>
      <Dot tone={meta.tone} />
      {meta.label}
    </Badge>
  );
};

export const WorktreeNotice: React.FC<{ className?: string }> = ({ className }) => (
  <p className={cx('flex items-start gap-2 rounded-md border border-line bg-surface/70 px-3 py-2 text-[11.5px] leading-relaxed text-fg-subtle', className)}>
    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-faint" aria-hidden="true" />
    <span>
      Isolation notice: Git worktrees isolate branches and working copies, not OS processes, network access, or external filesystem paths.
    </span>
  </p>
);

export const Count: React.FC<{ value: number; tone?: Tone }> = ({ value, tone = 'neutral' }) => (
  <span
    className={cx(
      'min-w-[18px] rounded px-1 text-center mono text-[10px] font-medium leading-[16px] tabular-nums',
      tone === 'neutral' ? 'bg-hover text-fg-muted' : toneClass[tone].badge,
    )}
  >
    {value}
  </span>
);

/* ---------- Participant Identity (Human circle vs AI rounded-square) ---------- */

export const ParticipantAvatar: React.FC<{
  name: string;
  kind: ParticipantKind;
  color?: string;
  status?: ParticipantStatus;
  size?: 'sm' | 'md';
  title?: string;
  className?: string;
}> = ({ name, kind, color = 'var(--color-run)', status, size = 'md', title, className }) => {
  const dim = size === 'sm' ? 'h-6 w-6 text-[10px]' : 'h-7 w-7 text-[10.5px]';
  const dotTone = status ? participantStatusTone(status) : null;
  const isLive = status === 'working' || status === 'waiting';

  return (
    <span
      title={title ?? name}
      className={cx(
        'relative inline-flex shrink-0 items-center justify-center font-semibold select-none',
        dim,
        kind === 'human'
          ? 'rounded-full text-white ring-1 ring-white/15'
          : 'rounded-md border border-line-strong bg-raised text-fg-muted',
        className,
      )}
      style={kind === 'human' ? { backgroundColor: color } : { borderColor: `color-mix(in oklab, ${color} 45%, transparent)` }}
    >
      {kind === 'human' ? (
        initials(name)
      ) : (
        <Bot className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} style={{ color }} />
      )}
      {dotTone && (
        <span
          aria-hidden="true"
          className={cx(
            'absolute -bottom-0.5 -right-0.5 h-2 w-2 translate-x-[2px] translate-y-[2px] rounded-full ring-[1.5px] ring-surface',
            toneClass[dotTone].dot,
            isLive && 'animate-pulse-soft',
          )}
        />
      )}
    </span>
  );
};

/* ---------- Switch ---------- */

export const Switch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}> = ({ checked, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={cx(
      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-45',
      checked ? 'border-ok/50 bg-ok/25' : 'border-line-strong bg-canvas',
    )}
  >
    <span
      className={cx(
        'inline-block h-3.5 w-3.5 rounded-full transition-transform',
        checked ? 'translate-x-[18px] bg-ok' : 'translate-x-[2px] bg-fg-subtle',
      )}
    />
  </button>
);

/* ---------- Layout ---------- */

export const Panel: React.FC<{
  title?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}> = ({ title, actions, children, className, bodyClassName }) => (
  <section className={cx('flex min-h-0 flex-col rounded-lg border border-line bg-surface', className)}>
    {(title || actions) && (
      <header className="flex min-h-10 shrink-0 items-center justify-between gap-3 border-b border-line px-3.5 py-2">
        <h3 className="flex min-w-0 items-center gap-2 text-[12px] font-medium text-fg-muted">{title}</h3>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </header>
    )}
    <div className={cx('min-h-0 flex-1', bodyClassName)}>{children}</div>
  </section>
);

export const PageHeader: React.FC<{ title: string; description?: React.ReactNode; actions?: React.ReactNode }> = ({
  title,
  description,
  actions,
}) => (
  <div className="flex flex-wrap items-end justify-between gap-3">
    <div className="min-w-0">
      <h2 className="headline text-[19px] leading-tight text-fg">{title}</h2>
      {description && <p className="mt-0.5 max-w-2xl text-[12.5px] leading-relaxed text-fg-subtle">{description}</p>}
    </div>
    {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
  </div>
);

export const EmptyState: React.FC<{
  icon?: React.ReactNode;
  title: string;
  body?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}> = ({ icon, title, body, action, className }) => (
  <div className={cx('flex flex-col items-center justify-center rounded-lg border border-dashed border-line-strong px-6 py-12 text-center', className)}>
    {icon && <div className="mb-3 text-fg-faint">{icon}</div>}
    <p className="headline text-[16px] text-fg">{title}</p>
    {body && <p className="mt-1 max-w-sm text-[12.5px] leading-relaxed text-fg-subtle">{body}</p>}
    {action && <div className="mt-4">{action}</div>}
  </div>
);

export const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="rounded border border-line-strong bg-raised px-1 mono text-[10px] text-fg-subtle">{children}</kbd>
);

export const PathChip: React.FC<{ path: string; tone?: 'default' | 'bad' | 'needs' }> = ({ path, tone = 'default' }) => (
  <span
    className={cx(
      'inline-flex max-w-full items-center truncate rounded border px-1.5 py-px mono text-[11px]',
      tone === 'bad'
        ? 'border-bad/30 bg-bad/10 text-bad'
        : tone === 'needs'
          ? 'border-needs/35 bg-needs/10 text-needs'
          : 'border-line-strong bg-raised text-fg-muted',
    )}
    title={path}
  >
    {path}
  </span>
);

/* ---------- Forms ---------- */

export const Field: React.FC<{
  label: string;
  hint?: React.ReactNode;
  /** Shown in place of the hint. */
  error?: string | null;
  children: (id: string) => React.ReactNode;
  className?: string;
}> = ({ label, hint, error, children, className }) => {
  const id = useId();
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 block text-[12px] font-medium text-fg-muted">
        {label}
      </label>
      {children(id)}
      {error ? (
        <p role="alert" className="mt-1.5 text-[12px] leading-relaxed text-bad">
          {error}
        </p>
      ) : (
        hint && <p className="mt-1.5 text-[11.5px] leading-relaxed text-fg-faint">{hint}</p>
      )}
    </div>
  );
};

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onRovingKeyDown} className="inline-flex rounded-md border border-line-strong bg-canvas p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          onClick={() => onChange(o.value)}
          className={cx(
            'h-6 rounded px-2.5 text-[12px] transition-colors',
            value === o.value ? 'bg-hover text-fg' : 'text-fg-subtle hover:text-fg-muted',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ---------- Modal ---------- */

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

function focusables(root: Element | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
}

export const Modal: React.FC<{
  title: string;
  description?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: 'md' | 'lg' | 'xl';
  onSubmit?: (e: React.FormEvent) => void;
}> = ({ title, description, onClose, children, footer, width = 'md', onSubmit }) => {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();
  // Read during the first render: by the time effects run, an autoFocus field has already taken focus.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);

  useEffect(() => {
    const first = ref.current?.querySelector<HTMLElement>('[autofocus], input, textarea, select, button:not([aria-label="Close"])');
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      } else if (e.key === 'Tab') {
        // Keep focus inside the dialog, plus the Needs You banner, which stays on top of it.
        const stops = [...focusables(ref.current), ...focusables(document.querySelector('[data-needs-you]'))];
        if (!stops.length) return;
        e.preventDefault();
        const cur = stops.indexOf(document.activeElement as HTMLElement);
        const next = cur < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (cur + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
        stops[next]!.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      opener?.focus?.();
    };
  }, []);

  const Body = onSubmit ? 'form' : 'div';

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/65 px-4 pb-[6vh] pt-[calc(6vh+var(--needs-h,0px))]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cx(
          'relative w-full rounded-xl border border-line-strong bg-surface shadow-dialog',
          width === 'xl' ? 'max-w-3xl' : width === 'lg' ? 'max-w-2xl' : 'max-w-md',
        )}
      >
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]" aria-hidden="true">
          <div className="temper h-1" />
        </div>
        <Body onSubmit={onSubmit} className="relative flex flex-col">
          <div className="flex items-start justify-between gap-4 px-5 pt-5">
            <div>
              <h2 id={titleId} className="headline text-[17px] leading-tight text-fg">
                {title}
              </h2>
              {description && <p className="mt-1 text-[12.5px] leading-relaxed text-fg-subtle">{description}</p>}
            </div>
            <IconButton label="Close" onClick={onClose} className="-mr-1.5">
              <X className="h-4 w-4" />
            </IconButton>
          </div>
          <div className="space-y-4 px-5 py-4">{children}</div>
          {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
        </Body>
      </div>
    </div>
  );
};
