/**
 * Who is working right now, read from OpenBot's own database.
 *
 * The Local scripts API has no live status: `GET /v1/agents` returns the roster and
 * nothing else, and the only other read is "who is blocked on a person". Asking the
 * agents to report their own turns works only while they remember to, which is not
 * often enough to watch an office by.
 *
 * This reads OpenBot's own projections instead of its event log. The log was the
 * first approach and it broke: it matched on the event names `turn.started` and
 * `turn.completed`, and on 2026-12-08 OpenBot stopped emitting `turn.started` while
 * still emitting `turn.completed`. The office then received "stopped working" for
 * agents it had never been told were working, ignored it, and showed an empty room
 * while the agents worked. Names in an internal log are not a contract.
 *
 * `projection_turns` carries `started_at` and `completed_at` per turn, and
 * `projection_threads.active_turn_id` is set while a turn runs. Both are read, and
 * the answer is the union, so the office stays right if either one changes again.
 *
 * Two questions are answered separately:
 *   active    - who is working at this instant. Reconciled every poll, so a missed
 *               update corrects itself on the next one.
 *   completed - turns that finished since the last poll. These catch work that began
 *               and ended between two polls, which `active` alone cannot see.
 *
 * This module only ever reads, and it opens the file read-only. It is also the part
 * most likely to break on an OpenBot upgrade: the schema is internal and nothing
 * promises it will stay. Every failure here is reported and ignored, so the rest of
 * the bridge (who exists, who is blocked) keeps working on the documented API.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openBotAutomationDir } from './lib.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null; // Node without node:sqlite: the feature stays off.
}

/** True when this Node build can read the database at all. */
export const SQLITE_AVAILABLE = DatabaseSync !== null;

/** `<userData>/openbot.db`, beside the automation folder. OPENBOT_DB overrides it. */
export function openBotDbPath() {
  const override = (process.env.OPENBOT_DB || '').trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(openBotAutomationDir()), 'openbot.db');
}

/**
 * Statuses that mean the turn is over. `completed_at` is the primary signal; this
 * list only catches a row that is terminal without one. Anything unrecognised is
 * treated as still running, so a new status name shows an agent as working rather
 * than silently dropping the turn.
 */
const FINISHED = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'errored', 'error']);

const THREAD_AGENT = /^openbot-thread-(agent-[A-Za-z0-9-]+)$/;

function isFinished(row) {
  const at = row?.completed_at;
  if (typeof at === 'string' && at !== '') return true;
  if (typeof at === 'number') return true;
  const status = typeof row?.status === 'string' ? row.status.toLowerCase() : '';
  return FINISHED.has(status);
}

/**
 * The agent a row belongs to. `projection_threads.agent_id` owns that mapping; the
 * thread id is a fallback for a thread the table has not caught up with.
 */
function agentOf(row) {
  const fromTable = row?.agent_id;
  if (typeof fromTable === 'string' && fromTable !== '') return fromTable;
  const threadId = typeof row?.thread_id === 'string' ? row.thread_id : '';
  return THREAD_AGENT.exec(threadId)?.[1] ?? null;
}

/**
 * Reads the current turn state.
 *
 * Returns `{ sequence, active, completed }` where `active` is the agent ids working
 * at this instant and `completed` is `{ agentId, turnId }` for turns that reached a
 * terminal state after `sinceSequence`. On the first call (`sinceSequence` null or
 * undefined) `completed` is empty and the sequence starts at the end, so a restart
 * does not replay days of history — but `active` is still filled, so a restart in
 * the middle of a turn picks that turn up.
 *
 * Returns null when the answer is unknown — no database, no sqlite, or a schema that
 * no longer has what this reads. Null means "do not touch the office", which is not
 * the same as "no turns happened".
 */
export function readTurns(sinceSequence, dbPath = openBotDbPath()) {
  if (!DatabaseSync) return null;
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true, readOnly: true });

    // Working right now, from both signals.
    const active = new Set();
    for (const row of db
      .prepare(
        `SELECT agent_id, thread_id FROM projection_threads
         WHERE active_turn_id IS NOT NULL AND active_turn_id <> ''`,
      )
      .all()) {
      const agentId = agentOf(row);
      if (agentId) active.add(agentId);
    }
    for (const row of db
      .prepare(
        `SELECT t.thread_id, t.status, t.completed_at, th.agent_id
         FROM projection_turns t LEFT JOIN projection_threads th ON th.thread_id = t.thread_id
         WHERE t.completed_at IS NULL`,
      )
      .all()) {
      if (isFinished(row)) continue;
      const agentId = agentOf(row);
      if (agentId) active.add(agentId);
    }

    if (sinceSequence === null || sinceSequence === undefined) {
      const head = Number(db.prepare('SELECT MAX(last_event_sequence) AS seq FROM projection_turns').all()[0]?.seq);
      return { sequence: Number.isFinite(head) ? head : 0, active: [...active], completed: [] };
    }

    const rows = db
      .prepare(
        `SELECT t.turn_id, t.thread_id, t.status, t.completed_at, t.last_event_sequence, th.agent_id
         FROM projection_turns t LEFT JOIN projection_threads th ON th.thread_id = t.thread_id
         WHERE t.last_event_sequence > ? ORDER BY t.last_event_sequence LIMIT 500`,
      )
      .all(sinceSequence);

    let sequence = sinceSequence;
    const completed = [];
    for (const row of rows) {
      const seq = Number(row?.last_event_sequence);
      if (Number.isFinite(seq)) sequence = Math.max(sequence, seq);
      if (!isFinished(row)) continue;
      const agentId = agentOf(row);
      const turnId = typeof row?.turn_id === 'string' ? row.turn_id : null;
      if (agentId && turnId) completed.push({ agentId, turnId });
    }
    return { sequence, active: [...active], completed };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* the handle is going away anyway */
    }
  }
}
