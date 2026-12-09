#!/usr/bin/env node
/**
 * Agent Office 3D — OpenBot bridge.
 *
 *   node integrations/openbot/bridge.mjs [--roster-ms 15000] [--pending-ms 3000] [--once] [--verbose]
 *
 * Runs on the same machine as the OpenBot host (for a self-hosted server, on the VPS,
 * as the OS user that runs OpenBot). OpenBot has no activity webhook, so this process
 * watches its Local scripts API and turns what it sees into office events:
 *
 *   GET /v1/agents                  -> who is in the office      (agent.online / agent.offline)
 *   GET /v1/agents/:id/pending      -> who is blocked on a person (wait.* / wait.end)
 *
 * Turns ("working" / "finished") come from OpenBot's own database, read read-only by
 * turns.mjs. The agents are not asked to report them, and notify.mjs stays only as a
 * manual override.
 *
 * Privacy: only the agent id, the agent name, an opaque request id and the category of
 * an approval ever leave this process. Commands, folders, question and approval texts,
 * answers and chat history are read by nobody here. Both reads below are documented as
 * not counting against OpenBot's request limit.
 */
import { parseArgs } from 'node:util';
import { SQLITE_AVAILABLE, openBotDbPath, readTurns } from './turns.mjs';
import {
  OPENBOT_TIMEOUT_MS,
  isPlainObject,
  officeHost,
  openBotAutomationDir,
  postOfficeEvent,
  readOfficeAgents,
  readOfficeConfig,
  readOpenBotEndpoint,
  request,
  safeCategory,
  safeId,
  safeName,
} from './lib.mjs';

const USAGE = `Usage: node integrations/openbot/bridge.mjs [options]
  --roster-ms <n>    how often to list the agents (default 15000, minimum 2000)
  --pending-ms <n>   how often to check who is waiting for you (default 3000, minimum 1000)
  --once             run one cycle and exit (for testing)
  --cycles <n>       run n cycles and exit (for testing)
  --verbose          log every event it sends
  --help`;

function parse(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      'roster-ms': { type: 'string' },
      'pending-ms': { type: 'string' },
      once: { type: 'boolean', default: false },
      cycles: { type: 'string' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const num = (v, def, min) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : def;
  };
  return {
    rosterMs: num(values['roster-ms'], 15000, 2000),
    pendingMs: num(values['pending-ms'], 3000, 1000),
    cycles: values.once ? 1 : num(values.cycles, 0, 1),
    verbose: values.verbose,
    help: values.help,
  };
}

const log = (msg) => process.stdout.write(`[agent-office-3d openbot] ${msg}\n`);
let verbose = false;
const debug = (msg) => {
  if (verbose) log(msg);
};

/** agentId -> { name, waiting: Set<requestId> } */
const roster = new Map();
/** Agents the office has been told are working. */
const working = new Set();
/** Last turn-projection sequence the bridge has read; null until the first read. */
let lastSequence = null;
/**
 * Turns already reported as finished. A completed row can be touched again (usage,
 * a late snapshot), which moves it past the watermark a second time; without this
 * the office would replay a turn that is long over.
 */
const reportedTurns = new Set();

function rememberTurn(turnId) {
  reportedTurns.add(turnId);
  if (reportedTurns.size > 1000) {
    // Oldest first: insertion order is good enough to keep this bounded.
    for (const id of reportedTurns) {
      reportedTurns.delete(id);
      if (reportedTurns.size <= 500) break;
    }
  }
}
/** Remembers the last message so a repeated failure is logged once, not every cycle. */
let lastProblem = '';

function problem(msg) {
  if (msg === lastProblem) return;
  lastProblem = msg;
  log(msg);
}

function healthy(msg) {
  if (lastProblem) {
    lastProblem = '';
    log(msg);
  }
}

/** A 2xx means the office took the event; anything else is a miss worth retrying. */
function ok(status) {
  return status >= 200 && status < 300;
}

async function send(office, payload) {
  const res = await postOfficeEvent(office, payload);
  if (ok(res.status)) {
    debug(`-> ${payload.event} ${payload.agent_id}${payload.detail ? ` (${payload.detail})` : ''}`);
  } else if (res.status === 0) {
    problem('The office service is not reachable. Start it with "npm start" in the agent-office-3d folder.');
  } else if (res.status === 401 || res.status === 403) {
    problem(`The office refused the event (HTTP ${res.status}). Check ~/.agent-office-3d/config.json.`);
  } else {
    problem(`The office answered HTTP ${res.status}.`);
  }
  return res.status;
}

