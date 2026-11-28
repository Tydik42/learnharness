# Codex CLI

LearnHarness can use an installed Codex CLI's existing ChatGPT login. This is
separate from the built-in ChatGPT connection: enabling it does not open a browser,
register another OAuth client, import credentials, or ask for an API key.

## Setup

1. Install Codex CLI **0.166.0 or later** on the machine running LearnHarness,
   under the same operating-system user. Authenticate with ChatGPT in Codex
   outside LearnHarness if it is not already signed in.
2. Enable **Settings → Providers → External CLI → Codex CLI**. The provider is off
   by default. **Check again** reads the CLI account state and available models;
   it does not request a model response.
3. Select discovered Codex models for the strong, cheap and vision slots, or
   individual background roles. No model selections change automatically.

Only the CLI's ChatGPT login is accepted. API-key, external-token and other
account modes are refused before starting a thread. Your existing Codex plan
limits apply, including background jobs. LearnHarness does not estimate a dollar
price or promise additional quota. Account eligibility, model availability and
managed CLI requirements still apply.

The CLI must be discoverable through the server's `PATH` or common installation
locations. Windows requires a directly executable `codex.exe`; shell-only `.cmd`
launchers are excluded. GUI applications can have a different `PATH` from a
terminal. Authentication remains in Codex's configured credential store, including
its existing `CODEX_HOME` and token renewal.

Switching the provider off prevents new admissions and preserves model pins. It
does not sign out Codex or cancel already admitted work. Normal cancellation
interrupts only the owning LearnHarness thread. Other CLI instances, including
dictation integrations, retain their login and process state.

## History and networking

LearnHarness starts its own `codex app-server` process over private stdio, without
a shell or public listener. All model operations use `ephemeral: true` threads.
They do not become resumable Codex chats or appear in its thread history. The
learning transcript remains in LearnHarness. Relevant context still goes to
OpenAI; ephemeral threads do not mean offline processing or disable all native
Codex diagnostic/telemetry behavior.

The child inherits the launch environment, including `HTTP_PROXY`, `HTTPS_PROXY`,
`ALL_PROXY`, `NO_PROXY` and their lowercase variants. A launcher such as `vpn-run`
that exports these variables can wrap LearnHarness itself:

```bash
vpn-run npm run dev
```

For a desktop build, wrap its executable instead. Fully quit an existing desktop
instance before relaunching: Electron's single-instance handling can activate the
original process with its original environment. Bash aliases/functions do not
apply to a direct executable spawn. An executable wrapper on `PATH` can be used
when separate CLI routing is required; it must invoke the real binary by an
absolute path to avoid recursion.

For a prepared production build from source, start the server and desktop window
together from the repository root:

```bash
vpn-run npm run desktop:start
```

This waits for server readiness and uses the repository's existing profile.
Closing Electron stops the server it started. If LearnHarness is already running
on port 3000, it opens that server instead and leaves it running afterwards.
An existing server retains its original proxy environment; restart it through
`vpn-run` if it was originally started without the proxy.

To run only the server, use Next's generated standalone entrypoint. From the
repository root, with the default repository profile:

```bash
vpn-run env HOSTNAME=127.0.0.1 LH_DATA_DIR="$PWD/data" LH_AUTH_FILE="$PWD/auth.json" \
  node .next/standalone/server.js
```

Prepare a fresh build with `npm run build` and `node scripts/build-server.mjs`.
Use your existing absolute data/auth paths instead if they differ. The legacy
`npm start` runs `next start`, which warns about this project's standalone output.

Those commands start the web server only. To open the source build's Electron
window while that server is running, use another terminal in the repository:

```bash
vpn-run env -u ELECTRON_RUN_AS_NODE LH_DEV_URL=http://127.0.0.1:3000 \
  ./node_modules/.bin/electron .
```

The window connects to the existing server; no additional server or Codex login
is started by this command.

