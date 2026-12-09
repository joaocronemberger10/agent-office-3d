/**
 * End-to-end test of integrations/openbot/bridge.mjs against a fake OpenBot Local
 * scripts API and a fake Agent Office service: the real script, spawned as a process.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'integrations', 'openbot', 'bridge.mjs');
const OFFICE_TOKEN = 'cd'.repeat(24);
const OB_TOKEN = 'openbot-test-token';
const AGENT = 'agent-lescano-01';

interface Posted {
  headers: http.IncomingHttpHeaders;
  body: { v?: number; source?: string; ts?: number; payload?: Record<string, unknown> };
}

let tmp: string;
let office: http.Server;
let openbot: http.Server;
let officePort: number;
let openbotPort: number;
const posted: Posted[] = [];

/** Agents the fake host reports, and the pending requests it reports per call. */
let agents: { id: string; name: string }[] = [];
let pendingQueue: Record<string, unknown>[] = [];
let agentsAuth: string | undefined;
/** Lets a test change the world between the bridge's polls. */
let onPending: (() => void) | null = null;
/** The agents the fake office believes it has. */
const officeAgents = new Set<string>();

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bridge-'));

  office = http.createServer((req, res) => {
    // The real office answers /api/state with what it currently knows, and the
    // bridge uses that to notice an agent the office has forgotten.
    if (req.method === 'GET') {
      const agents = [...officeAgents].map((sessionId) => ({ sessionId }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ agents }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body: Posted['body'];
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = {};
      }
      posted.push({ headers: req.headers, body });
      const payload = body.payload as { event?: string; agent_id?: string } | undefined;
      if (payload?.agent_id) {
        if (payload.event === 'agent.online') officeAgents.add(payload.agent_id);
        if (payload.event === 'agent.offline') officeAgents.delete(payload.agent_id);
      }
      res.writeHead(202).end();
    });
  });
  officePort = await listen(office);

  openbot = http.createServer((req, res) => {
    agentsAuth = req.headers.authorization;
    const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${OB_TOKEN}`) return res.writeHead(401).end();
    const url = req.url ?? '';
    if (url === '/v1/agents') return json(agents);
    if (/^\/v1\/agents\/[^/]+\/pending$/.test(url)) {
      onPending?.();
      // Each call consumes one scripted answer; the last one repeats.
      const next = pendingQueue.length > 1 ? pendingQueue.shift() : pendingQueue[0];
      return json(next ?? { prompts: [], approvals: [], browserTakeovers: [] });
    }
    return res.writeHead(404).end();
  });
  openbotPort = await listen(openbot);

  fs.writeFileSync(path.join(tmp, 'url'), `http://127.0.0.1:${openbotPort}`);
  fs.writeFileSync(path.join(tmp, 'token'), OB_TOKEN);
  fs.mkdirSync(path.join(tmp, 'office'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'office', 'config.json'),
    JSON.stringify({ port: officePort, token: OFFICE_TOKEN }),
  );
});

afterAll(() => {
  office?.close();
  openbot?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  posted.length = 0;
  officeAgents.clear();
  onPending = null;
  resetTurnsDb();
  agents = [{ id: AGENT, name: 'Lescano' }];
  pendingQueue = [{ prompts: [], approvals: [], browserTakeovers: [] }];
});

/**
 * A stand-in for OpenBot's database, with only what the bridge reads.
 *
 * `orchestration_events` is deliberately absent. The bridge used to match on the
 * event names in that log, OpenBot stopped writing `turn.started` while still
 * writing `turn.completed`, and the office went blind. Leaving the table out keeps
 * that dependency from coming back unnoticed.
 */
function openTurnsDb() {
  const file = path.join(tmp, 'openbot.db');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE IF NOT EXISTS projection_threads ' +
      '(thread_id TEXT, agent_id TEXT, title TEXT, active_turn_id TEXT, updated_at TEXT, last_event_sequence INTEGER);' +
      'CREATE TABLE IF NOT EXISTS projection_turns ' +
      '(turn_id TEXT, thread_id TEXT, provider_session_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, last_event_sequence INTEGER)',
  );
  return db;
}

