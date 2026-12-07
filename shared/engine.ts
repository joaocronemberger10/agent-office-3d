/**
 * OfficeEngine — pure, deterministic state machine that turns NormalizedEvents
 * into AgentSnapshots. Shared by the local service (real events) and by the
 * browser demo mode (simulated events), so both behave identically.
 *
 * Design rules:
 *  - Never invent failures: only `tool.error` (non-interrupt) and `turn.error`
 *    produce error indicators. Silence is NOT an error: long inactivity while
 *    "working" becomes `unknown`, never `error`; after `inactiveRemoveMs` with
 *    no events at all the agent is removed (abandoned session).
 *  - Async hooks can arrive slightly out of order, so an event older than the
 *    agent's current state never changes the state (it is still logged).
 *  - No Node.js or DOM APIs. Time is injected for tests.
 */
import {
  AGENT_COLORS,
  DESK_COUNT,
  type ActivityEntry,
  type ActivityLevel,
  type AgentSnapshot,
  type AgentState,
  type NormalizedEvent,
  type OfficeSnapshot,
} from './protocol.ts';

export interface EngineOptions {
  /** Main agent: how long the "done" celebration lasts before going back to "available". */
  doneToAvailableMs: number;
  /** Subagent: how long it stays "done" before leaving (disconnected). */
  subagentDoneLingerMs: number;
  /** Subagent: how long a disconnected subagent stays visible before removal. */
  subagentRemoveMs: number;
  /** Main agent: how long a disconnected session stays visible before removal. */
  sessionRemoveMs: number;
  /** "working" with no events for this long becomes "unknown" (not error!). */
  staleWorkingMs: number;
  /**
   * Any agent (main or subagent, whatever its state) with no events for this long
   * is removed from the office, together with its subagents. Cleans up sessions
   * whose terminal was killed without a SessionEnd hook. `0` disables it.
   */
  inactiveRemoveMs: number;
  /** Duration of the transient red badge after a real tool failure. */
  toolErrorBadgeMs: number;
  maxActivity: number;
  maxRecentPerAgent: number;
  deskCount: number;
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = {
  doneToAvailableMs: 8_000,
  subagentDoneLingerMs: 12_000,
  subagentRemoveMs: 8_000,
  sessionRemoveMs: 10 * 60_000,
  staleWorkingMs: 5 * 60_000,
  inactiveRemoveMs: 3 * 60 * 60_000,
  toolErrorBadgeMs: 6_000,
  maxActivity: 300,
  maxRecentPerAgent: 25,
  deskCount: DESK_COUNT,
};

export type EngineChange =
  | { type: 'agent.upsert'; agent: AgentSnapshot }
  | { type: 'agent.remove'; key: string }
  | { type: 'activity'; entry: ActivityEntry };

export type EngineListener = (change: EngineChange) => void;

/** Tools that launch subagents in Claude Code ("Task" was the legacy name of "Agent"). */
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

const WAITING_NOTIFICATIONS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** Friendly character names (computing pioneers). Deterministic per agent key. */
export const FRIENDLY_NAMES = [
  'Ada', 'Grace', 'Alan', 'Linus', 'Margaret', 'Dennis', 'Barbara', 'Ken', 'Radia', 'Guido',
  'Katherine', 'Tim', 'Hedy', 'Donald', 'Frances', 'Bjarne', 'Anders', 'Yukihiro', 'Edsger', 'Sophie',
  'Brendan', 'Joan', 'Niklaus', 'Evelyn', 'Larry', 'Mary', 'James', 'Annie', 'Rich', 'Lynn',
];

/** FNV-1a 32-bit hash. */
export function hashString(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function basename(p: string | undefined): string | undefined {
  if (!p) return undefined;
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

interface PendingSubagent {
  ts: number;
  toolUseId?: string;
  subagentType?: string;
  detail?: string;
  /** When the launching Agent/Task call finished (PostToolUse). Pruned shortly after. */
  endedAt?: number;
}

/** Claude Code runs "general-purpose" when an Agent call omits subagent_type. */
const DEFAULT_SUBAGENT_TYPE = 'general-purpose';
/** A pending launch whose Agent call already ended is dropped after this grace period. */
const PENDING_ENDED_GRACE_MS = 5_000;
/** A subagent seen this close to an Agent tool.start (either order) may be that call's subagent. */
const LATE_LAUNCH_ATTACH_MS = 2_000;
/** Main "waiting" from a notification this close to a subagent's PermissionRequest is that subagent's prompt. */
const CHILD_PERMISSION_LINK_MS = 5_000;
/** idle_prompt is trusted over a "working" state once the agent was silent this long. */
const IDLE_PROMPT_SILENCE_MS = 30_000;

/** Engine-internal subagent bookkeeping (never sent to clients). */
interface SubagentMeta {
  /** True once matched with the Agent/Task call that launched it. */
  claimed: boolean;
  /** tool_use_id of the main agent's Agent/Task call that launched this subagent. */
  launchToolUseId?: string;
  /** Subagent type reported by the provider at creation. */
  agentType?: string;
}

export class OfficeEngine {
  readonly options: EngineOptions;
  private agents = new Map<string, AgentSnapshot>();
  private activity: ActivityEntry[] = [];
  private listeners = new Set<EngineListener>();
  private pendingSubagents = new Map<string, PendingSubagent[]>();
  private subagentMeta = new Map<string, SubagentMeta>();
  /** main key -> subagent key whose permission prompt put the main in "waiting". */
  private waitingForChild = new Map<string, string>();
  private seq = 0;
  private now: () => number;

  constructor(options: Partial<EngineOptions> = {}, now: () => number = () => Date.now()) {
    this.options = { ...DEFAULT_ENGINE_OPTIONS, ...options };
    this.now = now;
  }

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): OfficeSnapshot {
    return {
      agents: [...this.agents.values()].map((a) => ({ ...a, recent: [...a.recent] })),
      activity: [...this.activity],
      serverTime: this.now(),
    };
  }

  getAgent(key: string): AgentSnapshot | undefined {
    return this.agents.get(key);
  }

  get size(): number {
    return this.agents.size;
  }

  /** Remove every agent (used by demo mode resets). */
  reset(): void {
    for (const key of [...this.agents.keys()]) this.removeAgent(key);
    this.activity = [];
    this.pendingSubagents.clear();
    this.subagentMeta.clear();
    this.waitingForChild.clear();
  }

  /* ------------------------------------------------------------------------ */

  ingest(ev: NormalizedEvent): void {
    if (!ev || typeof ev.sessionId !== 'string' || ev.sessionId.length === 0) return;
    const ts = Number.isFinite(ev.ts) ? ev.ts : this.now();
    const e: NormalizedEvent = { ...ev, ts };

    // SessionEnd of a session we never saw (e.g. opened before the service started):
    // nothing to close, and creating it would leave a ghost holding a desk.
    if (e.kind === 'session.end' && !this.agents.has(mainKeyOf(e))) return;

    const main = this.ensureMain(e);
    const target = e.agentId ? this.ensureSubagent(e, main) : main;
    const changed = new Set<AgentSnapshot>([main, target]);
    const mainLastEventBefore = main.lastEventAt;
    const targetLastEventBefore = target.lastEventAt;

    // Refresh metadata.
    target.lastEventAt = Math.max(target.lastEventAt, ts);
    if (e.projectPath && !main.projectPath) main.projectPath = e.projectPath;
    if (e.projectName && !main.projectName) main.projectName = e.projectName;
    if (e.model && target === main) main.model = e.model;
    if (target !== main) {
      main.lastEventAt = Math.max(main.lastEventAt, ts);
      // A running subagent means its parent is mid-turn. A SubagentStop is not
      // evidence of that (background subagents can finish after the main turn ended).
      if (
        e.kind !== 'subagent.stop' &&
        e.kind !== 'session.end' &&
        ts >= main.stateSince &&
        (main.state === 'unknown' || main.state === 'available')
      ) {
        this.setState(main, 'working', 'subagent.activity', ts);
      }
    }

    const canChangeState = ts >= target.stateSince;
    let level: ActivityLevel = 'info';
    const params: Record<string, string | number> = {};
    if (e.toolName) params.tool = e.toolName;
    if (e.detail) params.detail = e.detail;
    if (e.agentType) params.type = e.agentType;
    let logIt = true;

    switch (e.kind) {
      case 'session.start': {
        if (e.reason) params.reason = e.reason;
        // Auto-compaction re-fires SessionStart(source=compact) in the middle of a turn.
        const midTurn = target.state === 'working' || target.state === 'waiting';
        if (canChangeState && !(e.reason === 'compact' && midTurn)) this.setState(target, 'available', 'session.start', ts);
        break;
      }

      case 'session.end':
        if (e.reason) params.reason = e.reason;
        // SessionEnd is terminal: it wins over time-based transitions (tick sets
        // stateSince to "now", which can be slightly after the hook's timestamp),
        // and only loses to a real event that is newer than it.
        if (!canChangeState && ts < mainLastEventBefore) break;
        if (main.state !== 'disconnected') this.setState(main, 'disconnected', 'session.end', ts);
        main.currentTool = undefined;
        for (const a of this.agents.values()) {
          if (a.parentKey === main.key && a.state !== 'disconnected') {
            this.setState(a, 'disconnected', 'session.end', ts);
            changed.add(a);
          }
        }
        break;

      case 'prompt.submit':
        if (canChangeState) this.setState(target, 'working', 'prompt.submit', ts);
        target.currentTool = undefined;
        break;

      case 'tool.start':
        target.toolCount += 1;
        if (canChangeState) {
          this.setState(target, 'working', 'tool.start', ts);
          target.currentTool = e.toolName;
        }
        if (e.toolName && SUBAGENT_TOOLS.has(e.toolName) && target === main) {
          // Async hooks run in separate processes: the SubagentStart may have been
          // processed before this PreToolUse. Attach to that subagent instead of queueing
          // an entry the NEXT subagent would wrongly take.
          const early = this.findEarlySubagent(main, e);
          if (early) {
            if (e.detail) early.currentTask = e.detail;
            const meta = this.subagentMeta.get(early.key);
            if (meta) {
              meta.claimed = true;
              meta.launchToolUseId = e.toolUseId;
            }
            changed.add(early);
          } else {
            const queue = this.pendingSubagents.get(main.key) ?? [];
            queue.push({ ts, toolUseId: e.toolUseId, subagentType: e.subagentType, detail: e.detail });
            this.pendingSubagents.set(main.key, queue.slice(-20));
          }
        }
        break;

      case 'tool.end':
        logIt = false; // tool.start already logged; keep the feed readable
        if (e.toolName && SUBAGENT_TOOLS.has(e.toolName) && target === main) this.markPendingEnded(main.key, e.toolUseId, ts);
        if (canChangeState && (target.state === 'waiting' || target.state === 'unknown' || target.state === 'available')) {
          this.setState(target, 'working', 'tool.end', ts);
        }
        break;

      case 'tool.error':
        // A failed/denied subagent launch will never produce a SubagentStart.
        if (e.toolName && SUBAGENT_TOOLS.has(e.toolName) && target === main) this.dropPendingSubagent(main.key, e.toolUseId);
        if (e.isInterrupt) {
          // User interrupt (Esc): the turn is over and no Stop hook follows. Not a failure.
          level = 'warning';
          params.reason = 'interrupt';
          if (canChangeState) this.setState(target, target.kind === 'main' ? 'available' : 'done', 'interrupt', ts);
          target.currentTool = undefined;
          // Esc on the main's Agent/Task call also stops the subagent it launched, and
          // no SubagentStop may follow: end it now instead of leaving a ghost at its desk.
          if (target === main && e.toolName && SUBAGENT_TOOLS.has(e.toolName) && e.toolUseId) {
            for (const child of this.childrenOf(main)) {
              if (this.subagentMeta.get(child.key)?.launchToolUseId !== e.toolUseId) continue;
              if (child.state === 'done' || child.state === 'disconnected' || ts < child.stateSince) continue;
              this.setState(child, 'done', 'parent.interrupt', ts);
              child.currentTool = undefined;
              changed.add(child);
            }
          }
        } else {
          level = 'error';
          target.errorCount += 1;
          target.lastError = { ts, tool: e.toolName, kind: e.errorKind };
          target.toolErrorUntil = ts + this.options.toolErrorBadgeMs;
          if (canChangeState && target.state !== 'working') this.setState(target, 'working', 'tool.error', ts);
        }
        break;

      case 'permission.request':
        level = 'warning';
        if (canChangeState) this.setState(target, 'waiting', 'permission.request', ts);
        // The main's permission_prompt Notification may have been processed first.
        if (
          target !== main &&
          main.state === 'waiting' &&
          main.stateReason?.startsWith('notification.') === true &&
          Math.abs(ts - main.stateSince) <= CHILD_PERMISSION_LINK_MS &&
          !this.waitingForChild.has(main.key)
        ) {
          this.waitingForChild.set(main.key, target.key);
        }
        break;

      case 'permission.denied':
        level = 'warning';
        if (e.toolName && SUBAGENT_TOOLS.has(e.toolName) && target === main) this.dropPendingSubagent(main.key, e.toolUseId);
        if (canChangeState && target.state === 'waiting') this.setState(target, 'working', 'permission.denied', ts);
        break;

      // The person answered the pending request (allowed, denied or cancelled) and the agent
      // moves on. Providers that only observe that a request disappeared use this instead of
      // claiming a denial.
      case 'permission.resolved':
        if (canChangeState && target.state === 'waiting') this.setState(target, 'working', 'permission.resolved', ts);
        break;

      case 'notification': {
        const nt = e.notificationType ?? 'unknown';
        params.type = nt;
        if (WAITING_NOTIFICATIONS.has(nt)) {
          level = 'warning';
          if (canChangeState) {
            this.setState(target, 'waiting', `notification.${nt}`, ts);
            // Notification has no agent_id: if a subagent is the one asking, remember it so
            // the main resumes "working" once that subagent continues.
            if (target === main) {
              const asking = this.childrenOf(main).find(
                (c) => c.state === 'waiting' && c.stateReason === 'permission.request',
              );
              if (asking) this.waitingForChild.set(main.key, asking.key);
              else this.waitingForChild.delete(main.key);
            }
          }
        } else if (nt === 'idle_prompt') {
          // idle_prompt proves the prompt is idle. Only a "working" state backed by a
          // recent own event (e.g. a long tool still running) is kept.
          if (
            canChangeState &&
            (target.state !== 'working' ||
              target.stateReason === 'subagent.activity' ||
              ts - targetLastEventBefore >= IDLE_PROMPT_SILENCE_MS)
          ) {
            this.setState(target, 'available', 'notification.idle_prompt', ts);
          }
        }
        break;
      }

      case 'turn.stop':
        level = 'success';
        if (canChangeState) this.setState(target, 'done', 'turn.stop', ts);
        target.currentTool = undefined;
        break;

      case 'turn.error':
        level = 'error';
        if (e.errorKind) params.reason = e.errorKind;
        target.errorCount += 1;
        target.lastError = { ts, kind: e.errorKind };
        if (canChangeState) this.setState(target, 'error', 'turn.error', ts);
        target.currentTool = undefined;
        break;

      case 'subagent.start':
        if (canChangeState) this.setState(target, 'working', 'subagent.start', ts);
        break;

      case 'subagent.stop':
        level = 'success';
        if (canChangeState) this.setState(target, 'done', 'subagent.stop', ts);
        target.currentTool = undefined;
        // The main was only "working" because of (background) subagent activity: when
        // the last busy subagent stops, the main is idle again.
        if (
          target !== main &&
          main.state === 'working' &&
          main.stateReason === 'subagent.activity' &&
          ts >= main.stateSince &&
          !this.childrenOf(main).some((c) => c !== target && (c.state === 'working' || c.state === 'waiting'))
        ) {
          this.setState(main, 'available', 'subagent.idle', ts);
        }
        break;

      case 'compact':
      case 'task.created':
      case 'task.completed':
        if (e.kind === 'task.completed') level = 'success';
        if (e.kind === 'task.created' && e.detail) target.currentTask = e.detail;
        break;
    }

    // A subagent's permission prompt also put the main in "waiting" (Notification has no
    // agent_id). Once that subagent moves on (approved/denied), the main is working again.
    if (
      target !== main &&
      main.state === 'waiting' &&
      main.stateReason?.startsWith('notification.') === true &&
      this.waitingForChild.get(main.key) === target.key &&
      target.state !== 'waiting' &&
      ts >= main.stateSince
    ) {
      this.setState(main, 'working', 'subagent.activity', ts);
      this.waitingForChild.delete(main.key);
    }

    if (logIt) {
      const entry = this.makeActivity(target, e, level, params);
      this.pushActivity(target, entry);
    }

    for (const a of changed) this.emit({ type: 'agent.upsert', agent: this.clone(a) });
  }

  /**
   * Apply time-based transitions. Call periodically (e.g. every second).
   * Returns true if anything changed.
   */
  tick(now: number = this.now()): boolean {
    const o = this.options;
    let any = false;
    const toRemove: string[] = [];
    for (const a of this.agents.values()) {
      // Abandoned (no SessionEnd, e.g. terminal killed): remove instead of keeping
      // a ghost forever. Removing a main agent also removes its subagents.
      if (o.inactiveRemoveMs > 0 && now - a.lastEventAt >= o.inactiveRemoveMs) {
        toRemove.push(a.key);
        continue;
      }
      const age = now - a.stateSince;
      let changed = false;
      if (a.state === 'done') {
        if (a.kind === 'main' && age >= o.doneToAvailableMs) {
          this.setState(a, 'available', 'idle', now);
          changed = true;
        } else if (a.kind === 'subagent' && age >= o.subagentDoneLingerMs) {
          this.setState(a, 'disconnected', 'subagent.left', now);
          changed = true;
        }
      } else if (a.state === 'working' && now - a.lastEventAt >= o.staleWorkingMs) {
        this.setState(a, 'unknown', 'inactivity', now);
        changed = true;
      } else if (a.state === 'disconnected') {
        const limit = a.kind === 'subagent' ? o.subagentRemoveMs : o.sessionRemoveMs;
        if (age >= limit) toRemove.push(a.key);
      }
      if (a.toolErrorUntil !== undefined && now >= a.toolErrorUntil) {
        a.toolErrorUntil = undefined;
        changed = true;
      }
      if (changed) {
        any = true;
        this.emit({ type: 'agent.upsert', agent: this.clone(a) });
      }
    }
    for (const key of toRemove) {
      this.removeAgent(key);
      any = true;
    }
    if (this.assignFreeDesks()) any = true;
    return any;
  }

  /* ------------------------------------------------------------------------ */

  private emit(change: EngineChange): void {
    for (const l of this.listeners) {
      try {
        l(change);
      } catch {
        // A broken listener must never break the engine.
      }
    }
  }

  private clone(a: AgentSnapshot): AgentSnapshot {
    return { ...a, recent: [...a.recent], lastError: a.lastError ? { ...a.lastError } : undefined };
  }

  private removeAgent(key: string): void {
    const a = this.agents.get(key);
    if (!a) return;
    this.agents.delete(key);
    this.pendingSubagents.delete(key);
    this.subagentMeta.delete(key);
    this.waitingForChild.delete(key);
    this.emit({ type: 'agent.remove', key });
    if (a.kind === 'main') {
      for (const child of [...this.agents.values()]) {
        if (child.parentKey === key) {
          this.agents.delete(child.key);
          this.subagentMeta.delete(child.key);
          this.emit({ type: 'agent.remove', key: child.key });
        }
      }
    }
  }

  /**
   * Agents created while every desk was taken wait in the lounge (deskIndex -1).
   * Give them a desk as soon as one frees up: main agents first, then oldest first.
   */
  private assignFreeDesks(): boolean {
    const waiting = [...this.agents.values()]
      .filter((a) => a.deskIndex < 0 && a.state !== 'disconnected')
      .sort((a, b) => (a.kind === b.kind ? a.createdAt - b.createdAt : a.kind === 'main' ? -1 : 1));
    let any = false;
    for (const a of waiting) {
      const desk = this.pickDesk();
      if (desk < 0) break;
      a.deskIndex = desk;
      any = true;
      this.emit({ type: 'agent.upsert', agent: this.clone(a) });
    }
    return any;
  }

  private childrenOf(main: AgentSnapshot): AgentSnapshot[] {
    return [...this.agents.values()].filter((a) => a.parentKey === main.key);
  }

  /** The Agent/Task call ended: its subagent (if any) started already or never will. */
  private markPendingEnded(mainKey: string, toolUseId: string | undefined, ts: number): void {
    if (!toolUseId) return;
    const entry = this.pendingSubagents.get(mainKey)?.find((p) => p.toolUseId === toolUseId);
    if (entry && entry.endedAt === undefined) entry.endedAt = ts;
  }

  /**
   * A subagent of `main` created just before this Agent/Task tool.start (hooks processed
   * out of order) that no launch call has claimed yet, with a compatible type.
   */
  private findEarlySubagent(main: AgentSnapshot, e: NormalizedEvent): AgentSnapshot | undefined {
    const wanted = e.subagentType ?? DEFAULT_SUBAGENT_TYPE;
    let best: AgentSnapshot | undefined;
    for (const child of this.childrenOf(main)) {
      const meta = this.subagentMeta.get(child.key);
      if (!meta || meta.claimed || child.currentTask !== undefined) continue;
      if (Math.abs(e.ts - child.createdAt) > LATE_LAUNCH_ATTACH_MS) continue;
      if (meta.agentType !== undefined && meta.agentType !== wanted) continue;
      if (!best || child.createdAt < best.createdAt) best = child;
    }
    return best;
  }

  private dropPendingSubagent(mainKey: string, toolUseId: string | undefined): void {
    if (!toolUseId) return;
    const queue = this.pendingSubagents.get(mainKey);
    if (!queue) return;
    const idx = queue.findIndex((p) => p.toolUseId === toolUseId);
    if (idx >= 0) queue.splice(idx, 1);
  }

  private setState(a: AgentSnapshot, state: AgentState, reason: string, ts: number): void {
    if (a.state === state && a.stateReason === reason) return;
    if (a.state !== state) a.stateSince = ts;
    a.state = state;
    a.stateReason = reason;
  }

  private ensureMain(e: NormalizedEvent): AgentSnapshot {
    const key = mainKeyOf(e);
    let a = this.agents.get(key);
    if (a) {
      if (e.agentName && !e.agentId) a.name = e.agentName;
      if (e.agentRole && !e.agentId) a.role = e.agentRole;
      return a;
    }
    const projectName = e.projectName ?? basename(e.projectPath);
    a = {
      key,
      provider: e.provider,
      kind: 'main',
      sessionId: e.sessionId,
      shortId: `${shortProvider(e.provider)}-${e.sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`,
      name: (!e.agentId && e.agentName) || this.pickName(key),
      role: (!e.agentId && e.agentRole) || defaultRole(e.provider),
      color: this.pickColor(key),
      deskIndex: this.pickDesk(),
      state: 'unknown',
      stateSince: 0,
      stateReason: 'created',
      projectName,
      projectPath: e.projectPath,
      model: e.model,
      createdAt: e.ts,
      lastEventAt: e.ts,
      toolCount: 0,
      errorCount: 0,
      recent: [],
      simulated: Boolean(e.simulated),
    };
    this.agents.set(key, a);
    return a;
  }

  private ensureSubagent(e: NormalizedEvent, main: AgentSnapshot): AgentSnapshot {
    const key = `${main.key}:${e.agentId}`;
    let a = this.agents.get(key);
    if (a) {
      if (e.agentType && !a.role) a.role = e.agentType;
      return a;
    }
    // Match the subagent with the pending Agent tool call that launched it:
    // first by requested type (an Agent call without subagent_type runs
    // "general-purpose"), otherwise FIFO. Launches whose Agent call ended a while ago
    // were orphaned (their subagent was matched early or never started): drop them.
    const queue = (this.pendingSubagents.get(main.key) ?? []).filter(
      (p) => p.endedAt === undefined || e.ts - p.endedAt <= PENDING_ENDED_GRACE_MS,
    );
    this.pendingSubagents.set(main.key, queue);
    let idx = e.agentType ? queue.findIndex((p) => (p.subagentType ?? DEFAULT_SUBAGENT_TYPE) === e.agentType) : -1;
    if (idx < 0 && queue.length > 0) idx = 0;
    const pending = idx >= 0 ? queue.splice(idx, 1)[0] : undefined;
    this.subagentMeta.set(key, { claimed: pending !== undefined, launchToolUseId: pending?.toolUseId, agentType: e.agentType });

    a = {
      key,
      provider: e.provider,
      kind: 'subagent',
      sessionId: e.sessionId,
      agentId: e.agentId,
      parentKey: main.key,
      shortId: `sa-${(e.agentId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`,
      name: e.agentName || this.pickName(key),
      role: e.agentRole || e.agentType || pending?.subagentType || 'subagent',
      color: this.pickColor(key),
      deskIndex: this.pickDesk(),
      state: 'unknown',
      stateSince: 0,
      stateReason: 'created',
      currentTask: pending?.detail,
      projectName: main.projectName,
      projectPath: main.projectPath,
      createdAt: e.ts,
      lastEventAt: e.ts,
      toolCount: 0,
      errorCount: 0,
      recent: [],
      simulated: Boolean(e.simulated),
    };
    this.agents.set(key, a);
    return a;
  }

  private pickDesk(): number {
    const used = new Set([...this.agents.values()].map((a) => a.deskIndex));
    for (let i = 0; i < this.options.deskCount; i++) if (!used.has(i)) return i;
    return -1;
  }

  private pickName(key: string): string {
    const used = new Set([...this.agents.values()].map((a) => a.name));
    const start = hashString(key) % FRIENDLY_NAMES.length;
    for (let i = 0; i < FRIENDLY_NAMES.length; i++) {
      const n = FRIENDLY_NAMES[(start + i) % FRIENDLY_NAMES.length];
      if (!used.has(n)) return n;
    }
    return `${FRIENDLY_NAMES[start]} ${(hashString(key) % 90) + 10}`;
  }

  private pickColor(key: string): string {
    const used = new Set([...this.agents.values()].map((a) => a.color));
    const start = hashString(key + '#c') % AGENT_COLORS.length;
    for (let i = 0; i < AGENT_COLORS.length; i++) {
      const c = AGENT_COLORS[(start + i) % AGENT_COLORS.length];
      if (!used.has(c)) return c;
    }
    return AGENT_COLORS[start];
  }

  private makeActivity(
    a: AgentSnapshot,
    e: NormalizedEvent,
    level: ActivityLevel,
    params: Record<string, string | number>,
  ): ActivityEntry {
    this.seq += 1;
    return {
      id: `${e.ts.toString(36)}-${this.seq.toString(36)}`,
      ts: e.ts,
      agentKey: a.key,
      agentName: a.name,
      sessionId: a.sessionId,
      projectName: a.projectName,
      kind: e.kind,
      level,
      messageKey: `activity.${e.kind}`,
      params: Object.keys(params).length ? params : undefined,
      simulated: e.simulated || undefined,
    };
  }

  private pushActivity(a: AgentSnapshot, entry: ActivityEntry): void {
    this.activity.unshift(entry);
    if (this.activity.length > this.options.maxActivity) this.activity.length = this.options.maxActivity;
    a.recent.unshift(entry);
    if (a.recent.length > this.options.maxRecentPerAgent) a.recent.length = this.options.maxRecentPerAgent;
    this.emit({ type: 'activity', entry });
  }
}

function mainKeyOf(e: NormalizedEvent): string {
  return `${e.provider}:${e.sessionId}`;
}

function shortProvider(p: string): string {
  switch (p) {
    case 'claude-code':
      return 'cc';
    case 'openbot':
      return 'ob';
    case 'demo':
      return 'demo';
    default:
      return p.slice(0, 4);
  }
}

function defaultRole(p: string): string {
  switch (p) {
    case 'claude-code':
      return 'Claude Code';
    case 'openbot':
      return 'OpenBot';
    case 'demo':
      return 'Demo agent';
    default:
      return p;
  }
}
