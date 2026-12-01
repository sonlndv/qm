# Sandbox resources and defaults

A sandbox is an independently recorded resource with an owning scope, provider, backing identity, and lifecycle state. Creating a sandbox provisions a blank machine without copying files or changing a default. Setting a default changes routing only. Background jobs retain the target on which they started.

Sandbox resources are always on. The `sandbox` tool provides lifecycle management; `execute` is the sole command launcher and `background` controls existing processes. `list` returns the available providers and supported actions. Unsupported provider operations fail explicitly. Files publication is separate from sandbox management.

`execute` accepts `sandbox_id` for both foreground and background commands. Without a target, execution requires the scope's stored default. `set_default` accepts an ID or null; null clears the default. A bot's turn cannot change the default; [persistent subagent sessions](persistent-subagent-sessions.md) lists the turns that run as bot work. A person's own turn or an admin sets the default. A new scope has no default. Retiring a sandbox requires clearing its default and stopping its jobs first. Retirement is available only for providers with direct scope deletion. It never provisions or restores a machine. Once retirement begins, execution stays blocked; interrupted or failed cleanup remains visible and can be retried. Retirement deletes its working state, so durable outputs should be published to Files or git beforehand.

In Isolated posture, agent inventory and operations stay in the current owning scope. In Open posture, authenticated human turns and owner-authorized scheduled turns can also target the acting person's personal sandboxes and Open shared sandboxes where they are a current member. Access is rechecked for each operation; changing conversations does not transfer ownership or grant other participants personal access. Cross-context execution uses the target's existing workspace without copying the calling conversation's credentials, files, or capability tokens onto it. Defaults remain local to their owning scope. Cross-context commands must satisfy both the calling conversation's and target sandbox's command policies. Network access is narrowed to satisfy both egress policies. Provider-native recovery status includes its own expiry; a sandbox record is not an indefinite backup guarantee.

## Agent actions

| Action              | Parameters                                                               |
| ------------------- | ------------------------------------------------------------------------ |
| `list`              | `purpose`; returns providers, capabilities, resources and default        |
| `create`            | `backend`, optional `name`, `image`, `purpose`; creates a blank resource |
| `set_default`       | `sandbox_id` or null, `purpose`; changes routing                         |
| `status`, `restart` | optional `sandbox_id`, `purpose`                                         |
| `retire`            | `sandbox_id`, `purpose`                                                  |

`SANDBOX_IMAGES` names machine images an agent may choose at `create`, as JSON mapping each name to one reference per provider, written in that provider's own image setting format: `{"dev":{"e2b":"<E2B template>","modal":"im-...","porter":"<registry ref>"}}`. Every provider except Sprites can take one; Render references must be digest-pinned like `RENDER_SANDBOX_IMAGE`, and each gets its own base snapshot. `list` shows which names each provider offers, and the tool offers `image` only when some are configured. The computer's record keeps the name, and every fresh machine for it, including a replacement after loss or a restart, boots that name's current reference; a restore from the computer's own snapshot keeps the snapshot. Creating with a name the provider lacks fails and says where the name is available. Without `image`, a computer boots the provider's default. Private registry images need the pull access each provider already supports for its default image; for Modal, an `im-` ID built with `npm run build:modal-image` avoids registry credentials at boot.

A turn that runs as a Slack bot's work can list, use, watch or retire a computer outside a swarm only when that bot created it and no person's turn has used it. The first time a person's turn uses a computer, or a person's swarm takes it as its forum, its record is marked for good, so the bot loses it from then on. A computer a person's turn creates, including a subagent's own computer and a background job's computer, is marked when it is made, even if its first open fails. The process reaper then stops the background jobs the bot already started there and marks them reaped, on its next sweep (`PROCESS_REAPER_INTERVAL_MS`, 30 seconds by default). A stop that fails, or that a restart interrupts, is retried on the sweep after. The same rule stops a bot's jobs on a swarm's computers once the bot loses the swarm. Computers from earlier releases carry no mark until a person's turn uses them again, except computers the admin API created, which are marked on upgrade, and the forums of people's swarms, which a migration marks once at startup, as [Swarms](swarms.md) describes. Some bot work runs as a shared system actor rather than as the bot: a proactive channel wake that a bot's message prompted runs as the organization's ambient actor, and a bot-marked cron that runs as its channel runs as that channel's actor. Such work uses none of that actor's computers outside a swarm and changes none of its crons, loops, webhooks, monitor watches, deployments or shared artifacts. A swarm's board and worker computers follow the swarm's own rule in [Swarms](swarms.md). [Persistent subagent sessions](persistent-subagent-sessions.md) lists the turns that run as bot work.