## Implementation

The shared engine factory routes `codex-cli` pins to the stream adapter. An
app-owned App Server connection multiplexes independent ephemeral threads for
foreground and background work, and shuts down after 30 idle seconds. Changed
launch environments retire the connection; a failed operation is not silently
replayed. Protocol errors never print token-bearing RPC bodies or CLI stderr.

Every model operation injects the authoritative native transcript with
`thread/inject_items`, preserving roles, call IDs, images, and available encrypted
reasoning signatures. There is no second persisted conversation or unstable
`thread/resume.history` dependency. This also covers restart, compaction, model
switches and delayed learner answers. Fresh threads and full replay have overhead;
no improvement in latency, cache hit rate or token consumption is promised.

Only events belonging to the turn returned by `turn/start` become new output.
Historical raw notifications and reasoning IDs already supplied in the input
are ignored. Replay also removes duplicate reasoning IDs left by older adapter
versions, without rewriting saved conversations or dropping learner-facing text.

Current LearnHarness tool schemas are registered in the `learnharness` namespace.
A matching `item/tool/call` request admits one tool to Pi, then interrupts the
Codex turn without acknowledging the call. Pi validates and executes the tool;
the next model operation receives its actual result. Questions therefore wait
for the learner in LearnHarness, not in a long-lived CLI tool request. Parallel
tool intents are serialized: later, unadmitted calls from the cancelled Codex
turn do not execute. Background call budgets and stop-after-submit remain owned
by Pi.

Process-local settings disable shell, web, apps, hooks, plugins, skills
instructions, goals and both native multi-agent implementations. Configured MCP
servers are disabled explicitly. Some native model catalogs require Code Mode
even when its feature flag is off; the CLI's native Code Mode host therefore
remains enabled. Its isolated JavaScript orchestration and clock helpers can be
present. LearnHarness's namespace is direct-only: its tools are exposed directly
to the model and excluded from nested JavaScript tool calls, preserving Pi's
execution and transcript ownership. The working directory is empty and threads
request read-only sandboxing. Native managed requirements can reject this setup.
This integration does not provide an independent OS security boundary.

Usage comes from the fresh thread's cumulative token totals, including partial
responses before interruption. Cached input is subtracted from fresh input;
reasoning is a subset of output. Only a native `modelContextWindow` report supplies
the context denominator; the catalog reports unknown limits and prices.
The same matching session report supplies the tutor's side-exchange context
budget. Retry may look through local pre-dispatch budget refusals, but never
through a real response without metadata or a compaction boundary.
An interrupted operation can finish before the CLI reports usage, so recorded
token totals can be incomplete; they are not a subscription-quota estimate.

Failures distinguish context overflow, usage/rate limits, authentication, model
availability and upstream HTTP failures using native error classifications.
Upstream diagnostic bodies, credentials and local paths are not shown.

## Verification

The normal test suite uses executable JSON-RPC fixtures, including the real chat
handler's question/answer flow across a CLI restart. With a compatible installed
CLI, an additional offline protocol gate runs native tool handling, replay,
account-independent proxy routing, usage and ephemeral-history checks:

```bash
node --import tsx scripts/smoke-codex-cli.mts
node --import tsx scripts/smoke-codex-cli.mts --code-mode
```

Both gates also drive the PDF reader's real text extraction and page rendering,
including image replay into Codex. The Code Mode variant uses a synthetic
catalog with Terra's required tool mode and executes a native host cell before
the direct LearnHarness tool flow.
Both variants also replay deliberately duplicated reasoning signatures and check
that historical notifications cannot become new assistant output.

This gate substitutes account admission and a local model/proxy fixture. It does
not exercise a real subscription, entitlement, hosted routing service or paid
inference. See OpenAI's [App Server reference](https://learn.chatgpt.com/docs/app-server)
and [authentication reference](https://learn.chatgpt.com/docs/auth).
