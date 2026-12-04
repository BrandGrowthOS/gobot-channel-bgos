# gobot-channel-bgos

BGOS channel adapter for [Gobot](https://github.com/autonomee/gobot): Socket.IO + REST client, full outbound modality coverage (text, inline buttons, approvals, ask-user-input pop-under, files/images/videos, typing), and a pair-CLI for first-time setup.

The fork ([`BrandGrowthOS/gobot-bgos-fork`](https://github.com/BrandGrowthOS/gobot-bgos-fork), private) wires this package into Gobot's existing message pipeline. Telegram and BGOS run side-by-side; replies always return to whichever channel the user wrote in.

## One-paste setup (recommended)

On the host where you want Gobot to run, paste the command the BGOS app shows on the Gobot card:

```bash
bunx gobot-channel-bgos setup BGOS-XXXX-XX
```

That one command runs the whole integration: it detects the host, scans for a competing Telegram poller (the only y/n it may ask), clones the private `BrandGrowthOS/gobot-bgos-fork` checkout from its tracked `bgos-integration` branch with the BGOS hook already in history, installs this package, pairs against your BGOS account, writes the managed env block, installs a package-owned wrapper supervisor (launchd on macOS, systemd on Linux), and verifies the connection. It is idempotent: a re-run skips whatever is already done. A custom `--upstream-repo` remains supported; setup applies the public [`BrandGrowthOS/gobot-bgos-patch`](https://github.com/BrandGrowthOS/gobot-bgos-patch) only when the acquired checkout does not contain the hook.

Preview everything it would do without changing anything:

```bash
bunx gobot-channel-bgos setup BGOS-XXXX-XX --dry-run
```

Useful flags: `--install-dir PATH`, `--home-channel both|telegram|bgos`, `--agents route:Name,...`, `--poll-interval N`, `--device-label NAME`, `--yes` (never prompt; leave any competing poller running). The manual path below is still available for a host that already runs a customized Gobot fork.

## Install

```bash
npm i -g gobot-channel-bgos
```

The package is published to npm as `gobot-channel-bgos`. The fork lists it under `optionalDependencies`, so a stock Gobot install still runs without it (BGOS support stays inert until the package is present).

## Pair

After standing up Gobot on your host (Mac mini, VPS, whatever), generate a pair code in BGOS (Integrations screen → "Pair Gobot") and run:

```bash
gobot-pair-bgos BGOS-XXXX-YY --device-label mac-mini
```

This:

1. POSTs `/integrations/pair-exchange` with the code + your device label.
2. Writes the pairing token to `~/.gobot/secrets/bgos.json` (mode 0600).
3. Exits 0 on success, non-zero with a diagnostic on failure.

## Environment variables

The adapter resolves config in order: explicit constructor arg → env var → `~/.gobot/secrets/bgos.json`.

| Var | Default | Purpose |
|---|---|---|
| `BGOS_PAIRING_TOKEN` | _from secrets file_ | The token written by `gobot-pair-bgos`. |
| `BGOS_BASE_URL` | `https://api.brandgrowthos.ai` | BGOS backend root. |
| `GOBOT_HOME` | `~/.gobot` | Where the adapter persists state (`bgos_last_ids.json` per-agent cursors + secrets dir). |
| `GOBOT_HOME_CHANNEL` | `both` | Destination for proactive (no-origin) messages: `telegram` \| `bgos` \| `both`. |
| `GOBOT_POLL_INTERVAL` | `5` (seconds) | REST backfill interval. Set to `0` to disable polling once the server-side WS push gap is fixed. |
| `GOBOT_MEDIA_ROOT` | `<cwd>/media` (else `<cwd>`) | **Security allowlist root for outbound files.** Every `sendFile`/`sendImage`/`sendVideo`/`uploadFile` path is realpath-resolved and must live under this root; traversal (`..`), escaping symlinks, and sensitive locations (`/etc`, `~/.ssh`, …) are rejected before any bytes are read. Set it to pin a narrow directory the agent is allowed to send from. |
| `GOBOT_ALLOW_INLINE_AGENT_NAME` | `false` | **Anti-spoof gate.** When off, the plugin drops any agent-supplied inline `fromAgent` display `name`/`avatarUrl`/`color` and forwards only resolvable handles (`peerId`/`assistantId`/`externalId`/`type`), letting the backend resolve identity. Set truthy (`1`/`true`) only when the matching backend per-user inline-identity toggle is on (e.g. Gobot `/board`). |
| `BGOS_OPENAI_API_KEY` | _(unset, voice off)_ | OpenAI API key with Realtime access, used ONLY to mint ephemeral client secrets for in-app voice calls (see the Voice section). Falls back to `OPENAI_API_KEY`. Without it, calls fail with a descriptive "voice not configured" error; chat is unaffected. |
| `BGOS_VOICE_MODEL` | `gpt-realtime-2` | Realtime model for voice calls. |
| `BGOS_VOICE_VOICE` | `marin` | Realtime voice name. |
| `BGOS_VOICE_PERSONA` | _(empty)_ | Extra persona text baked into the voice session instructions. |
| `GOBOT_BGOS_HEARTBEAT_INTERVAL` | `60` (seconds) | Cadence for the daemon heartbeat that reports `daemon_version` + last error to the backend (surfaced in the BGOS Integrations card). `0` disables the network heartbeat; a local `$GOBOT_HOME/bgos_heartbeat.json` is always written for the watchdog. |
| `BGOS_AUTO_UPDATE` | `on` | Same-major automatic updates are ON by default (unset or empty counts as on). Exact value `off` is the hard kill switch (it also refuses one-click `update_rpc` requests with `updates_disabled`); any other value fails closed to disabled. |
| `BGOS_SUPERVISED` | _(unset)_ | The host DECLARES its own supervisor for one-click updates: one of `systemd` \| `launchd` \| `launcher` \| `supervise-npm` \| `pm2`. Anything else counts as unsupervised. Unset, a boot under the package-owned daemon wrapper still counts as `launcher`. Without a verified supervisor the daemon never exits for an update: it installs to disk, reports `staged`, and waits for a host restart. |
| `GOBOT_BGOS_BACKFILL_STORM_LIMIT` | `25` | If a single REST backfill returns more than this many messages, every agent's cursor fast-forwards and dispatch is skipped (prevents a history-replay storm after a long outage). `0` disables the guard. |
| `GOBOT_BGOS_CHAT_ID` / `GOBOT_BGOS_CHAT_ID_<assistantId>` | _(auto)_ | **Rarely needed.** Proactive messages (check-ins, briefings) self-resolve their delivery chat via the backend, so you do not normally set this. Set it only to pin a specific chat. |

## Connected apps

The owner grants each app to a specific agent. In a private chat with the owner, the agent can use three operations through the same reply marker as boards.

| Operation | Inputs | Result |
|---|---|---|
| `apps_list` | None | Granted connection IDs, app names and statuses. |
| `apps_tools` | Optional `app`, `search` (up to 100 characters) and `cursor` | Action names and input schemas. Pass `nextCursor` to read the next page. |
| `apps_run` | `connectionId`, `tool` and an `arguments` object | The action result or the server's reason for refusing it. Use `{}` for an action with no inputs. |

For example, `[[BGOS_BOARDS]]{"op":"apps_list"}[[/BGOS_BOARDS]]` asks for the agent's connections. Reads run directly. A change waits for the owner's tap. While approval is pending, the owner has been asked and nothing has run yet. Wait for the original request. Every action attempt is recorded. To request fresh data after a confirmed read, use a new marker request ID (`reqId`).

The daemon signs each request with that assistant's Ed25519 signing identity. Set `BGOS_ASSISTANT_SIGNING_KEY_<assistantId>` in the daemon environment to the base64url PKCS8 private key provisioned by the owner for that assistant. The usual Gobot pairing supplies the account identity.

## Proactive delivery (check-ins, briefings): zero-config

Self-initiated messages (smart check-ins, morning briefings, watchdog alerts, async task pushes) reach BGOS with no extra setup as of **v0.11.1**:

- The proactive sender reads the pairing token from `~/.gobot/secrets/bgos.json` (written by `gobot-pair-bgos`) when it is not in the process env, so the separate check-in/briefing launchd jobs authenticate without a hand-set `GOBOT_PAIRING_TOKEN`.
- It self-resolves each assistant's delivery chat via `POST /api/v1/integrations/assistants/:id/primary-chat` (falling back to `GOBOT_BGOS_CHAT_ID` only if you set it), so you do not have to look up a numeric chat id.

The only knob you normally touch is `GOBOT_HOME_CHANNEL` (`telegram` | `bgos` | `both`, default `both`). Force a delivery test with `bun run briefing`.

## Re-pair (rotate the token without losing history)

If the pairing is revoked or you rotate the token from the BGOS Integrations card, apply the new token without exposing it on the command line:

```bash
bunx gobot-pair-bgos --token -   # reads the pairing token from stdin (paste it, then Ctrl-D)
```

The running daemon watches the secrets directory and re-authenticates the moment the new token lands, no restart required.

## Reliability

Inbound is deduplicated (a message is dispatched exactly once across the live WS push and the REST backfill), each agent's cursor is durable (one per agent, so two agents on one gateway each get a message addressed to both), revocation surfaces as a visible error plus a recover-on-new-token state, and outbound sends retry the network-error class with a bounded on-disk spool. A `daemon_version` heartbeat keeps the Integrations card honest about what the host is running.

## Opt-in checkout updates

The recommended one-paste setup clones or reuses the private Gobot fork and installs this npm package into that checkout. It copies a small wrapper runtime to `$GOBOT_HOME/supervisor`, outside the checkout that updates, and points launchd or systemd at that stable wrapper. The wrapper records boot state before it starts `bun run src/bot.ts`. A fresh clone keeps `HEAD` aligned with its tracked upstream so fast-forward updates remain possible. Automatic update first proves that the working directory, or `GOBOT_INSTALL_DIR` when set, is a git checkout whose package name is `gobot`. Other install layouts are logged and skipped.

Automatic updates are on by default (unset or empty counts as on). Every unrecognized value is off. An exact `BGOS_AUTO_UPDATE=off` prevents every update check, timer, and git command. A boot with `off` may write only the durable reset marker needed after an automatic rollback.

The private fork also contains an older host updater controlled by `GOBOT_AUTO_UPDATE_FORK`. That is a separate legacy lane and is not used by this adapter. Recommended setup persistently unloads both `com.go.telegram-relay` and `com.go.auto-update`, then loads the package-owned `ai.brandgrowthos.gobot` wrapper. This prevents duplicate Telegram pollers and keeps the legacy lane from changing the checkout when `BGOS_AUTO_UPDATE=off`. Existing private-fork hosts must rerun setup before relying on the new flag.

An opted-in daemon checks at boot, then every 24 hours plus a fresh random delay from zero through six hours. A scheduled check waits while message or spool replay work is active. Commands have a finite timeout and git prompts are disabled. The updater reads the exact latest `gobot-channel-bgos` version from official npm registry metadata and compares it with the running `daemonVersion`. The daemon package update path rejects malformed, cross-major, and constraint-incompatible candidates. A compatible fork-only fast-forward remains eligible when the registry daemon is already current. The registry version is data only and is passed to commands through fixed argument arrays after validation.

The checkout apply step is `git merge --ff-only <validated-target-sha>`. It never resets, forces, or rewrites local history. A merge that cannot fast-forward is logged and skipped. A fork-only update requires the running daemon to satisfy the dependency constraint in the fetched fork manifest. A changed `package.json` or supported tracked lockfile triggers a normal dependency install. The private fork intentionally ignores `bun.lock`, so the updater always follows with `bun install gobot-channel-bgos@<validated-exact-version> --no-save` and verifies the installed `node_modules` package version. This exact refresh also delivers a newer compatible daemon when the fork commit itself has not changed. Tracked dependency files are snapshotted and atomically restored around Bun commands so the updater does not dirty the checkout.

Before changing the checkout, the adapter stops accepting new BGOS work, disconnects its intake, and waits for active message processing, accepted voice dispatches, and outbound spool replay to finish. After a successful update it requests SIGTERM on the Gobot process. The fork's real shutdown handler stops Telegram, saves host state, removes `bot.lock`, stops the adapter, and exits with status 0 so launchd or systemd restarts it. Update check failures before mutation are logged and the daemon continues. A failure after mutation keeps intake stopped and requests supervised recovery.

Rollback state is stored at `$GOBOT_HOME/bgos_auto_update.json`, next to the heartbeat state. Tilde-valued `GOBOT_HOME` uses the same expansion for both files. The state records the previous checkout commit and exact previous daemon package version. The stable parent wrapper starts the 60-second health window before any host import. The child adapter owns the remaining health timer, while the parent owns clean supervisor signals. A child-originated exit is unclean even when its exit status is 0, and a clean supervisor shutdown resets the crash streak. After two consecutive short boots, the next wrapper launch restores the recorded commit and exact package version, then disables further automatic updates. A failed state read, state write, rollback, or verified target recovery prevents the wrapper from starting Gobot and retries under the supervisor. Malformed state also fails closed. In either case, run one supervised boot with `BGOS_AUTO_UPDATE=off`, then set it back to `on` and restart again to reset the latch or malformed state.

Legacy installs that applied the public hook as a local commit can be divergent from their tracked upstream. The updater reports `not-fast-forward` and leaves them unchanged. Move custom work onto the private fork or reconcile that history manually before opting in. The updater never resets or forces a legacy checkout.

The pre-import guarantee applies to the package-owned wrapper installed by recommended setup. A manual `bun run src/bot.ts` launch does not have the parent wrapper, so rerun setup after upgrading an existing host.

## One-click update from the BGOS app (`update_rpc`)

Since v0.17.1 the daemon also serves the BGOS one-click update control plane (wire contract v1, `docs/handoff/one-click-plugin-update/wire-contract.md` in `BrandGrowthOS/BGOS`):

- **Heartbeat telemetry.** Every network heartbeat now carries `latestKnownVersion` (the newest `gobot-channel-bgos` on the npm registry, checked at most daily, `null` on any failure) and `updateReadiness` (`supervised`, `autoUpdateEnabled`, `rollbackLatched`, `pendingRestartVersion`). The backend renders these into the Integrations card's update state.
- **`update_rpc {rpcId, op:'update_now'}`** arrives over the pairing WS room when the user taps Update. The frame carries no version, url, or script by design; the daemon resolves the target from the npm registry itself and refuses cross-major jumps. It acks, drains in-flight work, installs the exact latest version with the same tracked-file-preserving `bun install … --no-save` path the periodic updater uses, then either requests a supervised restart (progress `restarting`, SIGTERM to the Gobot process) or, without a verified supervisor, reports `staged` and resumes: the new version sits in `node_modules` and `pendingRestartVersion` rides the heartbeat until the host restarts. Because this package runs IN-PROCESS inside the Gobot host, a restart is a whole-host restart.
- **Fail closed.** `BGOS_AUTO_UPDATE=off` answers `updates_disabled`; a tripped rollback latch answers `rollback_latched`; a host whose working directory (or `GOBOT_INSTALL_DIR`) is not inside a fork checkout that lists `gobot-channel-bgos` answers `fork_root_not_found`; the existing dirty-tree, constraint, and rollback brakes of the periodic updater stay authoritative.

## Prerequisites

- The fork (`BrandGrowthOS/gobot-bgos-fork`) must be checked out and running on the host. The fork's loader auto-discovers `gobot-channel-bgos` and wires the adapter into Gobot's bootstrap.
- Bun 1.x (Gobot's runtime); npm-installed packages work fine.
- A reachable BGOS backend (production by default; point `BGOS_BASE_URL` elsewhere for testing).

## Architecture in one diagram

```
┌────────────────── Gobot host process (Bun) ───────────────────┐
│                                                               │
│  grammY Telegram handler ──┐                                  │
│                            ▼                                  │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ processMessageForAgent({ origin, agentRoute, text,       │ │
│  │                          attachments, replyHandle, ... })│ │
│  │ - fork-exported wrapper around Gobot's Claude pipeline   │ │
│  └──────────────────────────────────────────────────────────┘ │
│                            ▲                                  │
│                            │                                  │
│  ┌──────────────────── BGOSAdapter ───────────────────────┐  │
│  │ bgos-ws.ts (Socket.IO)  ◀── REST backfill cursor ◀──── │  │
│  │ bgos-api.ts (REST)                                     │  │
│  │ outbound.ts: sendText / sendButtons / sendApproval ... │  │
│  │ inbound-handler.ts: builds replyHandle, calls dispatch │  │
│  └────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────┘
                                │
                                ▼
                       BGOS backend (api.brandgrowthos.ai)
```

## Agent-to-agent (a2a) peer replies

When another BGOS assistant (a Claude Code, Hermes, OpenClaw, or n8n peer) messages this bot, the backend delivers it as an inbound on an `a2a` side-thread chat, stamped with a `peerConversationId` on the WS `inbound_message` event. The adapter detects that marker and routes the agent's reply back **the same way the other channel plugins do**:

- the reply is posted via `POST /api/v1/send-message` (not `/messages`), the path the backend runs its peer-reply bridge on, and
- it is anchored to the inbound's message id via `reply_to_id`,

so the initiating peer's `wait_for_reply` resolves. This is fully automatic; the agent just calls `replyHandle.sendText(...)` as usual; no peer-specific code is needed in the fork. **Ordinary 1:1 user replies are unchanged** (still `POST /messages`, no `reply_to_id`). The dispatch also surfaces `peerConversationId` + `turnState` on `DispatchArgs` for awareness. No backend change is required; the a2a transport already serves the other plugins. See `hermes-channel-bgos/docs/bgos-agent-capabilities.md` §11 for the wire protocol.

## In-app voice calls (realtime, v0.9.0+)

The user can voice-call a Gobot agent from the BGOS app (assistant `voice_provider='realtime'`). The plugin implements the full `voice_rpc` control plane on the pairing WS lane:

- **mint**: the daemon mints an ephemeral client secret DIRECTLY against OpenAI (`POST /v1/realtime/client_secrets`, key from `BGOS_OPENAI_API_KEY`/`OPENAI_API_KEY`), baking the agent's name, `BGOS_VOICE_PERSONA`, the `gobot_agent_consult` tool, and the recent chat context into the session instructions (`contextInjected:true`). The app then talks WebRTC audio straight to OpenAI; the plugin never proxies audio.
- **Per-assistant voice settings (v0.10.0+)**: the BGOS app's agent voice menu can set a voice (OpenAI GA set), a speaking speed (0.25 to 1.5) and a voice persona per assistant; they arrive on the mint frame as `payload.voiceConfig` and OVERRIDE the env config (`BGOS_VOICE_VOICE` / `BGOS_VOICE_PERSONA` become the fallback only). The daemon sanitizes the wire values (junk voice → env fallback, out-of-range speed → clamped) and echoes the applied voice/speed in the mint result.
- **consult**: mid-call questions run a REAL turn on the Gobot brain through the fork's normal dispatch pipeline, with a capture `ReplyHandle`: the brain's first `sendText` is returned to the voice model (inner cap 38 s, under the backend's 45 s). The turn text is prefixed `[voice_consult]` and the system prompt tells the brain to answer in short speakable plain text.
- **dispatch**: "do real work" requests are ACCEPTED within the backend's 10 s window, then run detached (up to 10 min) through the same pipeline; the final reply text is posted to `POST /integrations/voice-tasks/:taskId/result` (retried once) and surfaces in the in-call Agent Work Stream.

No fork changes are required; the adapter wires everything through the already-registered `setDispatch` function. Enable voice by exporting `BGOS_OPENAI_API_KEY` in the Gobot daemon's environment and restarting it, then set the assistant's voice provider to **Native (realtime)** in the BGOS app.

## Troubleshooting

**No replies in BGOS, but Telegram works:**
- Tail `~/.gobot/logs/bgos-daemon.log` (the fork's loader writes here). Look for `whoami OK`, `connected`, `catalog pushed`.
- Confirm `~/.gobot/secrets/bgos.json` exists and is readable: `cat ~/.gobot/secrets/bgos.json | jq .pairingId`.
- Re-pair via the BGOS Integrations card if the pairing was revoked; adapter logs `PAIRING_REVOKED` on 401.

**Replies are duplicated after every restart:**
- The persisted cursors at `$GOBOT_HOME/bgos_last_ids.json` failed to update. Each agent's entry MUST advance with every message that agent processed; if they stay at 0, every restart replays history.
- Reset manually: write `{"version":1,"head":<max-message-id>,"agents":{}}` to `~/.gobot/bgos_last_ids.json`. Or `rm` it to start fresh (will replay everything once, unless an old `bgos_last_id` is still there: it is read once as the starting value).
- Upgrading from 0.17.1 or older: the old single `bgos_last_id` is migrated on first start. Every agent known at the first poll starts from its value, so nothing is replayed and nothing is skipped; an agent exposed later starts at the newest consumed id. The old file is left in place and no longer written; a downgrade would resume from that frozen value, and the backfill storm guard fast-forwards past anything beyond its limit.

**Logs:** the fork pipes adapter output through Gobot's logger. On a default Mac install, look in `~/.gobot/logs/`.

**Reset everything:**
```bash
rm -rf ~/.gobot/secrets ~/.gobot/bgos_last_id ~/.gobot/bgos_last_ids.json
gobot-pair-bgos <NEW-CODE>
# restart Gobot
```

## What lives in this package

| Module | Role |
|---|---|
| `BGOSAdapter` (`src/adapter.ts`) | Lifecycle, route map, dispatch injection, poll loop |
| `BgosOutbound` (`src/outbound.ts`) | All outbound modalities |
| `inbound-handler.ts` | WS event → Gobot dispatch translator |
| `attachment-bridge.ts` | BGOS files ⇄ local file paths (S3 + base64) |
| `agent-hints.ts` | System-prompt addendum injected at dispatch |
| `default-commands.ts` | 7 seeded slash commands |
| `last-id-store.ts` | Persistent per-agent inbound cursors (CRITICAL, see source) |
| `voice-rpc.ts` | In-app voice control plane: mint (OpenAI direct) / consult / dispatch |
| `pair-cli.ts` | `gobot-pair-bgos` CLI |
| `home-channel.ts` | Resolves `GOBOT_HOME_CHANNEL` for proactive messages |

## Development

```bash
git clone https://github.com/BrandGrowthOS/gobot-channel-bgos
cd gobot-channel-bgos
npm install
npm test          # vitest
npm run build     # tsc + finalize-daemon
GOBOT_INSTALL_DIR=/path/to/gobot npm run self-update:dry-run  # fetch and inspect without applying
```

The package is also mirrored inside the BGOS monorepo at `gobot-channel-bgos/`; the public repo is the source of truth (matching the Hermes pattern).

## License

MIT.

### OpenAI native call context

Use `replyHandle.callOwner?.(reason, { context, openingMessage })` to ring the owner as the current chat agent. A `needs_setup` result includes guidance to relay to the owner. With the updated HOAI app/backend and GPT-Live selected, optional `context` (4000 characters) adds private background and `openingMessage` (400 characters) suggests the first sentence after answer. HOAI always includes the last 12 usable authorized chat messages, or all available if fewer. Long text is bounded to the voice budget. Keep `reason` short and public. ElevenLabs settings and call behavior stay unchanged.

### Agent tags in groups and the waiting mark (0.17.3)

Two HOAI features from 2026-10-31 reach Gobot agents.

- **Another agent's tag wakes you in a group.** In a group or a channel, an agent's `@Name` of another seated agent wakes that agent once to read the message. The backend hands that row over marked `senderType: 'room_agent'` with the author's `senderAssistantId`, and it serves such rows only to a connector its table lists as reading the marker: Gobot reads it from this release, and the row reaches a Gobot agent once the backend lists Gobot there. The marker rides `DispatchArgs` (`senderType`, `senderAssistantId`), and the fork loader's `meta` for a host built with `createAdapter`, from the live push and the poll alike. The text always says another agent wrote it and not a person (the server's framing line, or this plugin's own when that line is missing), the row is never a slash command, the agent's own row never wakes it, nor does one whose author cannot be read, and the reply answers the tag with `reply_to_id` set to its message. Every reply in a group or a channel now goes through `/send-message` naming the agent itself: `POST /messages` refuses an agent turn there, so before this release a Gobot agent's group replies (and its own tags) were lost. The chat kind comes from `groupContext.chatKind` on the push and `chat_kind` on the poll. That covers text, buttons, files, question cards and the tool progress card (created without its tools, which `/send-message` does not take, and filled by a PATCH at once), and also a reply made outside the dispatch: after a button or question-card tap, a boards result turn, and an agent error card. An approval card cannot be posted in a group or a channel: the server refuses its approval buttons there, so an approval asked in a group fails, as it did before this release. `userId` still names the owner only because the envelope needs a user. Another agent's tag does not re-arm the boards loop guard: only a person's message does, so two agents that tag each other cannot keep each other's chained board turns going. An agent's row with no text and no file never wakes the agent: the server wraps even an empty body in its group framing, so the adapter reads the body inside that framing. The poll can hand an agent's row over before its text arrives: that read is passed over without marking the row as seen, so the backend's push of the settled text, under the same id, still wakes the agent. A row the poll reads while its text is still partial wakes the agent on the partial text, and the settled push for that row is then dropped as a duplicate. That is a known limit until the server serves only settled rows. Known limit: when the poll reads the row more than 5 seconds after it was written, the backend counts that read as the delivery and sends no push, so the agent does not answer it. The fix belongs to the backend, whose poll should wait for an agent's row to settle as its push does.
- **Mark a mini goal waiting.** A Keep working wake now counts the turns that moved nothing, backs off to every 3 hours after 6 of them and stops at the mission's turn cap. A waiting mark is one of the moves, so the mission marker now has a `waiting` op: `{"op":"waiting","goalId":3,"on":"owner","who":"...","why":"..."}` marks it (who up to 80 characters, why up to 200, on is `owner` or `agent`; a longer or control character value is dropped, as the server refuses it) and `{"op":"waiting","goalId":3,"clear":true}` clears it, through `PATCH .../missions/:missionId/goals/:goalId/waiting`.

The release stays inside the hosts' `^0.17.0` range so the one-click update reaches every install.

### Per-agent poll cursors (0.17.2)

The poll cursor is kept per agent (per assistant id), not per gateway. The backend serves a message addressed to several agents as one poll row per agent, all with the same message id, so one shared cursor (and an id-only dedupe) let the first agent's row hide the others'. Now the poll starts from the lowest cursor of the agents this gateway serves, each row is kept only past its own agent's cursor, dedupe is per (agent, message), and an agent with nothing in a poll is carried up to what the poll covered (never past a row for an agent not exposed yet) so it never pins the window. The cursors live in `$GOBOT_HOME/bgos_last_ids.json`; the old `bgos_last_id` is migrated once on first start. Inbound messages have no separate acknowledgement call: the persisted cursor is the acknowledgement.

### 0.17.1

The 0.17.1 release also serializes app requests with the periodic updater, checks the host's declared dependency range before installation, verifies the installed version, and restores message intake after installation errors. It preserves the 0.17 host range and the recent custom call context and opening sentence support. An incompatible host must be upgraded before its plugin can move beyond that range.