Commands use `execute(command, sandbox_id?, credentials?, background?)`. Set
`background:true` for a detached job and a process ID. The short `purpose` is saved
with the job and displayed instead of the command; the raw command remains available
in expanded output. `timeout_seconds` is the foreground wall-clock timeout or the
background job lifetime. Background jobs require scoped, durable execution; disposable
scratch routing remains foreground-only.

In a shared conversation (anything other than the acting person's personal scope, or a
personal scope whose environment another conversation is attached to), a
command that names a personal, granted, connector, role-broker or org environment
credential runs on the turn's scratch computer instead of the conversation's computer,
including when it asked for the scoped computer or a `sandbox_id`. The scratch computer
is the ordinary per-turn one: same image, the turn's environment and capability tokens,
Files and skills, but none of the shared workspace's files. Only that
turn's commands run there. The result tells the model the command moved. Brokered org
service handles (`AGENT_CREDENTIAL_TOKEN`) carry no raw secret and stay on the requested
computer. In the acting person's own personal conversation, only a command that names a
saved file login moves to the turn's scratch computer, because a file login is the one kind
of credential that saves back. Token and environment credentials stay on the person's own
computer with its workspace. The owner's other runs, scheduled ones included,
use that same computer, so any of them can change the programs such a command runs.

A background job in a shared conversation that names such a credential, or in any
conversation one that names a saved file login, starts on its own job computer: a sandbox
record marked job-only, created on the conversation's provider. It
is not listed in the sandbox inventory, cannot be targeted with `sandbox_id` by execute,
files, apps or skills, cannot be made a default, and refuses `send_input`. Only the job's
own controls reach it: poll, stop, watch, the reaper and the web output pane, including
from a later deploy. The process reaper's sweep settles the job's exit and credential
write-back, then destroys the computer and deletes its record. A failed destroy, and a
computer left provisioning for over fifteen minutes, are retried every five minutes; a retire
is skipped if the computer's state changed after the sweep looked. A job computer's backing scope
is named `job-<id>`, and home snapshots and provider checkpoints skip those scopes, so nothing a
job writes to its home outlives the computer. A provider that cannot retire computers (Porter today) refuses such
jobs; the command must run in the foreground.

The `background` tool controls existing jobs with `poll`, `send_input`, `stop`, `list`,
`watch`, and `unwatch`. A job that names a saved file login runs on a job computer, so it
takes no `send_input`. When it saves that login's changes on exit, a bot's turn cannot stop
it.
Process IDs retain their durable saved target even after the scope default changes. Watches retain their durable monitor registration and wake this
conversation with output or exit. Provider loss or expiry can still interrupt a process.

Execution and process handlers retain existing command-policy, credential authorization,
and output-screening checks. Strict approvals use the called tool identity (`execute`,
a process action such as `background:poll`, or a lifecycle action such as `sandbox:retire`); a sandbox grant cannot
authorize commands. Transcript entries identify the called tool. Removed sandbox command
and process actions and `background start` are not aliases. No database migration or
backfill is needed; existing jobs remain controllable by process ID. Interrupted old tool calls may return an unsupported-action error and require agent recovery with the new tools.

## Local Browser Use handoff (Linux)

Pair one disposable browser with the tenant UUID, QM session ID, and owner's stable user UUID (the UUID in their `personal:` scope). Do not use a sign-in alias or display name. The owner can preview and take control of the same Chromium display that QM uses. A shared conversation or shared app does not grant access.