/** Everyone leaves: OpenBot stopped, or no agent allows local scripts any more. */
async function emptyOffice(office, reason) {
  for (const [agentId, entry] of roster) {
    await send(office, { event: 'agent.offline', agent_id: agentId, agent_name: entry.name, reason });
  }
  roster.clear();
  working.clear();
  reportedTurns.clear();
}

async function pollRoster(ob, office) {
  const res = await request({
    port: ob.port,
    method: 'GET',
    path: '/v1/agents',
    token: ob.token,
    timeoutMs: OPENBOT_TIMEOUT_MS,
  });
  if (res.status === 401) return 'stale-token';
  if (res.status !== 200 || !Array.isArray(res.body)) return 'unavailable';

  // What the office actually has right now. A roster entry missing from it is
  // re-announced below: the office may have restarted, or dropped an agent that
  // sat idle past its inactivity limit, and neither shows up as a failed send.
  const inOffice = await readOfficeAgents(office);

  const seen = new Set();
  for (const raw of res.body) {
    if (!isPlainObject(raw)) continue;
    const agentId = safeId(raw.id);
    if (!agentId) continue;
    seen.add(agentId);
    const name = safeName(raw.name);
    const known = inOffice && !inOffice.has(agentId) ? undefined : roster.get(agentId);
    if (known === undefined && roster.has(agentId)) {
      // Known here but gone from the office: forget the turn too.
      working.delete(agentId);
    }
    if (!known) {
      const status = await send(office, { event: 'agent.online', agent_id: agentId, agent_name: name });
      // Remember the agent only once the office has actually seen it. Otherwise an
      // office that is down or restarting would swallow the arrival for good: the
      // agent would sit in this map, unseen, until the bridge itself restarted.
      if (ok(status)) roster.set(agentId, { name, waiting: new Set(), waitEndOwed: false });
    } else if (name && name !== known.name) {
      // A rename alone must not reset the agent's state, so the new name travels with
      // the next event this agent produces.
      known.name = name;
    }
  }
  for (const [agentId, entry] of [...roster]) {
    if (seen.has(agentId)) continue;
    const status = await send(office, { event: 'agent.offline', agent_id: agentId, agent_name: entry.name });
    // Same reasoning in reverse: a departure that the office never received is
    // retried on the next cycle rather than lost.
    if (ok(status)) roster.delete(agentId);
  }
  return 'ok';
}

/**
 * One agent's pending requests. OpenBot request ids are opaque and do not survive a
 * host restart, which is exactly the lifetime we want for a raised hand.
 */
async function pollPending(ob, office, agentId, entry) {
  const res = await request({
    port: ob.port,
    method: 'GET',
    path: `/v1/agents/${encodeURIComponent(agentId)}/pending`,
    token: ob.token,
    timeoutMs: OPENBOT_TIMEOUT_MS,
  });
  if (res.status === 401) return 'stale-token';
  // 403: the agent turned Local scripts off. It leaves the office on the next roster poll.
  if (res.status !== 200 || !isPlainObject(res.body)) return 'unavailable';

  const found = new Map();
  const collect = (list, event, kindOf) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      const requestId = safeId(raw.requestId);
      if (!requestId) continue;
      found.set(requestId, { event, detail: kindOf ? kindOf(raw) : undefined });
    }
  };
  // Only the approval's category is carried over; command, cwd and reason stay here.
  collect(res.body.approvals, 'wait.approval', (raw) => safeCategory(raw.kind));
  collect(res.body.prompts, 'wait.question');
  collect(res.body.browserTakeovers, 'wait.browser');

  for (const [requestId, { event, detail }] of found) {
    if (entry.waiting.has(requestId)) continue;
    const payload = { event, agent_id: agentId, agent_name: entry.name };
    if (detail) payload.detail = detail;
    if (ok(await send(office, payload))) entry.waiting.add(requestId);
  }

  const hadAny = entry.waiting.size > 0;
  for (const requestId of [...entry.waiting]) {
    if (!found.has(requestId)) entry.waiting.delete(requestId);
  }
  // The hand goes down only when nothing is pending: answering one of two questions
  // leaves the agent waiting.
  if (entry.waiting.size > 0) {
    entry.waitEndOwed = false;
  } else if (hadAny || entry.waitEndOwed) {
    // waitEndOwed keeps the retry alive: without it, a wait.end lost while the
    // office was down would never be sent again, and the agent would keep its
    // hand up in the office long after the person answered.
    entry.waitEndOwed = !ok(await send(office, { event: 'wait.end', agent_id: agentId, agent_name: entry.name }));
  }
  return 'ok';
}

