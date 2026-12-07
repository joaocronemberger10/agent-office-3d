#!/usr/bin/env node
/**
 * Agent Office 3D — tell the office that an OpenBot agent started or finished working.
 *
 *   node integrations/openbot/notify.mjs --event turn.start --agent "Lescano" --detail "Garimpo de leads"
 *   node integrations/openbot/notify.mjs --event turn.end   --agent agent-1
 *
 * Polling cannot see a turn, so each agent's routine calls this as its first and last
 * step. It is deliberately forgiving: whatever goes wrong, it prints one line and exits
 * 0, so a routine never fails because the office is down.
 *
 * --agent takes the agent's id or its name as shown in OpenBot (names are resolved
 * through the Local scripts API, which only lists agents that allow local scripts).
 */
import { parseArgs } from 'node:util';
import {
  OPENBOT_TIMEOUT_MS,
  isPlainObject,
  openBotAutomationDir,
  postOfficeEvent,
  readOfficeConfig,
  readOpenBotEndpoint,
  request,
  safeCategory,
  safeId,
  safeName,
} from './lib.mjs';

const EVENTS = new Set(['turn.start', 'turn.end', 'turn.error', 'task.created', 'task.completed']);

const USAGE = `Usage: node integrations/openbot/notify.mjs --event <event> --agent <id|name> [options]
  --event <event>    ${[...EVENTS].join(', ')}
  --agent <id|name>  the OpenBot agent, by id or by the name shown in OpenBot
  --detail <text>    short label shown in the office, e.g. the routine's name (max 100 chars)
  --error-kind <k>   for --event turn.error: a short category such as "timeout"
  --quiet            print nothing
  --help`;

const out = (msg) => process.stdout.write(`[agent-office-3d openbot] ${msg}\n`);

/** Find the agent id for a name, when the caller passed a name instead of an id. */
async function resolveAgent(nameOrId) {
  const ob = readOpenBotEndpoint();
  if (!ob) return { id: safeId(nameOrId), name: undefined, note: `no Local scripts endpoint in ${openBotAutomationDir()}` };
  const res = await request({
    port: ob.port,
    method: 'GET',
    path: '/v1/agents',
    token: ob.token,
    timeoutMs: OPENBOT_TIMEOUT_MS,
  });
  if (res.status !== 200 || !Array.isArray(res.body)) {
    return { id: safeId(nameOrId), name: undefined, note: `GET /v1/agents answered HTTP ${res.status}` };
  }
  const wanted = nameOrId.trim().toLowerCase();
  let byName;
  for (const raw of res.body) {
    if (!isPlainObject(raw)) continue;
    const id = safeId(raw.id);
    if (!id) continue;
    const name = safeName(raw.name);
    if (id === nameOrId) return { id, name };
    if (name && name.toLowerCase() === wanted) byName = { id, name };
  }
  if (byName) return byName;
  return { id: safeId(nameOrId), name: undefined, note: `no agent named "${nameOrId}" allows local scripts` };
}

async function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        event: { type: 'string' },
        agent: { type: 'string' },
        detail: { type: 'string' },
        'error-kind': { type: 'string' },
        quiet: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    out(err instanceof Error ? err.message : String(err));
    out(USAGE);
    return;
  }
  const say = (msg) => {
    if (!values.quiet) out(msg);
  };
  if (values.help) return out(USAGE);

  if (!values.event || !EVENTS.has(values.event)) return say(`--event must be one of: ${[...EVENTS].join(', ')}`);
  if (!values.agent || !values.agent.trim()) return say('--agent is required (the agent id or its name in OpenBot)');

  const office = readOfficeConfig();
  if (!office) return say('No Agent Office 3D config found. Run "npm run setup" there first.');

  const { id, name, note } = await resolveAgent(values.agent);
  if (!id) return say(`Could not identify the agent "${values.agent}"${note ? ` (${note})` : ''}.`);
  if (note) say(note);

  const payload = { event: values.event, agent_id: id };
  if (name) payload.agent_name = name;
  const detail = safeName(values.detail, 100);
  if (detail) payload.detail = detail;
  if (values.event === 'turn.error') {
    const errorKind = safeCategory(values['error-kind']);
    if (errorKind) payload.error_kind = errorKind;
  }

  const res = await postOfficeEvent(office, payload);
  if (res.status >= 200 && res.status < 300) say(`${values.event} sent for ${name || id}.`);
  else if (res.status === 0) say('The office service is not reachable (is "npm start" running?).');
  else say(`The office answered HTTP ${res.status}.`);
}

// A routine step must never fail because of the office.
main(process.argv.slice(2)).catch((err) => {
  out(`Unexpected error: ${err instanceof Error ? err.name : 'error'}`);
});
