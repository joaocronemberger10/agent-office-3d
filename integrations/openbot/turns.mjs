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
 * The agents with a turn in flight: Map<agentId, turnId>.
 *
 * Returns null when the answer is unknown — no database, no sqlite, or a schema that
 * no longer has what this reads. Null means "do not touch the office", which is not
 * the same as the empty map ("nobody is working").
 */
export function readActiveTurns(dbPath = openBotDbPath()) {
  if (!DatabaseSync) return null;
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(`file:${dbPath}?mode=ro`, { open: true, readOnly: true });
    const rows = db.prepare('SELECT agent_id, active_turn_id FROM projection_threads WHERE active_turn_id IS NOT NULL').all();
    const out = new Map();
    for (const row of rows) {
      const agentId = typeof row?.agent_id === 'string' ? row.agent_id : null;
      const turnId = row?.active_turn_id;
      if (!agentId || turnId === null || turnId === undefined) continue;
      out.set(agentId, String(turnId));
    }
    return out;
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