/**
 * Turns, read from OpenBot's own database rather than self-reported by the agents.
 * A read that fails leaves the office exactly as it is: a database we cannot read
 * says nothing about who is working.
 *
 * The office is reconciled against the live answer instead of replaying a stream of
 * start/stop events. If an update is ever missed, the next poll corrects it rather
 * than leaving an agent stuck at a desk — or stuck out of one, which is the failure
 * this replaced.
 */
async function pollTurns(office) {
  const result = readTurns(lastSequence);
  if (result === null) {
    problem(`Could not read the turns from ${openBotDbPath()}. Agents will still appear, but not as working.`);
    return;
  }
  healthy('Reading turns from OpenBot.');
  lastSequence = result.sequence;

  // Only agents the office knows about: the roster is the source of truth for who
  // exists, and it comes from the documented API.
  const active = new Set(result.active.filter((agentId) => roster.has(agentId)));

  // Sat down since the last poll.
  for (const agentId of active) {
    if (working.has(agentId)) continue;
    const entry = roster.get(agentId);
    if (ok(await send(office, { event: 'turn.start', agent_id: agentId, agent_name: entry.name }))) {
      working.add(agentId);
    }
  }

  // Got up since the last poll.
  for (const agentId of [...working]) {
    if (active.has(agentId)) continue;
    const entry = roster.get(agentId);
    if (!entry) {
      working.delete(agentId);
      continue;
    }
    if (ok(await send(office, { event: 'turn.end', agent_id: agentId, agent_name: entry.name }))) {
      working.delete(agentId);
    }
  }

  // Turns that began and ended between two polls. Without this a short turn leaves
  // no trace at all, because it was never live at the moment we looked.
  for (const { agentId, turnId } of result.completed) {
    if (reportedTurns.has(turnId)) continue;
    rememberTurn(turnId);
    if (active.has(agentId) || working.has(agentId)) continue;
    const entry = roster.get(agentId);
    if (!entry) continue;
    if (!ok(await send(office, { event: 'turn.start', agent_id: agentId, agent_name: entry.name }))) continue;
    await send(office, { event: 'turn.end', agent_id: agentId, agent_name: entry.name });
  }
}

async function cycle(office, { rosterDue }) {
  const ob = readOpenBotEndpoint();
  if (!ob) {
    if (roster.size > 0) await emptyOffice(office, 'host_stopped');
    problem(
      `No Local scripts endpoint in ${openBotAutomationDir()}. ` +
        'Open OpenBot, and in each agent: Settings > Permissions > Local scripts.',
    );
    return;
  }

  if (rosterDue) {
    const status = await pollRoster(ob, office);
    if (status === 'stale-token') return; // the files are re-read on the next cycle
    if (status === 'unavailable') {
      problem('OpenBot is listening but did not answer GET /v1/agents.');
      return;
    }
    healthy('Connected to OpenBot.');
  }

  for (const [agentId, entry] of [...roster]) {
    const status = await pollPending(ob, office, agentId, entry);
    if (status === 'stale-token') return;
  }

  await pollTurns(office);
}

async function main(argv) {
  let opts;
  try {
    opts = parse(argv);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    log(USAGE);
    return 1;
  }
  if (opts.help) {
    log(USAGE);
    return 0;
  }
  verbose = opts.verbose;

  const office = readOfficeConfig();
  if (!office) {
    log('No Agent Office 3D config found. Run "npm run setup" in the agent-office-3d folder first.');
    return 1;
  }
  log(`Office on ${officeHost()}:${office.port}; watching ${openBotAutomationDir()}`);
  log(SQLITE_AVAILABLE ? `Turns from ${openBotDbPath()}` : 'This Node cannot read SQLite: agents will not show as working.');

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('Stopping.');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lastRoster = 0;
  let ran = 0;
  // One cycle at a time: a slow OpenBot must not pile up overlapping polls.
  for (;;) {
    const now = Date.now();
    const rosterDue = now - lastRoster >= opts.rosterMs;
    if (rosterDue) lastRoster = now;
    try {
      await cycle(office, { rosterDue });
    } catch (err) {
      problem(`Cycle failed: ${err instanceof Error ? err.name : 'error'}`);
    }
    ran += 1;
    if (opts.cycles > 0 && ran >= opts.cycles) return 0;
    await new Promise((r) => setTimeout(r, opts.pendingMs));
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    log(`Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