function resetTurnsDb() {
  fs.rmSync(path.join(tmp, 'openbot.db'), { force: true });
  openTurnsDb().close();
  seq = 0;
  turnNo = 0;
}

let seq = 0;
let turnNo = 0;

const threadOf = (agentId: string) => `openbot-thread-${agentId}`;

/** Opens a turn the way OpenBot does: a running row, plus the live column. */
function startTurn(agentId: string): string {
  const db = openTurnsDb();
  turnNo += 1;
  seq += 1;
  const turnId = `turn-${turnNo}`;
  const thread = threadOf(agentId);
  const now = new Date().toISOString();
  db.prepare('DELETE FROM projection_threads WHERE thread_id = ?').run(thread);
  db.prepare('INSERT INTO projection_threads VALUES (?, ?, ?, ?, ?, ?)').run(thread, agentId, 'Thread', turnId, now, seq);
  db.prepare('INSERT INTO projection_turns VALUES (?, ?, ?, ?, ?, ?, ?)').run(turnId, thread, 'sess', 'running', now, null, seq);
  db.close();
  return turnId;
}

/** Closes it: the row goes terminal and the live column is cleared. */
function endTurn(agentId: string, turnId: string, { bumpSequence = true } = {}) {
  const db = openTurnsDb();
  if (bumpSequence) seq += 1;
  db.prepare('UPDATE projection_turns SET status = ?, completed_at = ?, last_event_sequence = ? WHERE turn_id = ?').run(
    'completed',
    new Date().toISOString(),
    seq,
    turnId,
  );
  db.prepare('UPDATE projection_threads SET active_turn_id = NULL, last_event_sequence = ? WHERE thread_id = ?').run(
    seq,
    threadOf(agentId),
  );
  db.close();
}

/** A whole turn, opened and closed without the bridge ever seeing it live. */
function wholeTurn(agentId: string): string {
  const turnId = startTurn(agentId);
  endTurn(agentId, turnId);
  return turnId;
}

function runBridge(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], {
      env: {
        ...process.env,
        OPENBOT_AUTOMATION_DIR: tmp,
        AGENT_OFFICE_HOME: path.join(tmp, 'office'),
        AGENT_OFFICE_PORT: '',
        OPENBOT_DB: path.join(tmp, 'openbot.db'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += String(c)));
    child.stderr.on('data', (c) => (out += String(c)));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });
}

const events = () => posted.map((p) => p.body.payload as Record<string, unknown>);

