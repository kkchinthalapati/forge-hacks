# Demo video: start to merge in under 3 minutes

Every click below was run in order against
the production build. The machine needs about 15 seconds in total; the rest of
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
FORGE_SIMULATOR_APPROVAL_WAIT_MS=45000 FORGE_DATA_DIR="$PWD/.forge-data/take-1" npm start -- --lan
```

Windows (PowerShell), replacing the last command:

```powershell
$env:FORGE_SIMULATOR_APPROVAL_WAIT_MS="45000"; $env:FORGE_DATA_DIR="$PWD\.forge-data\take-1"; npm start -- --lan
```

Keep `FORGE_SIMULATOR_APPROVAL_WAIT_MS=45000` in the command. It gives you 45 seconds
to answer each banner. #11 shortens the default to 6 seconds, which is too short
for the phone step. Versions without #11 ignore the setting and already wait 45
seconds.

Then:

1. Copy the sandbox path that the second command printed. You paste it at 0:20.
2. Open the `http://127.0.0.1:4317/#token=…` link from the terminal. You should
   see **Create your account**. Do this off camera, because the link contains
   the host token.
3. Set the browser window to 1280 px wide or more, at 100% zoom.
4. Put the phone on the same Wi-Fi, with its camera app open. Allow port 4317
   through the laptop's firewall if it asks.

## The run

| Time | Click | Say |
|---|---|---|
| **0:00** | Type a name, an email and a password twice (10+ characters). **Create account**. | "FORGE runs on my machine. This account never leaves it." |
| **0:12** | **Team lead**, then **Continue**. | "I'm leading a team of people and agents." |
| **0:20** | Paste the sandbox path. **Connect project**. | "This is an ordinary Git repo." |
| **0:28** | **Use demo example**, then **Propose plan**. | "I describe the outcome. FORGE splits it into tasks that each own different files." |
| **0:40** | Point at the three tasks and their file paths. | "Two can run in parallel. The tests wait for the code. Nothing runs until I approve." |
| **0:52** | **Share room**, then **Create invite & QR**. Scan it with the phone, type a name, **Join room**. Click **Done** on the laptop. | "A teammate joins from their phone. No install." |
| **1:12** | **Approve plan & start agents**. | "Each agent gets its own worktree. My branch isn't touched." |
| **1:15** | Wait about 2 seconds for the orange banner: **2 agents are paused, waiting for you**. Click the first **Approve** on the laptop. | "Both agents want to run a shell command, so FORGE stopped them. I approve one, and it carries on straight away." |
| **1:25** | Tap **Approve** on the phone. The laptop shows **Approved by** and the name you joined with. | "My teammate approves the other from their phone." |
| **1:33** | The banner returns, about 2 seconds later. **Approve**. | "The first attempt had an off-by-one bug. The verifier caught it and sent it back, and the agent is fixing it." |
| **1:42** | The banner returns once more, for the test task. **Approve**. | "Now the tests can run against the fixed code." |
| **1:50** | **Hooks & Rules** in the sidebar, then **Verify audit chain**. | "Every action and approval is on a tamper-evident log." |
| **2:02** | **Mission Control**, then **Review & merge**. Point at the checks, then the diff. | "Scope, secrets, tests and build were checked outside the agent. One criterion has no automated check, so FORGE leaves it to me. I read the diff myself." |
| **2:18** | **Merge into main**, then **Confirm merge**. The next task opens by itself. Repeat twice. | "Nothing merges without a person." |
| **2:38** | **Mission Control**. It shows **Mission complete** and 3/3 merged. | "Three agents, one bug caught, and every line reviewed before it reached main." |
| **2:48** | End. | |

## If something goes wrong

- **You have 45 seconds to answer each banner**, if you started FORGE with the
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

## Still to decide

- The off-by-one bug on the first attempt is scripted in the simulator. Decide
  whether the voice-over should say so.
- Do one timed take on the recording laptop, with the phone.
