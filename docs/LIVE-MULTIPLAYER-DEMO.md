# Live multiplayer demo

A reproducible two-participant walkthrough of the collaborative IDE, limited to what was run and seen working on 27 December 2026.

**Status: a host in the browser plus a guest in a terminal works. Two people in two browsers does not work yet**, because no page in the client redeems a collaboration invite ([finding 1](#open-findings)). The guest below uses the same invite, REST and WebSocket endpoints a browser guest would.

## Before you start

- Node 24 or newer. The guest script needs no packages.
- The live transport must be on your branch. At the time of testing the backend half was still uncommitted work.
- The client must build. At the time of testing it did not ([finding 2](#open-findings)); the browser steps were verified with that one import corrected in a throwaway copy.

Save this as `guest.mjs` anywhere outside the repository:

```js
// Second participant for the FORGE live demo. Needs Node 24+, no packages.
// Usage: node guest.mjs http://127.0.0.1:4317 <collab-invite-token> [name]
import readline from 'node:readline';
const [base, invite, name = 'Guest'] = process.argv.slice(2);
let token, room, ws, cursor = 0, seen = null;
const say = (...a) => console.log(...a);
async function call(method, path, body) {
  const res = await fetch(base + '/api/collab' + path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
function live() {
  ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/collab/rooms/${room}/live`);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, roomId: room, sinceSeq: cursor }));
  ws.onclose = (e) => say(`[live] closed ${e.code} ${e.reason}; cursor=${cursor}`);
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'event') {
      cursor = m.event.seq;
      say(`[live] #${m.event.seq} ${m.event.type} by ${m.event.actorName} ${JSON.stringify(m.event.payload)}`);
    } else if (m.type === 'replay-complete') {
      cursor = Math.max(cursor, m.nextSeq);
      if (m.hasMore) ws.send(JSON.stringify({ type: 'replay', sinceSeq: cursor }));
      else say(`[live] caught up at #${cursor}`);
    } else if (m.type === 'error') say(`[live] error ${m.code}: ${m.message}`);
  };
}
const joined = await call('POST', '/invites/accept', { token: invite, displayName: name });
if (joined.status !== 201) { say('join refused:', joined.status, joined.body); process.exit(1); }
({ sessionToken: token } = joined.body);
room = joined.body.room.id;
say(`joined "${joined.body.room.name}" as ${joined.body.member.role}`);
live();
const commands = {
  async show() {
    [seen] = (await call('GET', `/rooms/${room}/buffers`)).body;
    if (!seen) return say('no buffers yet');
    say(`${seen.filePath} v${seen.version}${seen.consentRequired ? ' (host has not shared the source)' : ''}`);
    seen.content.split('\n').forEach((l, i) => say(`${String(i + 1).padStart(3)} | ${l}`));
  },
  // Always edits the version you last saw with "show", so a newer host edit to the same line is a real conflict.
  async edit(line, ...words) {
    if (!seen) return say('run "show" first');
    const n = Number(line);
    const r = await call('POST', `/rooms/${room}/buffers/${seen.id}/patch`, {
      baseVersion: seen.version, operations: [{ kind: 'replace-lines', startLine: n, endLine: n, lines: [words.join(' ')] }],
    });
    say(r.status, r.body.status ?? r.body.code, r.body.reason ?? '', JSON.stringify(r.body.conflicts ?? []));
  },
  async here(line = '1') {
    const r = await call('POST', `/rooms/${room}/presence`, { activeFilePath: seen?.filePath, cursor: { line: Number(line), column: 1 }, status: 'editing' });
    say(r.status, 'presence expires in', r.body.expiresAt - Date.now(), 'ms');
  },
  async who() { for (const p of (await call('GET', `/rooms/${room}/presence`)).body) say(`${p.displayName} ${p.status} ${p.activeFilePath ?? ''}`); },
  drop() { ws.close(); },
  resume() { live(); },
  quit() { process.exit(0); },
};
say('commands: show | edit <line> <text> | here [line] | who | drop | resume | quit');
for await (const l of readline.createInterface({ input: process.stdin })) {
  const [cmd, ...args] = l.trim().split(/\s+/);
  if (commands[cmd]) await commands[cmd](...args);
  else if (cmd) say('unknown command');
}
```

## Walkthrough

Each step lists what you should see. All of them were run against a real host, with Chrome as the host's browser.

### 1. Start a host

```
npm run build
npm start
```

Open the `[forge] open:` link it prints. On first run choose **Skip for now** through setup, connect any Git project, then open **Collab IDE**.

You should see a **Live** badge at the top of the panel.

### 2. Share a file

1. In **Shared Editor**, select **New buffer**, enter `src/demo.ts`, and press Enter.
2. Type three lines and select **Sync patch**.
3. Turn on **shareConsent**. Until you do, guests get the file name but not the source, and cannot edit.

### 3. Join as a second participant

1. In **Team & Access**, select **Create invite** with the role **Editor**, then copy the token. It starts with `fci_`.
2. In a terminal, run:

```
node guest.mjs http://127.0.0.1:4317 <token> Bob
```

The guest prints `joined "FORGE Local Room" as editor`, the room history, then `caught up at #N`.

