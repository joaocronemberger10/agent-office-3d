/**
 * OpenBot adapter: IngestEnvelope (POSTed by integrations/openbot/bridge.mjs and
 * integrations/openbot/notify.mjs) -> NormalizedEvent[].
 *
 * OpenBot (https://openbot.run) has no activity webhook, so the bridge watches the
 * host's Local scripts API (docs/openbot-integration.md). The bridge already
 * whitelists fields; this module re-validates every one of them (defense in depth):
 * approval commands, working directories, question texts, agent answers and chat
 * history are never read here, even if a raw payload is posted to the service.
 */
import type { NormalizedEvent, NormalizedEventKind } from '../../../shared/protocol.ts';

/** Accepted clock skew between the bridge timestamp and the time of receipt. */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Bridge event -> office event.
 *
 * `wait.*` events come from polling `GET /v1/agents/:id/pending`; `turn.*` events are
 * pushed by a step inside the agent's own OpenBot routine.
 */
export const OPENBOT_EVENT_MAP: Readonly<Record<string, NormalizedEventKind>> = Object.freeze({
  'agent.online': 'session.start',
  'agent.offline': 'session.end',
  'turn.start': 'prompt.submit',
  'turn.end': 'turn.stop',
  'turn.error': 'turn.error',
  'wait.approval': 'permission.request',
  'wait.question': 'notification',
  'wait.browser': 'notification',
  'wait.end': 'permission.resolved',
  'task.created': 'task.created',
  'task.completed': 'task.completed',
});

/** Notification type used for each kind of pending request OpenBot reports. */
const WAIT_NOTIFICATION: Readonly<Record<string, string>> = Object.freeze({
  'wait.question': 'agent_needs_input',
  'wait.browser': 'elicitation_url_dialog',
});

const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
// eslint-disable-next-line no-control-regex
const RE_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

type Obj = Record<string, unknown>;

function isPlainObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Strip control/bidi characters, collapse whitespace, truncate to `max` code points. */
export function cleanString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.slice(0, max * 4).replace(RE_UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

function matching(v: unknown, re: RegExp): string | undefined {
  return typeof v === 'string' && re.test(v) ? v : undefined;
}

/** Validates the envelope and returns the timestamp to use, or null when invalid. */
function validateEnvelope(body: unknown, receivedAt: number): { ts: number; payload: Obj; simulated: boolean } | null {
  if (!isPlainObject(body)) return null;
  if (body.v !== 1) return null;
  if (body.source !== 'hook' && body.source !== 'simulator') return null;
  if (!isPlainObject(body.payload)) return null;
  const now = Number.isFinite(receivedAt) ? receivedAt : Date.now();
  const raw = body.ts;
  const ts = typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw - now) <= MAX_CLOCK_SKEW_MS ? raw : now;
  return { ts, payload: body.payload, simulated: body.source === 'simulator' };
}

/**
 * Convert one envelope into zero or one NormalizedEvent.
 * Never throws; returns [] for anything it cannot understand.
 */
export function normalizeOpenBot(body: unknown, receivedAt: number): NormalizedEvent[] {
  try {
    const env = validateEnvelope(body, receivedAt);
    if (!env) return [];
    const p = env.payload;

    const eventName = typeof p.event === 'string' ? p.event : '';
    const kind = Object.prototype.hasOwnProperty.call(OPENBOT_EVENT_MAP, eventName)
      ? OPENBOT_EVENT_MAP[eventName]
      : undefined;
    if (!kind) return [];

    // One OpenBot agent is one desk in the office: its id is the session id and it is
    // stable across host restarts, so an agent keeps its desk.
    const sessionId = matching(p.agent_id, RE_ID);
    if (!sessionId) return [];

    const ev: NormalizedEvent = { provider: 'openbot', kind, ts: env.ts, sessionId };

    // Unlike Claude Code sessions, OpenBot agents are named by the user ("Lescano",
    // "Jéssica"). Showing those names is the point of the office here, so the adapter
    // sets agentName (see docs/openbot-integration.md).
    const agentName = cleanString(p.agent_name, 40);
    if (agentName) ev.agentName = agentName;

    const notificationType = WAIT_NOTIFICATION[eventName];
    if (kind === 'notification') {
      if (!notificationType) return [];
      ev.notificationType = notificationType;
    }

    // A short, user-visible label: the routine's name, or the category of an approval
    // ("bash", "write"). Never the command, the folder or the question text.
    const detail = cleanString(p.detail, 100);
    if (detail) ev.detail = detail;

    if (kind === 'turn.error') {
      const errorKind = matching(p.error_kind, RE_CATEGORY);
      if (errorKind) ev.errorKind = errorKind;
    }

    if (kind === 'session.start' || kind === 'session.end') {
      const reason = matching(p.reason, RE_CATEGORY);
      if (reason) ev.reason = reason;
    }

    const model = cleanString(p.model, 100);
    if (model) ev.model = model;

    if (env.simulated) ev.simulated = true;
    return [ev];
  } catch {
    return [];
  }
}
