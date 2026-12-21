import React, { useEffect, useRef, useState } from 'react';
import type { AgentSession, ProviderInfo } from '@forge/protocol';
import { Square, Terminal, Cpu, CheckCircle2, XCircle } from 'lucide-react';
import { agentStateMeta, relativeTime } from '../lib/status.ts';
import { api } from '../lib/api.ts';

interface FleetPanelProps {
  providers: ProviderInfo[];
  sessions: AgentSession[];
  liveOutputs: Record<string, string>;
  onError: (msg: string) => void;
}

export const FleetPanel: React.FC<FleetPanelProps> = ({ providers, sessions, liveOutputs, onError }) => {
  const [selectedId, setSelectedId] = useState<string | null>(sessions[0]?.id ?? null);
  const termRef = useRef<HTMLPreElement>(null);

  const active = sessions.find((s) => s.id === selectedId) ?? sessions[0] ?? null;
  const output = active ? (liveOutputs[active.id] ?? active.outputTail ?? '') : '';

  useEffect(() => {
    if (termRef.current) {
      termRef.current.scrollTop = termRef.current.scrollHeight;
    }
  }, [output]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      {/* Provider discovery grid */}
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[#A1A8B6]">
          Discovered Coding Agent Providers
        </h3>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {providers.map((p) => (
            <div
              key={p.id}
              className="flex flex-col justify-between rounded-md border border-[#22262F] bg-[#111317] p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Cpu className="h-4 w-4 shrink-0 text-[#E5A445]" />
                  <span className="truncate text-sm font-medium text-[#ECEEF2]">{p.name}</span>
                </div>
                {p.installed ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[#3FB980]" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-[#6E7686]" />
                )}
              </div>
              <div className="mt-2 flex items-center justify-between text-[11px] text-[#6E7686]">
                <span className="mono">{p.command}</span>
                <span className={p.installed ? 'text-[#3FB980]' : 'text-[#6E7686]'}>
                  {p.kind === 'simulator' ? 'Built-in Demo Runner' : p.installed ? (p.version ?? 'Installed') : 'Not found'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Session list + live output */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="flex min-h-0 flex-col rounded-md border border-[#22262F] bg-[#111317] lg:col-span-4">
          <div className="border-b border-[#22262F] px-3 py-2 text-xs font-semibold uppercase tracking-wider text-[#A1A8B6]">
            Agent Sessions ({sessions.length})
          </div>
          <div className="flex-1 overflow-y-auto p-1.5">
            {sessions.length ? (
              sessions.map((s) => {
                const st = agentStateMeta(s.state);
                const selected = active?.id === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSelectedId(s.id)}
                    className={`mb-1 flex w-full flex-col gap-1 rounded border px-2.5 py-2 text-left transition-colors ${
                      selected ? 'border-[#E5A445]/60 bg-[#171A20]' : 'border-transparent hover:bg-[#171A20]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#ECEEF2]">{s.name}</span>
                      <span className={`shrink-0 text-[10px] font-semibold uppercase ${st.color}`}>{st.label}</span>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-[#6E7686]">
                      <span className="mono truncate">{s.branchName ?? 'workspace'}</span>
                      <span>{relativeTime(s.startedAt)}</span>
                    </div>
                  </button>
                );
              })
            ) : (
              <div className="p-3 text-xs text-[#6E7686]">No agent sessions have launched yet.</div>
            )}
          </div>
        </div>

        <div className="flex min-h-0 flex-col rounded-md border border-[#22262F] bg-[#0B0C0E] lg:col-span-8">
          <div className="flex items-center justify-between border-b border-[#22262F] bg-[#111317] px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <Terminal className="h-3.5 w-3.5 text-[#A1A8B6]" />
              <span className="truncate mono text-xs text-[#ECEEF2]">
                {active ? `${active.name} · ${active.branchName ?? 'workspace'}` : 'Live Output Stream'}
              </span>
            </div>
            {active && active.state === 'running' && (
              <button
                type="button"
                onClick={() => api.stopSession(active.id).catch((e) => onError(e.message))}
                className="flex items-center gap-1 rounded border border-[#E55C65]/40 bg-[#E55C65]/10 px-2 py-1 text-[11px] text-[#EE838A] hover:bg-[#E55C65]/20"
              >
                <Square className="h-3 w-3" />
                Stop
              </button>
            )}
          </div>
          <pre
            ref={termRef}
            className="flex-1 overflow-auto p-3 mono text-[12px] leading-relaxed text-[#C4CAD6] whitespace-pre-wrap"
          >
            {output || 'No output captured for this session yet.'}
          </pre>
        </div>
      </div>
    </div>
  );
};