Run the worker as an unprivileged Linux user with working unprivileged user namespaces. Install `bwrap`, `Xvnc` (TigerVNC), ImageMagick's `import` with X11 support, `socat`, Chromium with its sandbox **enabled**, Node, and the browse Python environment (`browser-use==0.12.9`, `playwright==1.64.0`, `aiohttp`, `websockify`). Run `npm ci --prefix scripts/local-browser` for the worker's Node dependency. For the standalone viewer, install the [noVNC v1.6.0 source distribution](https://github.com/novnc/noVNC/releases/tag/v1.6.0) on the portal host. `QM_NOVNC_DIR` points to the trusted, read-only tree containing `vnc.html` (default `/usr/share/novnc`).

Set `QM_LOCAL_BROWSER_DIR` on core and portal to the same private socket directory, mode `0700`. It must be accessible to the same service UID on one Linux host. Containerized core and portal require an explicit read-only bind mount of that directory. Do **not** mount it into the everyday agent computer, expose it on the network, or make it world-readable. A root core process does not make it safe to run the browser worker as root.

```bash
install -d -m 700 "$QM_LOCAL_BROWSER_DIR"
/opt/browser-engine/venv/bin/python scripts/local-browser/worker.py \
  --directory "$QM_LOCAL_BROWSER_DIR" --tenant "$TENANT_UUID" \
  --owner "$PERSON_USER_UUID" --session "$QM_SESSION_ID" \
  --egress-proxy "$EGRESS_PROXY_URL" \
  --model-url "$CORE_URL/v1/browser-model/chat/completions"
```

`EGRESS_PROXY_URL` must be the operator's enforcing QM egress proxy, **not a general forward proxy**. The worker receives a short-lived, policy-bound egress credential from core. Chromium has no host network; its sole outbound path is this proxy. Private network destinations are denied even on a more permissive computer. The only model endpoint is the operator's fixed core broker. Do not pick either URL from chat, a task or page content. No browser-provider API key is used.

To give the browser a specific file, add `--file /path/to/practice.png` at startup. Only that file is staged read-only at `/uploads/practice.png`; no workspace or home directory is mounted. The operator can interrupt the worker to end the session. Otherwise it ends when the opening grant expires. There is no saved browser profile, schema migration or automatic forwarding to another host. Hard-killed workers may leave stale sockets; remove only that worker's directory after confirming the process has exited.

Ask QM to open the paired browser in its private chat. `GET /api/sessions/:id/computer/browser` returns `{"targets":[]}` until the worker has opened its display. Each active target has a string `id`, `label`, `previewUrl`, and `controlUrl`. The URLs are paths on the portal origin; use them as returned, with the owner's session cookie and no query parameters. A preview reads a fresh JPEG without taking control. Opening the control WebSocket gives one noVNC client exclusive input. Another viewer or QM gets HTTP 409 while a driver holds the lock. Closing the socket releases it. None of these requests starts a worker or falls back to a hosted service.

For the synthetic handoff test, use a disposable Postgres database server (the test harness creates databases), the current QM local sandbox image, a Python venv with the dependencies above, and the installed noVNC distribution:

```bash
DATABASE_URL="$TEST_PG_URL" LOCAL_SANDBOX_IMAGE="$TEST_IMAGE" \
  QM_BROWSER_QA_PYTHON="$VENV/bin/python" QM_NOVNC_DIR="$NOVNC" \
  node scripts/run-pg-tests.mjs --jobs 1 test/local-browser-live.test.ts
```

The test runs a private QM turn, the portal, the Browser Use SDK, and a second Chromium acting as the signed-in viewer. The model and form use synthetic data. It checks discovery before and after pairing, fresh previews, account and tenant isolation, refusal after adding a participant, takeover, and release. After a human submits the form, QM must read the original page nonce without navigating.

## Upgrade and rollback

Resources and explicit defaults are always enabled. At startup, a one-time, locked import adopts old routing entries, known session scopes, and provider records. It preserves existing defaults (including an explicit null), resource IDs, and original backing identities. It makes no provider calls or disk copies. Inferred resources start unverified; the completion marker is written last, so an interrupted import can be retried. Before writing adoption state, the import refuses any newly selected default whose provider is not configured, naming the affected scope and provider. Installations with the existing `explicit-defaults` marker have already completed this import.

The old routing table is retained only as upgrade input. It is never read when selecting a computer, and there are no routing-table write or migration endpoints. `SANDBOX_SCOPE_BACKENDS` is accepted only to interpret old bindings during the import; remove it afterwards. `SANDBOX_RESOURCES_ENABLED` no longer changes behavior.

Before upgrading from a release without resource-aware readers, drain its cores and workers. Rollback must use a resource-aware release that honors the permanent completion marker. A missing default after import means no default, not permission to recreate an old scoped computer.

Scoped commands require an explicit target or selected default. Disposable scratch computers use the selected computer's provider without reusing its disk or resource identity; with no selection they use the installation provider, without creating a default. An unavailable selected provider fails explicitly rather than substituting another provider.

To move work between providers, create a computer, restore the required work from git or Files, verify it, and select it as the new default. Selection does not copy files or migrate running jobs.
