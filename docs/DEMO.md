# Demo video: start to merge in under 3 minutes

Every click below was run in order against
the production build. The machine needs about 35 seconds in total; the rest of
the time is yours to talk.

The agents are the built-in Local Simulator, so the run needs no API keys and
plays out the same way each time. Say so on camera: the UI labels it
"Local Simulator (Demo)".

## Before you record

Use a new take number each time. A fresh data folder brings back the signup
screen, and a fresh sandbox gives you an unmerged repository.

macOS / Linux, from the repository root:

```bash
npm install && npm run build
```

```bash
npm run demo:sandbox -- .demo-sandbox/take-1/forge-demo-app
```

```bash
FORGE_SIMULATOR_APPROVAL_WAIT_MS=20000 FORGE_DATA_DIR="$PWD/.forge-data/take-1" npm start -- --lan
```

Windows (PowerShell), replacing the last command:

```powershell
$env:FORGE_SIMULATOR_APPROVAL_WAIT_MS="20000"; $env:FORGE_DATA_DIR="$PWD\.forge-data\take-1"; npm start -- --lan
```

Keep `FORGE_SIMULATOR_APPROVAL_WAIT_MS=20000` in the command. It gives you 20 seconds
to answer each banner, whatever the default is.

Then:

1. Copy the sandbox path that the second command printed. You paste it at 0:20.
2. Open the `http://127.0.0.1:4317/#token=…` link from the terminal. You should
   see **Create your account**. Do this off camera, because the link contains
   the host token.
3. Set the browser window to 1280 px wide or more, at 100% zoom.
4. Put the phone on the same Wi-Fi, with its camera app open. Allow port 4317
   through the laptop's firewall if it asks.

## The run

Times are a guide. Do a timed take before recording.

| Time | Click | Say |
|---|---|---|
| **0:00** | Type a name, an email and a password twice (10+ characters). **Create account**. | "FORGE runs on my machine. This account never leaves it." |
| **0:10** | **Team lead**, then **Continue**. Paste the sandbox path. **Connect project**. | "This is an ordinary Git repo." |
| **0:20** | **Use demo example**. Leave **Use the Local Simulator (Demo)** ticked. **Propose plan**. | "I describe the outcome. These agents are simulated, so the demo runs the same way every time." |
| **0:30** | Point at the three tasks and their file paths. | "FORGE splits it into tasks that own different files. Two run in parallel. Nothing runs until I approve." |
| **0:40** | **Share room**, then **Create invite & QR**. Scan it with the phone, type a name, **Join room**. Click **Done** on the laptop. | "A teammate joins from their phone. No install." |
| **0:55** | **Approve plan & start agents**. | "Each agent gets its own worktree. My branch isn't touched." |
| **1:00** | Two agents pause for approval. Click **Approve** for one on the laptop and tap **Approve** for the other on the phone. The laptop shows **Approved by** and the teammate's name. | "Both want to run a shell command, so FORGE stopped them. My teammate approves one from their phone." |
| **1:10** | The banner returns about 2 seconds later. **Approve**. | "We scripted an off-by-one bug into the first attempt. The verifier caught it and sent it back." |
| **1:18** | **Review & merge**, select **Implement changes**, then **Preview**. Tick **I approve running this command**, then **Start preview**. | "This is the agent's code running from its own worktree, before anything is merged." |
| **1:30** | Type `Show how many requests are left.` Tick **Trigger repair attempt**, then **Send feedback & trigger repair**. **Approve** the banner. | "I give feedback on what I see. That cancels the old verification and sends the agent back to work." |
| **1:42** | **Restart to refresh**. Each allowed row now shows how many requests are left. | "The change is in, and it was verified again from scratch." |
| **1:52** | **Diff & checks**. Point at the checks, then the diff. **Review & sign off**, type a note, **Sign off digest**. | "Scope, secrets, tests and build were checked outside the agent. What can't be automated, I sign off myself." |
| **2:05** | **Merge into main**, then **Confirm merge**. **Approve** the banner for the test task. | "Nothing merges without a person." |
| **2:15** | Select **Update documentation**. **Merge into main**, **Confirm merge**. FORGE refuses because `main` moved. **Re-verify now**, then **Confirm merge**. | "Main changed since this was checked, so FORGE won't accept the old evidence." |
| **2:30** | Select **Verify & add regression checks** and merge it. Re-verify first if it says **Stale evidence**. | "The last task tests the merged code." |
| **2:42** | **Mission Control**. It shows **Mission complete** and 3/3 merged. | "Three agents, one planted bug caught, and every line reviewed before it reached main." |
| **2:50** | End. | |

The simulator's answer to preview feedback is scripted too. It always adds the
"requests left" count, whatever the note says, so use the note above.

## If something goes wrong

- **The phone shows no preview:** previews only run on the laptop's localhost.
  Guests can approve and comment, but can't see the preview page.
- **You have 20 seconds to answer each banner**, if you started FORGE with the
  command above. After that the agent skips the
  command and carries on, and the banner goes away. The task still finishes, so
  keep going.
- **No mouse to hand:** press `N` to jump to the request, then `Enter`.
- **The phone can't open the page:** check the Wi-Fi and firewall. Guest
  networks often block devices from reaching each other. You can approve both
  requests on the laptop instead.
- **You don't see the signup screen:** the data folder was used before. Start
  again with a new take number.
- **You logged out:** log in with the email and password from 0:00.

## Still to do

- Do one timed take on the recording laptop, with the phone.
