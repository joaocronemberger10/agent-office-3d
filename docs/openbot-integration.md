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
| `integrations/openbot/turns.mjs` | a read-only query against OpenBot's own database | a turn starting and finishing |
| `integrations/openbot/notify.mjs` | a one-shot command, for anything the bridge cannot see | whatever you report by hand |

The API has no live status: `GET /v1/agents` returns the roster and nothing more. But
OpenBot keeps its state in SQLite, in two projections that together describe every
turn — routines, messages from another agent, anything typed in the chat. Reading that
file read-only gives the true answer without asking the agents to cooperate.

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

## Turns

Nothing to configure: the bridge finds the database beside the automation folder
(`<userData>/openbot.db`), or wherever `OPENBOT_DB` points. It opens the file
read-only and asks two questions each cycle.

**Who is working at this instant**, from both signals OpenBot maintains, unioned:

```sql
SELECT agent_id, thread_id FROM projection_threads
WHERE active_turn_id IS NOT NULL AND active_turn_id <> ''
```

```sql
SELECT t.thread_id, t.status, t.completed_at, th.agent_id
FROM projection_turns t LEFT JOIN projection_threads th ON th.thread_id = t.thread_id
WHERE t.completed_at IS NULL
```

The office is then **reconciled** against that answer: agents in it that the office
has not seated are seated, agents seated that are not in it get up. Reconciling rather
than replaying a stream of events means a missed update corrects itself on the next
poll instead of leaving an agent stuck at a desk — or stuck out of one.

**Which turns finished since the last poll**, so work that opens and closes between
two polls still reaches the activity log:

```sql
SELECT t.turn_id, t.thread_id, t.status, t.completed_at, t.last_event_sequence, th.agent_id
FROM projection_turns t LEFT JOIN projection_threads th ON th.thread_id = t.thread_id
WHERE t.last_event_sequence > :last ORDER BY t.last_event_sequence LIMIT 500
```

Finished turn ids are remembered, because a completed row can be touched again by a
late write and would otherwise be replayed. On startup the bridge takes the latest
sequence, so a restart never replays old work — but it does read the live answer, so
restarting mid-turn picks that turn up.

Most thread ids carry the agent's id; the rest are resolved through
`projection_threads.agent_id`, which is the column that owns that mapping.

> **Why not the event log.** The first version of this matched on the event names
> `turn.started` and `turn.completed` in `orchestration_events`. On 2026-12-08 OpenBot
> stopped emitting `turn.started` while still emitting `turn.completed`: the office
> received "stopped working" for agents it had never been told were working, discarded
> it, and showed an empty room while the agents worked. Names inside an internal log
> are not a contract. The projections carry `started_at` and `completed_at` as data,
> which is a smaller thing to get wrong.

This is the one part that reads something OpenBot does not document, and the schema
is internal: an upgrade may rename or drop what this query needs. When the read fails
for any reason the bridge says so once and changes nothing — an unreadable database
says nothing about who is working — and the rest of the bridge carries on, because who
exists and who is blocked both come from the documented API.

Node must have `node:sqlite` (Node 22.5 or newer). Without it the bridge still runs and
simply never shows anyone as working; it says so at startup.

### Reporting something by hand

`integrations/openbot/notify.mjs` posts a single event, for work the bridge cannot see:

```sh
node integrations/openbot/notify.mjs --event turn.start --agent "Lescano" --detail "Garimpo"
node integrations/openbot/notify.mjs --event turn.end --agent "Lescano"
```

`--agent` takes the agent's id or the name shown in OpenBot. It prints one line and
exits 0 whatever happens, so a script never fails because the office is down. You do
not need it for ordinary turns.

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

## Keep the agents from being cleared out

The office removes an agent that has produced no events for three hours, which is how
it cleans up a Claude Code session whose terminal was killed without a `SessionEnd`.
An OpenBot agent is not that: it is a standing employee, and idle overnight is normal.
Turn the cleanup off in `~/.agent-office-3d/config.json`:

```json
{
  "version": 1,
  "port": 4317,
  "token": "…",
  "engineOptions": { "inactiveRemoveMs": 0 }
}
```

The bridge also repairs this by itself. On each roster poll it asks the office which
agents it has and re-seats anything missing, so an office that restarted, or that
cleared an agent out, fills back in within one poll instead of staying empty until
someone restarts the bridge. Setting the option is still worth it: without it the
agents visibly leave and walk back in every three hours.

## Limitations

- **No tool-level detail.** The office shows working, waiting, done and error. It does
  not show which tool an agent is using, because the Local scripts API does not expose
  it. OpenBot's own Team API does, over the `openbot-team-v1` WebSocket subprotocol, but
  that protocol is versioned and frozen per release and would break on upgrades.
- **Turns depend on undocumented tables.** `projection_turns` and `projection_threads`
  are OpenBot's own schema, not a published API, so an upgrade can break them — this
  has happened once already. The failure is visible and contained: the bridge logs it
  and stops reporting turns, while the roster and the raised hands keep working. If the
  office ever shows nobody working while agents clearly are, check the bridge log first
  and then that these two tables still have `started_at`, `completed_at`,
  `last_event_sequence` and `active_turn_id`.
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
| An agent appears but never works | The log says the turns could not be read: check that `<userData>/openbot.db` exists and that the bridge runs as the user that owns it. |
