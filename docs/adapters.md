# Provider adapters

Agent Office 3D is provider-agnostic: the office only understands `NormalizedEvent`s
([`shared/protocol.ts`](../shared/protocol.ts)). An **adapter** converts what a provider's
integration POSTs to the local service into those events. Claude Code is the first (and, in v0.1,
the only implemented) adapter; Codex, OpenCode, Gemini CLI and OpenClaw are registered as planned
stubs.

## Contract

[`server/adapters/types.ts`](../server/adapters/types.ts):

```ts
export interface ProviderAdapter {
  id: ProviderId;              // 'claude-code' | 'openbot' | 'codex' | 'opencode' | 'gemini-cli' | 'openclaw'
  displayName: string;
  implemented: boolean;        // false = listed but never used for ingestion
  normalize(body: unknown, receivedAt: number): NormalizedEvent[];
}

export interface IngestEnvelope {
  v: 1;
  source: 'hook' | 'simulator';
  ts: number;                  // epoch ms when the event happened
  payload: Record<string, unknown>;
}
```

Flow: `POST /api/events/:provider` (header `x-agent-office-token`, JSON `IngestEnvelope`) →
`getAdapter(provider)` → `adapter.normalize(body, receivedAt)` → `OfficeEngine.ingest(event)` →
WebSocket broadcast.

Registry ([`server/adapters/index.ts`](../server/adapters/index.ts)):

| Function | Purpose |
| --- | --- |
| `getAdapter(id)` | Implemented adapter for an id, or `undefined` (stubs are never returned) |
| `listProviders()` | Ids of implemented adapters (sent in the WebSocket `hello`) |
| `listAdapters()` | Every registered descriptor, including stubs |
| `registerAdapter(adapter)` | Add or replace an adapter (extension point, used by tests) |
| `resetAdapters()` | Restore the built-in registrations |

## Rules every adapter must follow

1. **Never throw.** Return `[]` for anything you do not understand.
2. **Validate the envelope:** `v === 1`, `source` is `hook` or `simulator`, `payload` is a plain
   object. Use `ts` only if it is finite and within ±1 day of `receivedAt`, else use `receivedAt`.
3. **Whitelist, do not blacklist.** Read only the fields you need; validate type, charset and
   length of each (ids `^[A-Za-z0-9_-]{1,128}$`, tool names `^[A-Za-z0-9_.:-]{1,128}$`, categories
   `^[a-z_]{1,40}$`; free strings stripped of control/bidi characters and length-capped).
4. **Privacy:** never forward prompts, file contents, commands, tool arguments/outputs, assistant
   messages or raw error texts. `detail` is reserved for a short, user-visible label (≤ 120 chars),
   such as a subagent task title. Re-sanitize even if your integration already sanitizes
   (defense in depth: someone may post a raw payload).
5. `simulated: true` if and only if `source === 'simulator'`.
6. Do not set `agentName` / `agentRole` for real events — the engine assigns friendly names.
7. `sessionId` identifies a main agent; `agentId` (optional) identifies a sub-agent of that session.
   Keys are `${provider}:${sessionId}` and `${provider}:${sessionId}:${agentId}`.
8. Map only to the documented `NormalizedEventKind`s. Only `tool.error` (not interrupted) and
   `turn.error` may represent failures; never synthesize errors from silence.

## The Claude Code adapter (reference implementation)

- Integration: [`integrations/claude-code/hook.mjs`](../integrations/claude-code/hook.mjs) —
  standalone hook, exports `sanitizePayload(raw, { shareFileNames })` for tests.
- Adapter: [`server/adapters/claude-code/normalize.ts`](../server/adapters/claude-code/normalize.ts).
- Installer: [`scripts/hooks.mjs`](../scripts/hooks.mjs) +
  [`scripts/lib/claude-settings.mjs`](../scripts/lib/claude-settings.mjs).
- Tests: `tests/claude-adapter.test.ts` (validation, mapping, privacy, replay of a real captured
  session), `tests/hook-script.test.ts` (spawned hook + end-to-end), `tests/installer.test.ts`.
- Docs: [claude-code-integration.md](claude-code-integration.md).

Sanitized payload fields (what the simulator `scripts/simulate-events.mjs` also emits):
`hook_event_name`, `session_id`, `cwd`, `agent_id`, `agent_type`, `tool_name`, `tool_use_id`,
`source`, `reason`, `notification_type`, `permission_mode`, `is_interrupt`, `model`,
`session_title`, `error_kind`, `tool_detail { description, subagent_type, file }`.

## Adding a provider (Codex, OpenCode, Gemini CLI, OpenClaw, …)

1. **Find the event source.** Hooks/plugins/event streams the tool exposes (e.g. a hooks config,
   a plugin API, a JSON event log). Prefer push (hooks) over polling files.
2. **Write the integration** in `integrations/<provider>/`: a zero-dependency script or plugin
   that whitelists fields locally and POSTs an `IngestEnvelope` to
   `http://127.0.0.1:<port>/api/events/<provider>` with the token from
   `~/.agent-office-3d/config.json` (see `hook.mjs` for config lookup, timeouts and the
   never-fail rules: exit 0, no stdout, short timeouts, swallow errors).
3. **Write the adapter** in `server/adapters/<provider>/normalize.ts` + `index.ts`, exporting a
   `ProviderAdapter` with `implemented: true`. Map the provider's lifecycle to:
   `session.start/end`, `prompt.submit`, `tool.start/end/error`, `permission.request/denied`,
   `notification`, `turn.stop/error`, `subagent.start/stop`, `compact`, `task.created/completed`.
4. **Register it** in `server/adapters/index.ts`: import it and replace the stub in
   `server/adapters/stubs.ts` (remove it from `plannedAdapters`), then call `registerAdapter`.
   `ProviderId` already includes `codex`, `opencode`, `gemini-cli`, `openclaw`; a new id needs a
   change to `shared/protocol.ts`.
5. **Installer (optional):** add a `scripts/hooks-<provider>.mjs` or extend `scripts/hooks.mjs`,
   following the same safety rules (explain, consent, backup, atomic write, marker-based uninstall).

### Checklist

- [ ] Integration never blocks or breaks the host tool (exit 0, timeouts, no stdout noise).
- [ ] Only whitelisted fields leave the integration; raw text (prompts, outputs, errors) never does.
- [ ] Adapter validates the envelope and every field; returns `[]` on anything unexpected.
- [ ] Privacy test: posting a raw payload full of secrets yields events containing none of them.
- [ ] Mapping test for every event kind; `simulator` source → `simulated: true`.
- [ ] Replay test with a real, anonymized capture in `tests/fixtures/` driving `OfficeEngine`.
- [ ] Docs page in `docs/` with events, state mapping, privacy and limitations.
- [ ] Installer (if any) is idempotent, backs up, and uninstalls back to the original content
      (values and key order; formatting may be normalized — the backup is the byte-exact copy).
