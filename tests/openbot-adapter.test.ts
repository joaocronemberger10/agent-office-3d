import { describe, expect, it } from 'vitest';
import { normalizeOpenBot, openBotAdapter, OPENBOT_EVENT_MAP } from '../server/adapters/openbot/index.ts';
import { getAdapter, listProviders } from '../server/adapters/index.ts';
import { OfficeEngine } from '../shared/engine.ts';
import type { NormalizedEvent } from '../shared/protocol.ts';

const NOW = 1_780_000_000_000;
const AID = 'agent-lescano-01';

function env(payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { v: 1, source: 'hook', ts: NOW, payload, ...extra };
}

function one(payload: Record<string, unknown>, extra: Record<string, unknown> = {}): NormalizedEvent {
  const out = normalizeOpenBot(env(payload, extra), NOW);
  expect(out).toHaveLength(1);
  return out[0];
}

describe('registration', () => {
  it('is an implemented adapter', () => {
    expect(openBotAdapter.implemented).toBe(true);
    expect(getAdapter('openbot')).toBe(openBotAdapter);
    expect(listProviders()).toContain('openbot');
  });
});

describe('envelope validation', () => {
  const base = { event: 'turn.end', agent_id: AID };

  it.each([
    ['null', null],
    ['string', 'hello'],
    ['array', [env(base)]],
    ['wrong version', { ...env(base), v: 2 }],
    ['bad source', { ...env(base), source: 'browser' }],
    ['payload not object', { ...env(base), payload: 'x' }],
  ])('rejects %s', (_name, body) => {
    expect(normalizeOpenBot(body, NOW)).toEqual([]);
  });

  it('falls back to the receipt time when ts is absurd', () => {
    expect(one({ ...base }, { ts: NOW - 5 * 24 * 60 * 60 * 1000 }).ts).toBe(NOW);
    expect(one({ ...base }, { ts: 'soon' }).ts).toBe(NOW);
  });

  it('marks simulator events', () => {
    expect(one({ ...base }, { source: 'simulator' }).simulated).toBe(true);
    expect(one({ ...base }).simulated).toBeUndefined();
  });
});

describe('required fields', () => {
  it('drops an unknown event name', () => {
    expect(normalizeOpenBot(env({ event: 'agent.danced', agent_id: AID }), NOW)).toEqual([]);
    expect(normalizeOpenBot(env({ agent_id: AID }), NOW)).toEqual([]);
  });

  it('drops an event without a usable agent id', () => {
    expect(normalizeOpenBot(env({ event: 'turn.end' }), NOW)).toEqual([]);
    expect(normalizeOpenBot(env({ event: 'turn.end', agent_id: 'a b/../c' }), NOW)).toEqual([]);
    expect(normalizeOpenBot(env({ event: 'turn.end', agent_id: 'x'.repeat(129) }), NOW)).toEqual([]);
  });

  it('does not inherit prototype properties as event names', () => {
    expect(normalizeOpenBot(env({ event: 'constructor', agent_id: AID }), NOW)).toEqual([]);
    expect(normalizeOpenBot(env({ event: 'toString', agent_id: AID }), NOW)).toEqual([]);
  });

  it('uses the OpenBot agent id as the session id', () => {
    expect(one({ event: 'turn.start', agent_id: AID }).sessionId).toBe(AID);
  });
});

describe('event mapping', () => {
  it.each(Object.entries(OPENBOT_EVENT_MAP))('maps %s', (event, kind) => {
    expect(one({ event, agent_id: AID }).kind).toBe(kind);
  });

  it('labels a question and a browser takeover as notifications that need the person', () => {
    expect(one({ event: 'wait.question', agent_id: AID }).notificationType).toBe('agent_needs_input');
    expect(one({ event: 'wait.browser', agent_id: AID }).notificationType).toBe('elicitation_url_dialog');
  });

  it('keeps an error category only for a failed turn', () => {
    expect(one({ event: 'turn.error', agent_id: AID, error_kind: 'timeout' }).errorKind).toBe('timeout');
    expect(one({ event: 'turn.error', agent_id: AID, error_kind: 'Connection reset by peer' }).errorKind).toBeUndefined();
    expect(one({ event: 'turn.end', agent_id: AID, error_kind: 'timeout' }).errorKind).toBeUndefined();
  });

  it('carries the agent name so the office shows the real agent', () => {
    expect(one({ event: 'agent.online', agent_id: AID, agent_name: 'Lescano' }).agentName).toBe('Lescano');
  });
});