describe('bridge', () => {
  it('sends the office token and a valid envelope', async () => {
    await runBridge(['--once']);
    expect(posted.length).toBeGreaterThan(0);
    expect(posted[0].headers['x-agent-office-token']).toBe(OFFICE_TOKEN);
    expect(posted[0].body.v).toBe(1);
    expect(posted[0].body.source).toBe('hook');
    expect(typeof posted[0].body.ts).toBe('number');
  });

  it('authenticates to OpenBot as a bearer', async () => {
    await runBridge(['--once']);
    expect(agentsAuth).toBe(`Bearer ${OB_TOKEN}`);
  });

  it('seats each agent that allows local scripts', async () => {
    agents = [
      { id: AGENT, name: 'Lescano' },
      { id: 'agent-jessica', name: 'Jéssica' },
    ];
    await runBridge(['--once']);
    const online = events().filter((e) => e.event === 'agent.online');
    expect(online).toHaveLength(2);
    expect(online.map((e) => e.agent_name).sort()).toEqual(['Jéssica', 'Lescano']);
  });

  it('raises the hand for an approval and lowers it when nothing is pending', async () => {
    pendingQueue = [
      { prompts: [], approvals: [{ requestId: 'req-1', kind: 'bash', command: 'rm -rf /tmp/x', cwd: '/home/joao' }], browserTakeovers: [] },
      { prompts: [], approvals: [], browserTakeovers: [] },
    ];
    await runBridge(['--cycles', '2', '--pending-ms', '20']);
    const kinds = events().map((e) => e.event);
    expect(kinds).toEqual(['agent.online', 'wait.approval', 'wait.end']);
    const approval = events().find((e) => e.event === 'wait.approval');
    expect(approval?.detail).toBe('bash');
    // The command and the folder must not travel with it.
    expect(JSON.stringify(posted)).not.toContain('rm -rf');
    expect(JSON.stringify(posted)).not.toContain('/home/joao');
  });

  it('does not repeat a request that is still pending', async () => {
    pendingQueue = [
      { prompts: [{ requestId: 'req-q', questions: [{ question: 'Qual nicho?' }] }], approvals: [], browserTakeovers: [] },
    ];
    await runBridge(['--cycles', '3', '--pending-ms', '20']);
    expect(events().filter((e) => e.event === 'wait.question')).toHaveLength(1);
    expect(JSON.stringify(posted)).not.toContain('Qual nicho');
  });

  it('keeps the hand up while another request is still open', async () => {
    pendingQueue = [
      { prompts: [], approvals: [{ requestId: 'a' }, { requestId: 'b' }], browserTakeovers: [] },
      { prompts: [], approvals: [{ requestId: 'b' }], browserTakeovers: [] },
    ];
    await runBridge(['--cycles', '2', '--pending-ms', '20']);
    expect(events().map((e) => e.event)).not.toContain('wait.end');
  });

  it('empties the office when OpenBot stops listening', async () => {
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-gone-'));
    const first = await runBridge(['--cycles', '2', '--pending-ms', '20']);
    expect(first.code).toBe(0);
    posted.length = 0;
    const res = await runBridge(['--once'], { OPENBOT_AUTOMATION_DIR: gone });
    expect(res.code).toBe(0);
    expect(res.out).toContain('Local scripts');
    expect(events()).toEqual([]);
    fs.rmSync(gone, { recursive: true, force: true });
  });

  it('retries an arrival the office missed while it was down', async () => {
    // The office refuses the very first event, then behaves normally.
    let refuseNext = true;
    const original = office.listeners('request')[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
    office.removeAllListeners('request');
    office.on('request', (req, res) => {
      if (refuseNext) {
        refuseNext = false;
        res.writeHead(503).end();
        return;
      }
      original(req, res);
    });

    // --roster-ms has a 2s floor, so the run has to span one more roster poll.
    await runBridge(['--cycles', '3', '--pending-ms', '1200', '--roster-ms', '2000']);

    office.removeAllListeners('request');
    office.on('request', original);
    // The refused agent.online is sent again instead of leaving the agent invisible
    // until the bridge itself restarts.
    expect(events().filter((e) => e.event === 'agent.online')).toHaveLength(1);
  });

  it('posts to AGENT_OFFICE_HOST when the office is on another interface', async () => {
    const res = await runBridge(['--once'], { AGENT_OFFICE_HOST: '127.0.0.1' });
    expect(res.out).toContain('Office on 127.0.0.1:');
    expect(events().some((e) => e.event === 'agent.online')).toBe(true);
  });

  it('ignores an AGENT_OFFICE_HOST that is not an IP literal', async () => {
    // A name could point anywhere, so it falls back to loopback instead.
    const res = await runBridge(['--once'], { AGENT_OFFICE_HOST: 'evil.example.com' });
    expect(res.out).toContain('Office on 127.0.0.1:');
    expect(events().some((e) => e.event === 'agent.online')).toBe(true);
  });

  it('ignores the turns that happened before it started', async () => {
    resetTurnsDb();
    wholeTurn(AGENT);
    await runBridge(['--once']);
    // A restart must not replay yesterday's work into the office.
    expect(events().map((e) => e.event)).not.toContain('turn.start');
  });

  it('reports a turn that starts and ends while it runs', async () => {
    resetTurnsDb();
    let polls = 0;
    let turnId = '';
    onPending = () => {
      polls += 1;
      if (polls === 2) turnId = startTurn(AGENT);
      if (polls === 3) endTurn(AGENT, turnId);
    };
    await runBridge(['--cycles', '4', '--pending-ms', '300']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('turn.start');
    expect(kinds).toContain('turn.end');
    expect(kinds.indexOf('turn.start')).toBeLessThan(kinds.indexOf('turn.end'));
  });

  it('catches a turn even when it ends between two polls', async () => {
    resetTurnsDb();
    let polls = 0;
    onPending = () => {
      polls += 1;
      // The turn opens and closes before the bridge looks again, so it is never
      // live at the moment of a poll. The finished row is what saves it.
      if (polls === 2) wholeTurn(AGENT);
    };
    await runBridge(['--cycles', '3', '--pending-ms', '300']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('turn.start');
    expect(kinds).toContain('turn.end');
  });

  it('gets an agent up again even when the turn closes with no new sequence', async () => {
    resetTurnsDb();
    let polls = 0;
    let turnId = '';
    onPending = () => {
      polls += 1;
      if (polls === 2) turnId = startTurn(AGENT);
      // The row goes terminal without moving the watermark, so there is nothing
      // new to read. Reconciling against the live answer still gets the agent up.
      if (polls === 3) endTurn(AGENT, turnId, { bumpSequence: false });
    };
    await runBridge(['--cycles', '4', '--pending-ms', '300']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('turn.start');
    expect(kinds.indexOf('turn.end')).toBeGreaterThan(kinds.indexOf('turn.start'));
  });

  it('does not replay a turn that is already over', async () => {
    resetTurnsDb();
    let polls = 0;
    let turnId = '';
    onPending = () => {
      polls += 1;
      if (polls === 2) turnId = wholeTurn(AGENT);
      // A late write touches the finished row and pushes it past the watermark a
      // second time. The turn is long over; the office must not see it twice.
      if (polls === 3) endTurn(AGENT, turnId);
    };
    await runBridge(['--cycles', '5', '--pending-ms', '300']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds.filter((k) => k === 'turn.start')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'turn.end')).toHaveLength(1);
  });

  it('finds the agent of a thread that is not named after it', async () => {
    resetTurnsDb();
    let polls = 0;
    onPending = () => {
      polls += 1;
      if (polls !== 2) return;
      // Chat threads carry their own id, not the agent's. The mapping lives in
      // projection_threads, which is where the agent has to be looked up.
      const db = openTurnsDb();
      const now = new Date().toISOString();
      seq += 2;
      db.prepare('INSERT INTO projection_threads VALUES (?, ?, ?, ?, ?, ?)').run('thread-7410edbb', AGENT, 'Chat', null, now, seq);
      db.prepare('INSERT INTO projection_turns VALUES (?, ?, ?, ?, ?, ?, ?)').run('turn-chat', 'thread-7410edbb', 'sess', 'completed', now, now, seq);
      db.close();
    };
    await runBridge(['--cycles', '4', '--pending-ms', '300']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('turn.start');
    expect(kinds).toContain('turn.end');
  });

  it('does not invent turns when the database cannot be read', async () => {
    fs.rmSync(path.join(tmp, 'openbot.db'), { force: true });
    const res = await runBridge(['--once']);
    expect(events().map((e) => e.event)).not.toContain('turn.start');
    expect(res.out).toContain('Could not read the turns');
  });

  it('re-seats an agent the office has forgotten', async () => {
    // The office drops agents that sit idle for hours (an abandoned Claude Code
    // session), which is wrong for a standing OpenBot agent. Whatever the reason,
    // the bridge notices and seats it again instead of leaving the office empty.
    let polls = 0;
    onPending = () => {
      polls += 1;
      if (polls === 1) officeAgents.clear(); // the office forgot, without telling anyone
    };
    // Two roster polls in one run: --roster-ms has a 2s floor, so the cycles
    // have to be spaced past it.
    await runBridge(['--cycles', '2', '--pending-ms', '2100', '--roster-ms', '2000']);
    onPending = null;

    // Once on arrival, once after the office lost it — in the same process, so the
    // bridge's own memory did not hide the gap.
    expect(events().filter((e) => e.event === 'agent.online')).toHaveLength(2);
  });

  it('exits cleanly when the office config is missing', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'office-gone-'));
    const res = await runBridge(['--once'], { AGENT_OFFICE_HOME: empty });
    expect(res.code).toBe(1);
    expect(res.out).toContain('npm run setup');
    fs.rmSync(empty, { recursive: true, force: true });
  });
});
