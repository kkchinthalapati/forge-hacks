# Live multiplayer demo

Two people can edit one file from two browsers. `npm run test:e2e:live` covers that path: a guest joins by link, both type at once, a same-line conflict is shown, the host saves to the project, and revoking the invite removes the guest.

## In two browsers

1. Run `npm run build`, then `npm start`, and open the printed link.
2. Open **Collab IDE** and pick a file under **Files**, or press `Ctrl+P`.
3. Choose **Invite**. Pick **Can edit** or **Can only watch**, keep **Also share** ticked, and choose **Create link**. Use **Join as a guest in a new tab**, or **Copy link** and send it. For another machine, start FORGE with `npm start -- --lan`.
4. Type in both windows, on different lines. The edits merge, and each person's caret has their name and colour. Edits are sent about 250 ms after you pause, and at most 700 ms apart while you keep typing.
5. Click someone's avatar to follow them. Click it again, or start typing, to stop.
6. Click **Live sync on** in the status bar of one window to turn it off, then change the same line in both. If the conflict bar has not appeared, choose **Sync now**. Then choose **Use shared version** or **Keep my version**.
7. As the host, choose **Save to project**. If the file changed on disk in the meantime, FORGE refuses to overwrite it.

The switch above the editor shares or hides the open file. Files over 500 KB and binary files cannot be opened here.

## From a terminal

The rest of this page drives the same invite, REST and WebSocket endpoints from a script. It is useful for testing reconnection.

## Before you start

- Node 24 or newer. The guest script needs no packages.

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

Each step lists what you should see. These steps were run by hand on the previous version of the Collab IDE. The labels below are updated for the current one, but the steps have not been repeated by hand.

### 1. Start a host

```
npm run build
npm start
```

Open the `[forge] open:` link it prints. On first run choose **Skip for now** through setup, connect any Git project, then open **Collab IDE**.

You should see **Live** in the status bar at the bottom of the panel.

### 2. Share a file

1. In **Editor**, select **Open or create a file** (the plus button), enter `src/demo.ts`, and select **Open**.
2. Type three lines. The status bar says **Synced** when they reach the host.
3. Turn on **Share this file with the room**, the switch above the editor. Until you do, guests get the file name but not the source, and cannot edit.

### 3. Join as a second participant

1. In **Team & Access**, select **Create invite** with the role **Editor**, then **Copy link**. The token is the part of the link after `#token=`. It starts with `fci_`.
2. In a terminal, run:

```
node guest.mjs http://127.0.0.1:4317 <token> Bob
```

The guest prints `joined "FORGE Local Room" as editor`, the room history, then `caught up at #N`.

### 4. Edit together

In the guest, run `show`, then `edit 3 from bob`.

The guest prints `200 applied`. The host's editor changes without a refresh.

### 5. See presence

In the guest, run `here 2`.

Bob appears among the people at the top of the host's panel. Presence lasts 30 seconds unless renewed. There is no "left" event: a guest who disconnects stays listed until that time runs out.

### 6. Cause a real conflict

1. In the guest, run `show` so it holds the current version.
2. In the host's editor, change line 2 and wait for **Synced**.
3. In the guest, run `edit 2 bob disagrees`. Do not run `show` first.

The guest prints `409 conflict` with the base, host and guest text for line 2. The host's text is kept.

To see it from the host's side, click **Live sync on** to turn it off, type in the editor, then have the guest run `show` and edit the same line. The panel shows both versions and keeps your draft until you choose one.

### 7. Disconnect, then recover

1. In the guest, run `drop`. It prints its cursor.
2. In the host, sync two more edits.
3. In the guest, run `resume`.

The guest receives exactly the events it missed, once each, then `caught up`.

### 8. Survive a restart

Stop the host with Ctrl+C and run `npm start` again. The guest prints a closed connection; run `resume`. The room, file, session and history are still there, and numbering continues.

This one was verified by the automated test rather than by hand.

## Fixed since the 27 December run

The nine problems listed in the first version of this page are fixed, and each has a test in `apps/host/test/collab-live-transport.test.ts` or in the browser walkthrough: guests can join in a browser, long gaps replay in full, the owner's connection outlives the first session, REST replay hides what the socket hides, retried edits are never credited to the wrong person, failed writes leave nothing behind, and credentials are removed from event summaries.

## Not verified

- Two machines over a network (`--lan`). Everything ran on one computer.
- The walkthrough above, by hand, on the current interface.
- Undo and redo by hand between two browsers.
- Long sessions, or more than twelve simultaneous connections in a room.

## Run the tests

From `apps/host`:

```
npx vitest run test/collab-live-transport.test.ts
```

The suite starts the production server on a real port with a SQLite file and real WebSockets. Nothing in the host is mocked. To get a faster result, run sections separately with `-t "4\. reconnection"`.