describe('privacy', () => {
  it('ignores everything the bridge is not allowed to send', () => {
    const ev = one({
      event: 'wait.approval',
      agent_id: AID,
      agent_name: 'Jéssica',
      detail: 'bash',
      // None of these may ever reach the office, even when posted directly.
      command: 'curl -H "Authorization: Bearer sk-live-SECRET" https://api.example.com',
      cwd: '/home/joao/clientes/segredo',
      reason: 'The agent wants to deploy the site for ACME Ltda',
      question: 'Qual a senha do painel?',
      answer: 'hunter2',
      permissions: ['all'],
      grantRoot: true,
      threadId: 'thread-1',
      transcript_path: '/home/joao/.openbot/transcript.jsonl',
    });
    const serialized = JSON.stringify(ev);
    for (const secret of ['sk-live', 'curl', 'segredo', 'ACME', 'senha', 'hunter2', 'transcript', 'thread-1']) {
      expect(serialized).not.toContain(secret);
    }
    expect(ev.detail).toBe('bash');
    expect(ev.agentName).toBe('Jéssica');
  });

  it('keeps only a safe category as the approval detail', () => {
    expect(one({ event: 'wait.approval', agent_id: AID, detail: 'write_file' }).detail).toBe('write_file');
    const long = one({ event: 'turn.start', agent_id: AID, detail: 'x'.repeat(400) });
    expect(long.detail && Array.from(long.detail).length).toBeLessThanOrEqual(100);
  });

  it('strips control and bidi characters from names', () => {
    const ev = one({ event: 'agent.online', agent_id: AID, agent_name: 'Le\u0000sca‮no\n' });
    expect(ev.agentName).toBe('Le sca no');
  });

  it('never sets a project path', () => {
    const ev = one({ event: 'turn.start', agent_id: AID, cwd: '/home/joao/projeto', projectPath: '/x' });
    expect(ev.projectPath).toBeUndefined();
    expect(ev.projectName).toBeUndefined();
  });
});

describe('through the engine', () => {
  function run(events: Record<string, unknown>[]): OfficeEngine {
    const engine = new OfficeEngine();
    let t = NOW;
    for (const payload of events) {
      t += 1000;
      for (const ev of normalizeOpenBot(env(payload, { ts: t }), t)) engine.ingest(ev);
    }
    return engine;
  }

  const agentOf = (engine: OfficeEngine) => engine.snapshot().agents.find((a) => a.sessionId === AID);

  it('seats a named agent, works, raises its hand and goes back to work', () => {
    const engine = run([
      { event: 'agent.online', agent_id: AID, agent_name: 'Lescano' },
      { event: 'turn.start', agent_id: AID, agent_name: 'Lescano', detail: 'Garimpo de leads' },
    ]);
    expect(agentOf(engine)?.name).toBe('Lescano');
    expect(agentOf(engine)?.state).toBe('working');

    let t = NOW + 10_000;
    const feed = (payload: Record<string, unknown>) => {
      t += 1000;
      for (const ev of normalizeOpenBot(env(payload, { ts: t }), t)) engine.ingest(ev);
    };

    feed({ event: 'wait.approval', agent_id: AID, agent_name: 'Lescano', detail: 'bash' });
    expect(agentOf(engine)?.state).toBe('waiting');

    feed({ event: 'wait.end', agent_id: AID, agent_name: 'Lescano' });
    expect(agentOf(engine)?.state).toBe('working');

    feed({ event: 'turn.end', agent_id: AID, agent_name: 'Lescano' });
    expect(agentOf(engine)?.state).toBe('done');
  });

  it('a question also raises the hand', () => {
    const engine = run([
      { event: 'agent.online', agent_id: AID, agent_name: 'Jéssica' },
      { event: 'turn.start', agent_id: AID },
      { event: 'wait.question', agent_id: AID },
    ]);
    expect(agentOf(engine)?.state).toBe('waiting');
  });

  it('a failed turn is an error, and leaving disconnects the agent', () => {
    const failed = run([
      { event: 'agent.online', agent_id: AID, agent_name: 'Sosa' },
      { event: 'turn.start', agent_id: AID },
      { event: 'turn.error', agent_id: AID, error_kind: 'timeout' },
    ]);
    expect(agentOf(failed)?.state).toBe('error');

    const gone = run([
      { event: 'agent.online', agent_id: AID, agent_name: 'Sosa' },
      { event: 'agent.offline', agent_id: AID },
    ]);
    expect(agentOf(gone)?.state).toBe('disconnected');
  });

  it('wait.end does nothing when the agent is not waiting', () => {
    const engine = run([
      { event: 'agent.online', agent_id: AID, agent_name: 'Léo' },
      { event: 'turn.start', agent_id: AID },
      { event: 'wait.end', agent_id: AID },
    ]);
    expect(agentOf(engine)?.state).toBe('working');
  });
});
