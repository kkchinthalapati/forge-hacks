import React, { useEffect, useMemo, useState } from 'react';
import type { RoomInvite, RoomRole, RoomState } from '@forge/protocol';
import { Check, Copy, Link2, Shield, Terminal, Trash2, UserMinus, Users } from 'lucide-react';
import { api, svgToDataUrl, type CloudBrainStatusResponse } from '../lib/api.ts';
import { copyText } from '../lib/clipboard.ts';
import { timeUntil } from '../lib/status.ts';
import { Badge, Button, Modal, ParticipantAvatar, RoleBadge, Segmented, cx, onRovingKeyDown } from './ui.tsx';

interface ShareRoomModalProps {
  projectId: string | null;
  room: RoomState | null;
  currentRole: RoomRole;
  onClose: () => void;
  onRoomUpdated: (room: RoomState) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

type Tab = 'invite' | 'participants' | 'claude';

export const ShareRoomModal: React.FC<ShareRoomModalProps> = ({
  projectId,
  room,
  currentRole,
  onClose,
  onRoomUpdated,
  notify,
}) => {
  const isHost = currentRole === 'host';
  const [tab, setTab] = useState<Tab>('invite');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [invite, setInvite] = useState<RoomInvite | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [kickingId, setKickingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [claudeSnippet, setClaudeSnippet] = useState<string>('');
  const [claudeLoading, setClaudeLoading] = useState(false);
  const [claudeError, setClaudeError] = useState<string | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudBrainStatusResponse | null>(null);
  const [cloudError, setCloudError] = useState(false);

  useEffect(() => {
    if (cloudStatus || cloudError) return;
    let active = true;
    api
      .getCloudStatus()
      .then((s) => {
        if (active) setCloudStatus(s);
      })
      .catch(() => {
        if (active) setCloudError(true);
      });
    return () => {
      active = false;
    };
  }, [cloudStatus, cloudError]);

  const copy = (key: string, text: string) => {
    copyText(text)
      .then(() => {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
      })
      .catch(() => notify('err', 'Clipboard unavailable.'));
  };

  const generateInvite = async () => {
    setCreating(true);
    try {
      const created = await api.createInvite({ role, ttlMinutes: 120 });
      setInvite(created);
      try {
        const updated = await api.getRoom();
        onRoomUpdated(updated);
      } catch {
        /* ignore room refresh fallback */
      }
      notify('ok', `${role === 'editor' ? 'Editor' : 'Viewer'} invite ready.`);
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (tokenId: string) => {
    setRevokingId(tokenId);
    try {
      await api.revokeInvite(tokenId);
      const updated = await api.getRoom();
      onRoomUpdated(updated);
      if (invite && updated.invitesSummary.some((i) => i.id === tokenId && i.revoked)) {
        setInvite(null);
      }
      notify('ok', 'Invite revoked.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setRevokingId(null);
    }
  };

  const kick = async (participantId: string, name: string) => {
    setKickingId(participantId);
    try {
      await api.kickParticipant(participantId);
      const updated = await api.getRoom();
      onRoomUpdated(updated);
      notify('ok', `Removed ${name} from the room.`);
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setKickingId(null);
    }
  };

  useEffect(() => {
    setClaudeSnippet('');
    setClaudeError(null);
  }, [projectId]);

  useEffect(() => {
    if (tab !== 'claude' || claudeSnippet || claudeLoading || claudeError) return;
    setClaudeLoading(true);
    setClaudeError(null);
    api
      .getClaudeHookConfig(projectId)
      .then((res) => {
        if (typeof res.snippet === 'string' && res.snippet.trim()) {
          setClaudeSnippet(res.snippet);
        } else if (res.settings) {
          setClaudeSnippet(JSON.stringify(res.settings, null, 2));
        } else if (res.config) {
          setClaudeSnippet(JSON.stringify(res.config, null, 2));
        } else {
          setClaudeSnippet(JSON.stringify(res, null, 2));
        }
      })
      .catch((err: Error) => setClaudeError(err.message))
      .finally(() => setClaudeLoading(false));
  }, [tab, projectId, claudeSnippet, claudeLoading, claudeError]);

  const qrUrl = useMemo(() => (invite?.qrSvg ? svgToDataUrl(invite.qrSvg) : ''), [invite?.qrSvg]);
  const participants = room?.participants ?? [];
  const activeInvites = (room?.invitesSummary ?? []).filter((i) => !i.revoked);

  return (
    <Modal
      width="lg"
      title="Share room"
      description="Teammates can watch agents, review diffs and approve requests from their own laptop or phone."
      onClose={onClose}
      footer={
        <Button variant="ghost" onClick={onClose}>
          Done
        </Button>
      }
    >
      {/* Tabs */}
      <div role="tablist" aria-label="Share room sections" onKeyDown={onRovingKeyDown} className="flex flex-wrap gap-1 border-b border-line pb-2.5">
        {(
          [
            { id: 'invite', label: 'Invite & QR', icon: <Link2 className="h-3.5 w-3.5" /> },
            { id: 'participants', label: `People & agents (${participants.length})`, icon: <Users className="h-3.5 w-3.5" /> },
            { id: 'claude', label: 'Connect Claude Code', icon: <Terminal className="h-3.5 w-3.5" /> },
          ] as Array<{ id: Tab; label: string; icon: React.ReactNode }>
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
            className={cx(
              'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors',
              tab === t.id ? 'bg-hover text-fg' : 'text-fg-subtle hover:bg-raised hover:text-fg-muted',
            )}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab 1: Invite & QR */}
      {tab === 'invite' && (
        <div className="space-y-4">
          {room && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-4 py-3">
              <div>
                <div className="text-[11px] uppercase tracking-[0.06em] text-fg-faint">Room code</div>
                <div className="mt-0.5 mono text-[22px] font-semibold tracking-[0.14em] text-fg">{room.roomCode}</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={room.lanEnabled ? 'ok' : 'warn'}>
                  {room.lanEnabled ? 'On your network' : 'This machine only'}
                </Badge>
                {cloudStatus && (
                  <Badge tone={cloudStatus.mode === 'cloud' ? 'ok' : 'neutral'}>
                    {cloudStatus.mode === 'cloud' ? 'Cloud relay' : 'Code stays local'}
                    {cloudStatus.e2eeEnabled ? ', end-to-end encrypted' : ''}
                  </Badge>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  icon={copiedKey === 'code' ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                  onClick={() => copy('code', room.roomCode)}
                >
                  Copy code
                </Button>
              </div>
            </div>
          )}

          {room && !room.lanEnabled && (
            <p className="rounded-lg border border-warn/25 bg-warn/[0.06] px-4 py-2.5 text-[12.5px] leading-relaxed text-fg-muted">
              Phones and other laptops can&apos;t reach this host yet. Restart it with{' '}
              <span className="mono text-[12px] text-fg">npm start -- --lan</span> to let them in.
            </p>
          )}

          {isHost ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-4 py-3">
              <div className="flex items-center gap-3">
                <span className="text-[12px] font-medium text-fg-muted">Invite role</span>
                <Segmented
                  label="Invite role"
                  value={role}
                  onChange={setRole}
                  options={[
                    { value: 'editor', label: 'Editor' },
                    { value: 'viewer', label: 'Viewer' },
                  ]}
                />
              </div>
              <Button variant="primary" size="sm" busy={creating} onClick={generateInvite}>
                {invite ? 'New invite link' : 'Create invite & QR'}
              </Button>
            </div>
          ) : (
            <p className="text-[12px] text-fg-subtle">Only the room host can create or revoke invite links.</p>
          )}

          {invite && (
            <div className="grid gap-4 rounded-lg border border-line-strong bg-canvas p-4 sm:grid-cols-[208px_minmax(0,1fr)]">
              <div className="flex flex-col items-center justify-center gap-2">
                {qrUrl ? (
                  <img
                    src={qrUrl}
                    alt={`QR code to join room ${invite.roomCode}`}
                    className="h-52 w-52 rounded-lg bg-white p-2"
                  />
                ) : (
                  <div className="flex h-52 w-52 items-center justify-center rounded-lg border border-line bg-surface text-[11px] text-fg-faint">
                    QR unavailable
                  </div>
                )}
                <span className="text-[12px] text-fg-subtle">Scan to join from a phone</span>
              </div>

              <div className="flex min-w-0 flex-col justify-center gap-2.5">
                <div className="flex items-center gap-2">
                  <RoleBadge role={invite.role} />
                  <span className="text-[11.5px] text-fg-faint">Expires {timeUntil(invite.expiresAt)}</span>
                </div>

                {invite.lanUrls.map((url, idx) => (
                  <CopyUrlRow
                    key={url}
                    label={idx === 0 ? 'Link for teammates' : `Link for teammates (${idx + 1})`}
                    url={url}
                    copied={copiedKey === `lan-${idx}`}
                    onCopy={() => copy(`lan-${idx}`, url)}
                  />
                ))}

                <CopyUrlRow
                  label="Link for this machine"
                  url={invite.localUrl}
                  copied={copiedKey === 'local'}
                  onCopy={() => copy('local', invite.localUrl)}
                />
              </div>
            </div>
          )}

          {isHost && activeInvites.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-fg-faint">Active invites</div>
              <ul className="divide-y divide-line rounded-lg border border-line bg-canvas">
                {activeInvites.map((inv) => (
                  <li key={inv.id} className="flex items-center justify-between gap-3 px-3 py-2 text-[12px]">
                    <div className="flex items-center gap-2">
                      <RoleBadge role={inv.role} />
                      <span className="mono text-fg-muted">{inv.roomCode}</span>
                      <span className="text-[11px] text-fg-faint">used {inv.usedCount}×</span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-bad hover:text-bad"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      busy={revokingId === inv.id}
                      onClick={() => revoke(inv.id)}
                    >
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Participants */}
      {tab === 'participants' && (
        <div className="space-y-2">
          {participants.length === 0 ? (
            <p className="py-6 text-center text-[12.5px] text-fg-faint">No active participants reported yet.</p>
          ) : (
            <ul className="divide-y divide-line rounded-lg border border-line bg-canvas">
              {participants.map((p) => (
                <li key={p.id} className="flex items-center gap-3 px-3.5 py-2.5">
                  <ParticipantAvatar name={p.displayName} kind={p.kind} color={p.color} status={p.status} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[12.5px] font-medium text-fg">{p.displayName}</span>
                      <RoleBadge role={p.kind === 'agent' ? 'agent' : p.role} />
                    </div>
                    <p className="truncate text-[11px] text-fg-faint">
                      {p.status}
                      {p.activeView ? ` · viewing ${p.activeView}` : ''}
                    </p>
                  </div>
                  {isHost && p.kind === 'human' && p.role !== 'host' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-bad hover:text-bad"
                      icon={<UserMinus className="h-3.5 w-3.5" />}
                      busy={kickingId === p.id}
                      onClick={() => kick(p.id, p.displayName)}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Tab 3: Connect Claude Code */}
      {tab === 'claude' && (
        <div className="space-y-3">
          <div className="flex items-start gap-2.5 rounded-lg border border-line bg-canvas px-3.5 py-3 text-[12px] text-fg-muted">
            <Shield className="mt-0.5 h-4 w-4 shrink-0 text-run" />
            <p className="leading-relaxed">
              Add this snippet to <span className="mono text-fg">.claude/settings.json</span> so every tool call
              Claude Code makes goes through this room&apos;s guardrails and approvals.
            </p>
          </div>

          {claudeLoading ? (
            <div className="rounded-lg border border-line bg-canvas px-4 py-8 text-center text-[12px] text-fg-faint">
              Generating hook configuration…
            </div>
          ) : claudeError ? (
            <div className="rounded-lg border border-bad/30 bg-bad/10 px-3.5 py-3 text-[12px] text-bad">
              {claudeError}
            </div>
          ) : (
            <div className="relative">
              <pre className="max-h-[300px] overflow-auto rounded-lg border border-line-strong bg-canvas p-3.5 mono text-[11.5px] leading-relaxed text-fg-muted">
                {claudeSnippet}
              </pre>
              <Button
                size="sm"
                variant="secondary"
                className="absolute right-2.5 top-2.5"
                icon={copiedKey === 'claude' ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                onClick={() => copy('claude', claudeSnippet)}
              >
                {copiedKey === 'claude' ? 'Copied' : 'Copy JSON'}
              </Button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
};

const CopyUrlRow: React.FC<{ label: string; url: string; copied: boolean; onCopy: () => void }> = ({ label, url, copied, onCopy }) => (
  <div>
    <div className="mb-1 text-[11px] text-fg-faint">{label}</div>
    <div className="flex items-center gap-1.5">
      <code className="min-w-0 flex-1 truncate rounded-md border border-line-strong bg-surface px-2.5 py-1.5 mono text-[11px] text-fg-muted">
        {url}
      </code>
      <Button
        size="sm"
        variant="secondary"
        icon={copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
        onClick={onCopy}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  </div>
);
