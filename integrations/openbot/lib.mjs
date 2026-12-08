/**
 * Shared helpers for the OpenBot integration (bridge.mjs and notify.mjs).
 *
 * Nothing here reads conversation content: the only OpenBot fields that leave this
 * process are the agent id, the agent name, an opaque request id and the category of
 * an approval. Commands, folders, question texts and answers are never forwarded.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const PROVIDER = 'openbot';
export const TOKEN_HEADER = 'x-agent-office-token';
export const DEFAULT_OFFICE_PORT = 4317;
export const POST_TIMEOUT_MS = 4000;
export const OPENBOT_TIMEOUT_MS = 8000;

/**
 * The office listens on 127.0.0.1 by default. A host that runs it on another
 * interface (for example a Docker bridge, so a container can open the page)
 * sets AGENT_OFFICE_HOST to that address; only an IP literal is accepted, so a
 * name cannot send these events somewhere else.
 */
export function officeHost() {
  const raw = (process.env.AGENT_OFFICE_HOST || '').trim();
  if (!raw) return '127.0.0.1';
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (m && m.slice(1).every((x) => Number(x) <= 255)) return raw;
  return '127.0.0.1';
}

/** Categories are kept only when they look like a safe label, never free text. */
const RE_CATEGORY = /^[a-z_]{1,40}$/;

export function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** The OpenBot application data folder, per platform (docs/automation.md). */
export function openBotAutomationDir() {
  const override = process.env.OPENBOT_AUTOMATION_DIR;
  if (override && override.trim()) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'OpenBot', 'automation');
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'OpenBot', 'automation');
  }
  return path.join(home, '.config', 'OpenBot', 'automation');
}

/**
 * Read the Local scripts API url and token. OpenBot makes a new token and port at
 * every start and deletes the files when no agent allows local scripts, so callers
 * re-read this on each cycle instead of caching it.
 */
export function readOpenBotEndpoint(dir = openBotAutomationDir()) {
  try {
    const url = fs.readFileSync(path.join(dir, 'url'), 'utf8').trim();
    const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
    const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(url);
    if (!m || !token) return null;
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, token };
  } catch {
    return null;
  }
}

/** The Agent Office 3D service: same config lookup as the Claude Code hook. */
export function readOfficeConfig() {
  const candidates = [];
  const home = process.env.AGENT_OFFICE_HOME;
  if (home && home.trim()) candidates.push(path.join(path.resolve(home), 'config.json'));
  else candidates.push(path.join(os.homedir(), '.agent-office-3d', 'config.json'));
  for (const file of candidates) {
    const cfg = readJsonFile(file);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    if (typeof cfg.token !== 'string' || !/^[a-f0-9]{32,128}$/.test(cfg.token)) continue;
    let port = Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536 ? cfg.port : DEFAULT_OFFICE_PORT;
    const envPort = Number(process.env.AGENT_OFFICE_PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) port = envPort;
    return { port, token: cfg.token };
  }
  return null;
}

/** Minimal loopback JSON request. Resolves { status, body } and never throws. */
export function request({ port, method, path: urlPath, token, body, timeoutMs }) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const headers = { accept: 'application/json' };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    if (token) headers.authorization = `Bearer ${token}`;
    try {
      const req = http.request(
        { host: '127.0.0.1', port, path: urlPath, method, headers, signal: controller.signal, agent: false },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            // A runaway response is dropped rather than buffered.
            if (size <= 2 * 1024 * 1024) chunks.push(c);
          });
          res.on('end', () => {
            let parsed;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              parsed = null;
            }
            done({ status: res.statusCode ?? 0, body: parsed });
          });
          res.on('error', () => done({ status: 0, body: null }));
        },
      );
      req.on('error', () => done({ status: 0, body: null }));
      if (payload) req.end(payload);
      else req.end();
    } catch {
      done({ status: 0, body: null });
    }
  });
}

/** The office token travels in its own header, not as a bearer. */
export function postOfficeEvent(office, payload, ts = Date.now()) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify({ v: 1, source: 'hook', ts, payload }), 'utf8');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      const req = http.request(
        {
          host: officeHost(),
          port: office.port,
          path: `/api/events/${PROVIDER}`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            [TOKEN_HEADER]: office.token,
          },
          signal: controller.signal,
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', () => done({ status: res.statusCode ?? 0 }));
          res.on('error', () => done({ status: 0 }));
        },
      );
      req.on('error', () => done({ status: 0 }));
      req.end(body);
    } catch {
      done({ status: 0 });
    }
  });
}

/**
 * The session ids the office currently knows, or null when it cannot be asked.
 * The bridge compares this with its own roster so a divergence — the office
 * restarted, or dropped an agent that had been idle for hours — heals by itself
 * instead of leaving an empty office until someone restarts the bridge.
 */
export function readOfficeAgents(office) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      const req = http.request(
        {
          host: officeHost(),
          port: office.port,
          path: '/api/state',
          method: 'GET',
          headers: { accept: 'application/json', [TOKEN_HEADER]: office.token },
          signal: controller.signal,
          agent: false,
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size <= 4 * 1024 * 1024) chunks.push(c);
          });
          res.on('end', () => {
            if (res.statusCode !== 200) return done(null);
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const ids = new Set();
              for (const a of Array.isArray(body?.agents) ? body.agents : []) {
                if (typeof a?.sessionId === 'string') ids.add(a.sessionId);
              }
              done(ids);
            } catch {
              done(null);
            }
          });
          res.on('error', () => done(null));
        },
      );
      req.on('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

/** Keep a short, safe label or nothing at all. */
export function safeCategory(v) {
  return typeof v === 'string' && RE_CATEGORY.test(v) ? v : undefined;
}

/** Agent and request ids must look like ids; anything else is dropped. */
export function safeId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : undefined;
}

/** A display name, stripped of control characters and capped. */
export function safeName(v, max = 40) {
  if (typeof v !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
