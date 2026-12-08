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

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bridge-'));

  office = http.createServer((req, res) => {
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
  onPending = null;
  agents = [{ id: AGENT, name: 'Lescano' }];
  pendingQueue = [{ prompts: [], approvals: [], browserTakeovers: [] }];
});

/** A stand-in for OpenBot's database, with only the table the bridge reads. */
function writeTurnsDb(active: { agentId: string; turnId: string }[]) {
  const file = path.join(tmp, 'openbot.db');
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT, title TEXT, active_turn_id TEXT)');
  const insert = db.prepare('INSERT INTO projection_threads VALUES (?, ?, ?, ?)');
  for (const row of active) insert.run(`openbot-thread-${row.agentId}`, row.agentId, 'x', row.turnId);
  db.close();
  return file;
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

  it('reports a turn the moment OpenBot records it', async () => {
    writeTurnsDb([{ agentId: AGENT, turnId: 'turn-1' }]);
    await runBridge(['--once']);
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('agent.online');
    expect(kinds).toContain('turn.start');
  });

  it('ends the turn when it leaves the database', async () => {
    writeTurnsDb([{ agentId: AGENT, turnId: 'turn-1' }]);
    // The turn disappears while the bridge is running: emptied after its first poll.
    let polls = 0;
    onPending = () => {
      polls += 1;
      // The bridge reads the turns after the pending poll, so emptying it on the
      // second call means cycle 1 sees the turn and cycle 2 sees it gone.
      if (polls === 2) writeTurnsDb([]);
    };
    await runBridge(['--cycles', '2', '--pending-ms', '400']);
    onPending = null;
    const kinds = events().map((e) => e.event);
    expect(kinds).toContain('turn.start');
    expect(kinds).toContain('turn.end');
    expect(kinds.indexOf('turn.start')).toBeLessThan(kinds.indexOf('turn.end'));
  });

  it('does not invent turns when the database cannot be read', async () => {
    fs.rmSync(path.join(tmp, 'openbot.db'), { force: true });
    const res = await runBridge(['--once']);
    expect(events().map((e) => e.event)).not.toContain('turn.start');
    expect(res.out).toContain('Could not read the turns');
  });

  it('exits cleanly when the office config is missing', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'office-gone-'));
    const res = await runBridge(['--once'], { AGENT_OFFICE_HOME: empty });
    expect(res.code).toBe(1);
    expect(res.out).toContain('npm run setup');
    fs.rmSync(empty, { recursive: true, force: true });
  });
});
