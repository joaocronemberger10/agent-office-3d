/**
 * Who is working right now, read from OpenBot's own database.
 *
 * The Local scripts API has no live status: `GET /v1/agents` returns the roster and
 * nothing else, and the only other read is "who is blocked on a person". Asking the
 * agents to report their own turns works only while they remember to, which is not
 * often enough to watch an office by.
 *
 * OpenBot keeps its state in SQLite, and `projection_threads` has one row per agent
 * thread with `active_turn_id` set while a turn is running. That is the same record
 * the app itself reads, so it is true the moment it changes, for every turn —
 * routines, messages from another agent, and anything typed in the chat.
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
 * Turn events since `sinceSequence`, oldest first.
 *
 * `orchestration_events` is OpenBot's append-only log, so a turn is caught whether or
 * not the poll happens to land while it runs. `projection_threads.active_turn_id`
 * looked like an easier read, but in practice it never showed a turn in flight, and
 * the office stayed empty of work while the agents clearly worked.
 *
 * Returns null when the answer is unknown — no database, no sqlite, or a schema that
 * no longer has what this reads. Null means "do not touch the office", which is not
 * the same as "no turns happened".
 */
export function readTurnEvents(sinceSequence, dbPath = openBotDbPath()) {
  if (!DatabaseSync) return null;
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true, readOnly: true });

    // First run: start at the end, so a restart does not replay days of history.
    if (sinceSequence === null || sinceSequence === undefined) {
      const row = db.prepare('SELECT MAX(sequence) AS seq FROM orchestration_events').all()[0];
      const seq = Number(row?.seq);
      return { sequence: Number.isFinite(seq) ? seq : 0, events: [] };
    }

    const rows = db
      .prepare(
        `SELECT sequence, aggregate_id, event_type FROM orchestration_events
         WHERE sequence > ? AND event_type IN ('turn.started', 'turn.completed')
         ORDER BY sequence LIMIT 500`,
      )
      .all(sinceSequence);

    // Threads whose id does not carry the agent id are resolved through the table
    // that owns that mapping.
    let byThread = null;
    const events = [];
    let sequence = sinceSequence;
    for (const row of rows) {
      const seq = Number(row?.sequence);
      if (Number.isFinite(seq)) sequence = Math.max(sequence, seq);
      const threadId = typeof row?.aggregate_id === 'string' ? row.aggregate_id : '';
      const type = row?.event_type === 'turn.started' ? 'start' : 'end';
      let agentId = /^openbot-thread-(agent-[A-Za-z0-9-]+)$/.exec(threadId)?.[1] ?? null;
      if (!agentId && threadId) {
        if (!byThread) {
          byThread = new Map();
          for (const t of db.prepare('SELECT thread_id, agent_id FROM projection_threads').all()) {
            if (typeof t?.thread_id === 'string' && typeof t?.agent_id === 'string') byThread.set(t.thread_id, t.agent_id);
          }
        }
        agentId = byThread.get(threadId) ?? null;
      }
      if (agentId) events.push({ agentId, type });
    }
    return { sequence, events };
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