Use the token itself, not a link. Opening the invite's `/collab/join` address in a browser shows a login page with "That token was rejected or has expired."

### 4. Edit together

In the guest, run `show`, then `edit 3 from bob`.

The guest prints `200 applied`. The host's editor changes without a refresh.

### 5. See presence

In the guest, run `here 2`.

Bob appears in the host's participant list. Presence lasts 30 seconds unless renewed. There is no "left" event: a guest who disconnects stays listed until that time runs out.

### 6. Cause a real conflict

1. In the guest, run `show` so it holds the current version.
2. In the host's editor, change line 2 and select **Sync patch**.
3. In the guest, run `edit 2 bob disagrees`. Do not run `show` first.

The guest prints `409 conflict` with the base, host and guest text for line 2. The host's text is kept.

To see it from the host's side, type in the editor without syncing, then have the guest edit the same line. The panel reports conflicting hunks and keeps the unsaved draft. **Discard local draft** takes the server version.

### 7. Disconnect, then recover

1. In the guest, run `drop`. It prints its cursor.
2. In the host, sync two more edits.
3. In the guest, run `resume`.

The guest receives exactly the events it missed, once each, then `caught up`.

Keep the gap under 100 events if you demonstrate this by taking a browser offline ([finding 3](#open-findings)). The terminal guest has no such limit.

### 8. Survive a restart

Stop the host with Ctrl+C and run `npm start` again. The guest prints a closed connection; run `resume`. The room, file, session and history are still there, and numbering continues.

This one was verified by the automated test rather than by hand.

## Open findings

Ordered by effect on the demo. "Test" names are in `apps/host/test/collab-live-transport.test.ts`; those tests fail today and should pass once fixed.

| # | Problem | Where | Evidence |
|---|---|---|---|
| 1 | **A second browser cannot join.** The UI creates invites but never calls `POST /api/collab/invites/accept`. The `/collab/join` address has no page, and its `#token=` is mistaken for an owner token. | `apps/client/src/App.tsx`, `components/CollabIdePanel.tsx` | Opened in Chrome |
| 2 | **The client does not build.** `Transfer` is not an export of the installed `lucide-react`. | `apps/client/src/components/LiveSwarmPulse.tsx:22` (uncommitted) | `vite build` |
| 3 | **A browser that missed more than 100 events stops updating.** On `replay-complete` with `hasMore: true` it never asks for the next page, so the host keeps holding back live events. | `apps/client/src/lib/collabIdeLive.ts`, `handleReplay` | Test: "catches up on more than one page" (stuck at 100 of 152) |
| 4 | **The host loses live updates 12 hours after a room is created.** The owner token is tied to the room's original session without checking that it has expired. REST keeps working; the socket closes with 4003. | `apps/host/src/collab/collabIdeStore.ts`, `ensureHostAuthForRoom` | Test: "lets the owner token go live" |
| 5 | **REST replay leaks what the socket hides.** Any viewer calling `/events` gets summaries of unshared files, unshared note titles, and host-only invite events. | `collabIdeRoutes.ts`, `GET /events`: does not use `filterEventForAuth` | Test: "applies the same redaction" |
| 6 | **An edit can be discarded but reported as successful.** If two members send the same `clientEventId`, the second gets `200 duplicate` and their text is lost. | `collabIdeStore.ts`, `findEventByClientId`: matches on room only | Test: "does not report another member's edit" |
| 7 | **Failed writes leave data behind.** A comment reusing a `clientEventId` returns 500 but is saved, with no event for other participants. Writes are not in a transaction. | `collabIdeStore.ts`, `createComment` and other multi-statement writes | Test: "leaves no partial state" |
| 8 | **Credentials in an edit summary are stored and broadcast.** The revision row is redacted and shortened; the event is neither. | `collabIdeStore.ts`, `patchBuffer` event payload | Test: "does not persist or broadcast a credential" |
| 9 | **A replay page above 256 events disconnects the client as "slow".** The contract allows 500. The shipped client asks for 100, so it is unaffected today. | `collabIdeRoutes.ts`, `sendReplayPage` against `DEFAULT_MAX_QUEUED_MESSAGES` | Test: "serves a maximum-size replay page" |

## Not verified

- Two people in two browsers, for the reason in finding 1.
- Two machines over a network (`--lan`). Everything ran on one computer.
- Undo and redo over the live connection.
- Long sessions, or more than twelve simultaneous connections in a room.

## Run the tests

From `apps/host`:

```
npx vitest run test/collab-live-transport.test.ts
```

The suite starts the production server on a real port with a SQLite file and real WebSockets. Nothing in the host is mocked. To get a faster result, run sections separately with `-t "4\. reconnection"`.
