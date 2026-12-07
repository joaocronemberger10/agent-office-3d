# OpenBot integration

Watch your [OpenBot](https://openbot.run) agents work in the 3D office: who is at their
desk, who is working, and who is stuck waiting for you.

This is a second provider alongside Claude Code. It works differently, because OpenBot
works differently, and it is worth understanding the difference before you install it.

## Why a bridge instead of hooks

Claude Code pushes hook events. OpenBot has no activity webhook — its status webhooks
are for the `status.openbot.run` page, not for your agents. What it does have is the
**Local scripts API**: an HTTP listener on `127.0.0.1` that scripts on the same machine
can call ([OpenBot docs](https://github.com/nightly-labs/openbot/blob/main/docs/automation.md)).

So this integration has two halves:

| Half | What it is | What it sees |
| --- | --- | --- |
| `integrations/openbot/bridge.mjs` | a small process that polls the Local scripts API | who exists, and who is blocked on a person |
| `integrations/openbot/notify.mjs` | a one-shot command the agent itself runs | a turn starting and finishing |

The bridge alone cannot see a turn: `GET /v1/agents` returns the roster, not a live
status. That is why the agent reports its own turns with `notify.mjs`. Without that,
agents still appear and still raise their hand, but they never show as "working".

## Requirements

- OpenBot running, and the bridge running **on the same machine as the OpenBot host**,
  as the OS user that runs OpenBot. For a self-hosted server this means on the server
  itself: it has no inbound port, so nothing can reach it from outside.
- **Local scripts** turned on for each agent you want to see: in OpenBot, open the
  agent's settings → **Permissions** → **Local scripts**. It is off by default and is
  per agent. An agent cannot turn it on for itself.
- Agent Office 3D set up (`npm run setup`), so `~/.agent-office-3d/config.json` exists.

The bridge needs nothing else: it reads OpenBot's `url` and `token` files itself, on
every cycle, so an OpenBot restart (which changes both) is handled without a restart of
the bridge.

## Run the bridge

```bash
node integrations/openbot/bridge.mjs
```

Useful flags: `--verbose` (log every event), `--pending-ms` (how often to check who is
waiting, default 3000), `--roster-ms` (how often to list agents, default 15000),
`--once` / `--cycles <n>` (bounded runs, for testing).

If the office runs on an interface other than loopback — on a headless server, for
example, bound to a Docker bridge so a browser in a container can open the page — set
`AGENT_OFFICE_HOST` to that address for the bridge and for `notify.mjs`. Only an IP
literal is accepted; a name falls back to `127.0.0.1`, so a hijacked variable cannot
send your agents' activity somewhere else. The office itself needs `--host <address>
--allow-remote` to bind there.

To keep it running on a Linux server, a user unit is enough:

```ini
# ~/.config/systemd/user/agent-office-openbot.service
[Unit]
Description=Agent Office 3D — OpenBot bridge
After=network.target

[Service]
ExecStart=/usr/bin/node %h/agent-office-3d/integrations/openbot/bridge.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now agent-office-openbot
```

## Show turns: have each agent report its own

An OpenBot routine is a schedule plus one instruction — it has no command steps — and
most work reaches an agent as a message anyway, not as a routine. So the instruction to
report belongs with the agent, where it covers every turn.

Give the host a short wrapper so the command the agent runs stays readable, and so the
office address lives in one place:

```sh
sudo tee /usr/local/bin/office-notify >/dev/null <<'EOS'
#!/bin/sh
exec env AGENT_OFFICE_HOST=127.0.0.1 /usr/bin/node \
  /path/to/agent-office-3d/integrations/openbot/notify.mjs "$@"
EOS
sudo chmod 755 /usr/local/bin/office-notify
```

Then add a section to the agent's instructions (its `AGENTS.md`, or the routine's
instruction if you only care about routines), with that agent's own id:

```markdown
## 3D office

When you START any work, run:

    office-notify --event turn.start --agent <agent-id> --quiet

When you FINISH, run:

    office-notify --event turn.end --agent <agent-id> --quiet

This only lights up your avatar in the team's 3D office. Do not mention it in your
replies. If the command fails, ignore it and carry on.
```

`--agent` also takes the name shown in OpenBot, but the id is stable across renames.
`--detail` adds a short label (the routine's name, say) — never anything private.
`notify.mjs` prints one line and exits 0 whatever happens, so a turn never fails
because the office is down.

Agent ids come from the Local scripts API:

```sh
curl -sH "Authorization: Bearer $(cat <userData>/automation/token)" \
  "$(cat <userData>/automation/url)/v1/agents"
```

## Events and what they do to the office

The bridge and `notify.mjs` post an `IngestEnvelope` to
`POST /api/events/openbot`. `server/adapters/openbot/normalize.ts` re-validates every
field and maps it:

| Bridge event | Office event | The agent... |
| --- | --- | --- |
| `agent.online` | `session.start` | walks in and takes a desk |
| `agent.offline` | `session.end` | leaves |
| `turn.start` | `prompt.submit` | starts working |
| `turn.end` | `turn.stop` | finishes, celebrates, goes idle |
| `turn.error` | `turn.error` | shows an error |
| `wait.approval` | `permission.request` | raises its hand for a permission |
| `wait.question` | `notification` (`agent_needs_input`) | raises its hand with a question |
| `wait.browser` | `notification` (`elicitation_url_dialog`) | raises its hand for a browser takeover |
| `wait.end` | `permission.resolved` | goes back to work |
| `task.created` / `task.completed` | the same | updates its current task |

The hand goes down only when **nothing** is pending for that agent: answering one of two
open questions leaves it waiting.

## Privacy

The bridge reads two routes, and from their answers only four things ever leave the
machine's loopback interface: the **agent id**, the **agent name**, an **opaque request
id** (kept in memory, never sent) and the **category** of an approval, such as `bash`.

Never read, never sent: approval commands, working directories and reasons, question and
answer texts, chat history, browser content, model output. `GET /v1/agents/:id/pending`
returns some of those fields; the bridge drops them, and the adapter drops them again
even if someone posts a raw payload to the service directly (`tests/openbot-adapter.test.ts`
asserts this with a payload full of secrets).

Both routes the bridge polls are documented by OpenBot as not counting against its
request limit, so polling does not eat your agents' quota.

## Limitations

- **No tool-level detail.** The office shows working, waiting, done and error. It does
  not show which tool an agent is using, because the Local scripts API does not expose
  it. OpenBot's own Team API does, over the `openbot-team-v1` WebSocket subprotocol, but
  that protocol is versioned and frozen per release and would break on upgrades.
- **Turns are self-reported, so they are not guaranteed.** The agent runs the command
  because its instructions say to; a model that forgets, or a turn that ends in an
  error, leaves the office without the matching event. The bridge's own signals (who
  exists, who is blocked) do not depend on the agent and are reliable. An agent stuck
  on "working" falls back to "unknown" by itself after a while.
- **A rename takes effect on the next event** for that agent, so renaming does not reset
  an agent that is mid-turn.
- **Request ids do not survive an OpenBot restart**, so a hand raised before a restart
  is re-raised as a new request afterwards.

## Two deliberate differences from `docs/adapters.md`

1. **This adapter sets `agentName`.** The adapter rules say not to, because Claude Code
   sessions have no names and the engine invents friendly ones. OpenBot agents are named
   by you — seeing "Lescano" and "Jéssica" at their desks is the whole point here — so
   the name travels with the event.
2. **It uses a new event kind, `permission.resolved`.** When a pending request
   disappears, the bridge knows the person answered it but not whether they allowed or
   denied it. Reusing `permission.denied` would put a denial that may never have
   happened in your activity log, so the engine gained one honest kind that means
   "answered, back to work".

## Troubleshooting

| What you see | What it means |
| --- | --- |
| `No Local scripts endpoint in ...` | OpenBot is not running, or no agent has **Local scripts** on. |
| `The office service is not reachable` | `npm start` is not running in the agent-office-3d folder. |
| `The office refused the event (HTTP 401/403)` | The token in `~/.agent-office-3d/config.json` does not match the running service. |
| An agent never appears | Its **Local scripts** permission is off, or the bridge runs as a different OS user. |
| An agent appears but never works | Its instructions have no `office-notify` section, or it skipped the command. |
