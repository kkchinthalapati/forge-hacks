import React, { useRef, useState } from 'react';
import { Check, Download, Trash2, Upload } from 'lucide-react';
import { MAX_THEME_BYTES, themeVars, type Theme } from '../lib/theme.ts';
import { BUILT_IN_THEMES } from '../lib/themes.ts';
import { downloadTheme, importTheme, removeTheme, selectTheme, useThemes } from '../lib/themeStore.ts';
import { FormError } from './AuthGate.tsx';
import { Button, IconButton, Modal, cx } from './ui.tsx';

interface AppearanceModalProps {
  onClose: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const NOT_SAVED = 'This browser blocked storage, so the theme will reset when you reload.';

export const AppearanceModal: React.FC<AppearanceModalProps> = ({ onClose, notify }) => {
  const { active, custom } = useThemes();
  const [error, setError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState('');
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const choose = (theme: Theme) => {
    if (!selectTheme(theme)) notify('err', NOT_SAVED);
  };

  const runImport = (text: string, fallbackName?: string) => {
    try {
      const { theme, notes, replaced, saved } = importTheme(text, fallbackName);
      setError(null);
      setPasting(false);
      setPasted('');
      notify('ok', [`${replaced ? 'Updated' : 'Imported'} "${theme.name}".`, ...notes].join(' '));
      if (!saved) notify('err', NOT_SAVED);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_THEME_BYTES) {
      setError('That file is too big to be a theme (over 512 KB).');
      return;
    }
    try {
      runImport(await file.text(), file.name.replace(/(\.forge-theme)?\.jsonc?$/i, ''));
    } catch {
      setError('That file could not be read.');
    }
  };

  return (
    <Modal title="Appearance" description="Themes are saved in this browser. Teammates keep their own." onClose={onClose} width="xl">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void importFile(e.dataTransfer.files[0]);
        }}
        className={cx('space-y-5 rounded-lg', dragging && 'outline-2 outline-dashed outline-offset-8 outline-brand-light')}
      >
        <ThemeGrid label="Built-in themes" themes={BUILT_IN_THEMES} activeId={active.id} onChoose={choose} />
        {custom.length > 0 && (
          <ThemeGrid
            label="Your themes"
            themes={custom}
            activeId={active.id}
            onChoose={choose}
            onRemove={(theme) => {
              removeTheme(theme.id);
              notify('ok', `Removed "${theme.name}".`);
            }}
          />
        )}

        <section className="border-t border-line pt-4">
          <h3 className="text-[13px] font-semibold text-fg">Import a theme</h3>
          <p className="mt-1 max-w-prose text-[12.5px] leading-relaxed text-fg-subtle">
            Drop in a FORGE theme or a VS Code colour theme (.json). To make your own, download the current theme, edit the colours and import it again. Only
            canvas, fg and brand are required.
          </p>
          {error && (
            <div className="mt-3">
              <FormError>{error}</FormError>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="primary" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileRef.current?.click()}>
              Choose file
            </Button>
            <Button aria-expanded={pasting} onClick={() => setPasting((open) => !open)}>
              Paste JSON
            </Button>
            <Button icon={<Download className="h-3.5 w-3.5" />} onClick={() => downloadTheme(active)}>
              Download {active.name}
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,.jsonc,application/json"
              className="hidden"
              aria-label="Theme file"
              onChange={(e) => {
                void importFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
          {pasting && (
            <div className="mt-3 space-y-2">
              <textarea
                aria-label="Theme JSON"
                className="field mono min-h-[120px] resize-y text-[11.5px] leading-relaxed"
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder={'{ "name": "Mine", "colors": { "canvas": "#101820", "fg": "#f2f2f2", "brand": "#7fd1c7" } }'}
                spellCheck={false}
                autoFocus
              />
              <Button variant="primary" disabled={!pasted.trim()} onClick={() => runImport(pasted)}>
                Import
              </Button>
            </div>
          )}
        </section>
      </div>
    </Modal>
  );
};

const ThemeGrid: React.FC<{
  label: string;
  themes: readonly Theme[];
  activeId: string;
  onChoose: (theme: Theme) => void;
  onRemove?: (theme: Theme) => void;
}> = ({ label, themes, activeId, onChoose, onRemove }) => (
  <section>
    <h3 className="mb-2.5 text-[13px] font-semibold text-fg">{label}</h3>
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {themes.map((theme) => {
        const selected = theme.id === activeId;
        return (
          <li key={theme.id} className="group relative min-w-0">
            <button type="button" aria-pressed={selected} onClick={() => onChoose(theme)} title={theme.description} className="w-full rounded-lg text-left">
              <ThemePreview theme={theme} selected={selected} />
              <span className="mt-1.5 flex items-center gap-1.5 text-[12.5px] font-medium text-fg">
                <span className="truncate">{theme.name}</span>
                {selected && <Check className="h-3.5 w-3.5 shrink-0 text-brand-light" aria-hidden="true" />}
              </span>
            </button>
            {onRemove && (
              <IconButton label={`Remove ${theme.name}`} className="absolute -bottom-1 right-0 h-6 w-6" onClick={() => onRemove(theme)}>
                <Trash2 className="h-3.5 w-3.5" />
              </IconButton>
            )}
          </li>
        );
      })}
    </ul>
  </section>
);

/** A miniature of the app in the theme's own colours. */
const ThemePreview: React.FC<{ theme: Theme; selected: boolean }> = ({ theme, selected }) => (
  <span
    aria-hidden="true"
    style={themeVars(theme) as React.CSSProperties}
    className={cx('block overflow-hidden rounded-lg border bg-canvas', selected ? 'border-transparent ring-2 ring-brand-light' : 'border-line-strong')}
  >
    <span className="temper block h-1.5" />
    <span className="flex h-[74px]">
      <span className="flex w-1/4 flex-col gap-1.5 border-r border-line bg-surface p-2">
        <span className="h-2 w-2 rounded-[2px] bg-brand" />
        <span className="h-1 rounded-full bg-fg-faint" />
        <span className="h-1 w-2/3 rounded-full bg-line-strong" />
      </span>
      <span className="flex flex-1 flex-col justify-between p-2">
        <span className="block space-y-1.5">
          <span className="block h-1.5 w-3/4 rounded-full bg-fg" />
          <span className="block h-1 w-1/2 rounded-full bg-fg-subtle" />
        </span>
        <span className="flex items-center gap-1">
          {(['bg-ok', 'bg-run', 'bg-warn', 'bg-needs', 'bg-bad'] as const).map((tone) => (
            <span key={tone} className={cx('h-1.5 w-1.5 rounded-full', tone)} />
          ))}
          <span className="ml-auto h-2.5 w-6 rounded-sm bg-brand" />
        </span>
      </span>
    </span>
  </span>
);
