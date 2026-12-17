/**
 * AGY Persistent mode (`/persistent`): a protocol-level equivalent of Codex
 * Persistent mode for DSH.
 *
 * Persistent mode is NOT long-term memory, a scheduler, or a reasoning-effort
 * switch. It keeps the model working on the user's task in the same turn:
 * it can wait in-turn with `persistent_sleep`, record its next step with
 * `persistent_checkpoint`, and explicitly close the run with
 * `persistent_finish`. Mode state is stored per root session under
 * `<dshHome>/agy-native/persistent` (or `options.stateDir`).
 *
 * Sleep timers only exist in this process. While the turn is alive the host
 * auto-continues a running task when the model stops (an `agent/turn-stopping`
 * hook steers a notice back in), so the model does not need to sleep just to
 * stay alive. State is restored after a restart, but a run never auto-resumes
 * across a process exit: the model must be steered again by the user.
 *
 * @module dsh-agy-native/persistent
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dshHomeOf, isRootAgent, rootIdOf, safeGet, steerAgent } from './host.js';

const VERSION = 1;
const RUN_BUDGET_MS = 24 * 60 * 60 * 1000;
const MAX_SLEEP_SECONDS = 43200;
const MAX_CHECKPOINTS = 20;
/** Hard ceiling on host-driven turn continuations per run (paired with the 24h budget). */
const MAX_AUTO_CONTINUES = 120;
/** Consecutive continuations without a new checkpoint before auto-continue gives up. */
const MAX_STALLED_CONTINUES = 3;
/** Upper bound on the steer text of one automatic continuation. */
const MAX_CONTINUE_TEXT = 1200;
const MAX_NEXT_STEP = 1000;
const MAX_NOTE = 2000;
const MAX_SUMMARY = 4000;
const MAX_TASK = 200;
const MAX_REASON = 1000;
const STATUSES = new Set(['idle', 'running', 'completed', 'budget-exhausted']);
const STOP_REASONS = new Set(['', 'completed', 'budget', 'stalled', 'user', 'disposed']);

const USAGE = [
  'Usage: /persistent <task> | /persistent on [<task>] | /persistent status | /persistent off | /persistent renew',
  '  <task> starts a new 24h run and submits the task to the model.',
  '  on      enables the mode without starting a run unless a task is given.',
].join('\n');

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function nowIso() {
  return new Date().toISOString();
}

function textOf(value, max) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, max);
}

/** Parse a non-negative integer field; anything else falls back. */
function intOf(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Parse an ISO timestamp; returns null when missing or malformed. */
function isoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function emptyState(rootId) {
  return {
    version: VERSION,
    rootId: String(rootId),
    enabled: false,
    status: 'idle',
    runId: '',
    taskSummary: '',
    startedAt: '',
    deadlineAt: '',
    completedAt: '',
    note: '',
    checkpoints: [],
    finalSummary: '',
    autoContinues: 0,
    stalled: 0,
    stopReason: '',
    continueCheckpoints: 0,
    continueMark: '',
    updatedAt: '',
    lastError: '',
  };
}

function cloneFields(s) {
  return {
    enabled: s.enabled,
    status: s.status,
    runId: s.runId,
    taskSummary: s.taskSummary,
    startedAt: s.startedAt,
    deadlineAt: s.deadlineAt,
    completedAt: s.completedAt,
    note: s.note,
    checkpoints: s.checkpoints.map((c) => ({ ...c })),
    finalSummary: s.finalSummary,
    autoContinues: s.autoContinues,
    stalled: s.stalled,
    stopReason: s.stopReason,
    continueCheckpoints: s.continueCheckpoints,
    continueMark: s.continueMark,
    lastError: s.lastError,
  };
}

function restoreFields(s, prev) {
  s.enabled = prev.enabled;
  s.status = prev.status;
  s.runId = prev.runId;
  s.taskSummary = prev.taskSummary;
  s.startedAt = prev.startedAt;
  s.deadlineAt = prev.deadlineAt;
  s.completedAt = prev.completedAt;
  s.note = prev.note;
  s.checkpoints = prev.checkpoints.map((c) => ({ ...c }));
  s.finalSummary = prev.finalSummary;
  s.autoContinues = prev.autoContinues;
  s.stalled = prev.stalled;
  s.stopReason = prev.stopReason;
  s.continueCheckpoints = prev.continueCheckpoints;
  s.continueMark = prev.continueMark;
  s.lastError = prev.lastError;
}

/**
 * Parse and sanitize a persisted record. Never throws.
 * @returns {{state: object, error: string|null}}
 */
function hydrate(rootId, raw) {
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch (error) {
    return { state: emptyState(rootId), error: `state file is not valid JSON: ${errorText(error)}` };
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return { state: emptyState(rootId), error: 'state file is not a JSON object' };
  }
  if (saved.version !== VERSION) {
    return { state: emptyState(rootId), error: `unsupported version ${JSON.stringify(saved.version)}` };
  }
  if (saved.rootId !== rootId) {
    return { state: emptyState(rootId), error: 'rootId mismatch' };
  }

  const s = emptyState(rootId);
  s.enabled = saved.enabled === true;
  s.status = STATUSES.has(saved.status) ? saved.status : 'idle';
  if (!s.enabled) s.status = 'idle';
  s.runId = textOf(saved.runId, 200);
  s.taskSummary = textOf(saved.taskSummary, MAX_TASK);
  s.startedAt = typeof saved.startedAt === 'string' ? saved.startedAt : '';
  s.deadlineAt = typeof saved.deadlineAt === 'string' ? saved.deadlineAt : '';
  s.completedAt = typeof saved.completedAt === 'string' ? saved.completedAt : '';
  s.note = textOf(saved.note, MAX_NOTE);

  if (Array.isArray(saved.checkpoints)) {
    for (const entry of saved.checkpoints) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const nextStep = textOf(entry.next_step, MAX_NEXT_STEP);
      if (!nextStep) continue;
      const out = { at: typeof entry.at === 'string' ? entry.at : '', next_step: nextStep };
      if (typeof entry.note === 'string' && entry.note) out.note = textOf(entry.note, MAX_NOTE);
      s.checkpoints.push(out);
    }
    if (s.checkpoints.length > MAX_CHECKPOINTS) s.checkpoints = s.checkpoints.slice(-MAX_CHECKPOINTS);
  }

  s.finalSummary = textOf(saved.finalSummary, MAX_SUMMARY);
  // Fields added after the first release: missing values default sanely so an
  // older record still hydrates (VERSION stays 1).
  s.autoContinues = intOf(saved.autoContinues, 0);
  s.stalled = intOf(saved.stalled, 0);
  s.stopReason = STOP_REASONS.has(saved.stopReason) ? saved.stopReason : '';
  s.continueCheckpoints = intOf(saved.continueCheckpoints, 0);
  s.continueMark = typeof saved.continueMark === 'string' ? saved.continueMark : '';
  s.updatedAt = typeof saved.updatedAt === 'string' ? saved.updatedAt : '';
  s.lastError = typeof saved.lastError === 'string' ? saved.lastError : '';
  return { state: s, error: null };
}

/** Copy the persisted fields of `source` onto the live state object. */
function adopt(target, source) {
  target.version = VERSION;
  target.rootId = source.rootId;
  target.enabled = source.enabled;
  target.status = source.status;
  target.runId = source.runId;
  target.taskSummary = source.taskSummary;
  target.startedAt = source.startedAt;
  target.deadlineAt = source.deadlineAt;
  target.completedAt = source.completedAt;
  target.note = source.note;
  target.checkpoints = source.checkpoints.map((c) => ({ ...c }));
  target.finalSummary = source.finalSummary;
  target.autoContinues = source.autoContinues;
  target.stalled = source.stalled;
  target.stopReason = source.stopReason;
  target.continueCheckpoints = source.continueCheckpoints;
  target.continueMark = source.continueMark;
  target.updatedAt = source.updatedAt;
  target.lastError = source.lastError;
  target.loaded = true;
}

function remainingBudgetText(s) {
  const deadline = isoMs(s.deadlineAt);
  if (deadline === null) return 'unknown (no deadline recorded)';
  const remaining = deadline - Date.now();
  if (remaining <= 0) return '0.0 minutes (budget exhausted)';
  return `${(remaining / 60000).toFixed(1)} minutes`;
}

function statusText(s) {
  const lines = [
    `AGY Persistent: ${s.enabled ? 'ON' : 'OFF'} · status=${s.status}`,
    `Task: ${s.taskSummary || '(none)'}`,
  ];
  if (s.runId) lines.push(`Run: ${s.runId} · started=${s.startedAt || '?'} · deadline=${s.deadlineAt || '?'}`);
  if (s.enabled) lines.push(`Remaining budget: ${remainingBudgetText(s)}`);
  lines.push(`Note: ${s.note || '(none)'}`);
  const last = s.checkpoints[s.checkpoints.length - 1];
  lines.push(
    `Checkpoints: ${s.checkpoints.length}/${MAX_CHECKPOINTS}`
    + (last ? ` · last next_step: ${last.next_step}` : ''),
  );
  lines.push(`Auto-continue: ${s.autoContinues} (stopReason=${s.stopReason || 'none'})`);
  if (s.status === 'completed' && s.finalSummary) lines.push(`Final summary: ${s.finalSummary}`);
  lines.push(`Last error: ${s.lastError || '(none)'}`);
  lines.push('Commands: /persistent <task> | /persistent on [<task>] | /persistent status | /persistent off | /persistent renew');
  return lines.join('\n');
}

function persistentPromptText(s) {
  const status = s.status;
  const budget = status === 'running' ? remainingBudgetText(s) : 'none (no running task)';
  const budgetValue = status === 'running' ? budget.replace(/ minutes.*$/u, '') : 'none';
  return [
    `<agy_persistent_mode status="${status}" remaining_minutes="${budgetValue}">`,
    `Status: ${status}. Remaining budget: ${budget}.`,
    'You are in AGY Persistent mode: a protocol-level equivalent (keep working in the same turn), not a host reasoning-effort level and not a background service.',
    '',
    'Keep pushing the user\'s task forward. A plan, status update, or intermediate result is not the finish line. Conclude only when done, genuinely blocked, or out of budget.',
    '',
    'To wait for time or an external change, call persistent_sleep(seconds, reason). After it returns, verify the real state first, then decide the next step. Do not spin or busy-poll.',
    '',
    'Before a long wait or phase end, call persistent_checkpoint with next_step (and optional note). When done, call persistent_finish(summary) before your final answer. If persistent_sleep reports "budget exhausted", stop sleeping and give your best final result.',
    '',
    'Auto-continue: while running within budget, the host steers "[agy persistent] continue" when your turn ends — do NOT call persistent_sleep just to stay alive; sleep only for a real wait. Rounds without a new checkpoint stop it.',
    '',
    'Limits: sleep timers and auto-continue are in-process only. If the process exits or restarts, pending sleeps vanish; saved state is restored, but the task does NOT auto-resume — wait for the user. Stop with /persistent off.',
    '</agy_persistent_mode>',
  ].join('\n');
}

export function createPersistentManager(ctx, options = {}) {
  const { stateDir, defineTool, createUserMessage, mount } = options ?? {};
  const tools = safeGet(ctx, 'tools');
  const baseDir = stateDir ?? join(dshHomeOf(ctx), 'agy-native', 'persistent');

  /** @type {Map<string, object>} */
  const STATES = new Map();
  /** @type {Map<string, Promise<object>>} */
  const LOADING = new Map();
  /** Latest queued persistence job per root id. */
  const SAVES = new Map();
  /** Per-root serialization for read-modify-write state transitions. */
  const LOCKS = new Map();
  /** rootId -> Set<{done, cancel(message)}> of active in-turn waits. */
  const SLEEPERS = new Map();
  /** Host listener unsubscribe functions (agent/turn-stopping). */
  const listenerDisposers = [];

  let mountedOnce = false;
  let disposed = false;
  let disposePromise = null;
  let tmpSeq = 0;

  function warn(...args) {
    try {
      const logger = safeGet(ctx, 'logger');
      logger?.warn?.(...args);
    } catch {
      // Logging must never take the manager down.
    }
  }

  function fileOf(rootId) {
    const hash = createHash('sha256').update(String(rootId)).digest('hex').slice(0, 32);
    return join(baseDir, `persistent-${hash}.json`);
  }

  function liveState(rootId) {
    let s = STATES.get(rootId);
    if (!s) {
      s = { ...emptyState(rootId), loaded: false };
      STATES.set(rootId, s);
    }
    return s;
  }

  function adoptLoaded(rootId, raw) {
    const { state, error } = hydrate(rootId, raw);
    const s = liveState(rootId);
    adopt(s, state);
    if (error) s.lastError = `state file ignored: ${error}`;
    return { state: s, error };
  }

  function warnLoadError(rootId, error) {
    warn(`[agy-native/persistent] ignoring saved state for root ${rootId}: ${error}; Persistent stays OFF until enabled again.`);
  }

  /**
   * Ensure the root's state is loaded from disk. Never rejects; missing,
   * unreadable, corrupted or mismatched records resolve to a disabled state.
   */
  async function stateForRoot(rootId) {
    const id = String(rootId);
    const existing = STATES.get(id);
    if (existing?.loaded) return existing;
    const inflight = LOADING.get(id);
    if (inflight) return inflight;

    const loading = (async () => {
      const s = liveState(id);
      let raw = null;
      let readError = null;
      try {
        raw = await readFile(fileOf(id), 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') readError = error;
      }
      // promptTextFor() may have hydrated this root synchronously while the
      // async read was in flight; never replace newer live state with a stale copy.
      if (s.loaded) return s;
      if (raw !== null) {
        const { error } = adoptLoaded(id, raw);
        if (error) warnLoadError(id, error);
      } else if (readError) {
        const message = `cannot read state file: ${errorText(readError)}`;
        warn(`[agy-native/persistent] ${message} (root ${id}); Persistent stays OFF.`);
        adopt(s, emptyState(id));
        s.lastError = message;
      } else {
        adopt(s, emptyState(id));
      }
      s.loaded = true;
      return s;
    })();

    LOADING.set(id, loading);
    try {
      return await loading;
    } finally {
      if (LOADING.get(id) === loading) LOADING.delete(id);
    }
  }

  /** Synchronous load used by promptTextFor before ready()/tools have loaded. */
  function peekStateSync(rootId) {
    const id = String(rootId);
    const existing = STATES.get(id);
    if (existing?.loaded) return existing;
    const s = liveState(id);
    let raw = null;
    let readError = null;
    try {
      raw = readFileSync(fileOf(id), 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') readError = error;
    }
    if (s.loaded) return s;
    if (raw !== null) {
      const { error } = adoptLoaded(id, raw);
      if (error) warnLoadError(id, error);
    } else if (readError) {
      const message = `cannot read state file: ${errorText(readError)}`;
      warn(`[agy-native/persistent] ${message} (root ${id}); Persistent stays OFF.`);
      adopt(s, emptyState(id));
      s.lastError = message;
    } else {
      adopt(s, emptyState(id));
    }
    s.loaded = true;
    return s;
  }

  function snapshotOf(s) {
    const updatedAt = nowIso();
    s.updatedAt = updatedAt;
    return {
      version: VERSION,
      rootId: s.rootId,
      enabled: Boolean(s.enabled),
      status: s.status,
      runId: s.runId || '',
      taskSummary: s.taskSummary || '',
      startedAt: s.startedAt || '',
      deadlineAt: s.deadlineAt || '',
      completedAt: s.completedAt || '',
      note: s.note || '',
      checkpoints: s.checkpoints.map((c) => ({ ...c })),
      finalSummary: s.finalSummary || '',
      autoContinues: s.autoContinues || 0,
      stalled: s.stalled || 0,
      stopReason: s.stopReason || '',
      continueCheckpoints: s.continueCheckpoints || 0,
      continueMark: s.continueMark || '',
      updatedAt,
      lastError: s.lastError || '',
    };
  }

  /**
   * Queue one atomic snapshot write for this root. Snapshots are serialized
   * synchronously, so later state changes always queue behind earlier ones.
   * Resolves to {ok, error?} and never rejects.
   */
  function persist(s) {
    if (!s?.rootId) return Promise.resolve({ ok: false, error: 'missing rootId' });
    let data;
    try {
      data = JSON.stringify(snapshotOf(s), null, 2);
    } catch (error) {
      const reason = errorText(error);
      s.lastError = `persist: ${reason}`;
      warn('[agy-native/persistent] failed to serialize state:', error);
      return Promise.resolve({ ok: false, error: reason });
    }
    const prevJob = SAVES.get(s.rootId) ?? Promise.resolve();
    const job = prevJob.catch(() => {}).then(async () => {
      await mkdir(baseDir, { recursive: true });
      const file = fileOf(s.rootId);
      const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${++tmpSeq}.tmp`;
      try {
        await writeFile(tmp, data, 'utf8');
        await rename(tmp, file);
      } catch {
        // Windows may transiently refuse rename over an existing file. The
        // per-root queue keeps writers ordered in this direct-write fallback.
        await unlink(tmp).catch(() => {});
        await writeFile(file, data, 'utf8');
      }
      return { ok: true };
    }).catch((error) => {
      const reason = errorText(error);
      s.lastError = `persist: ${reason}`;
      warn(`[agy-native/persistent] failed to save state for root ${s.rootId}:`, error);
      return { ok: false, error: reason };
    });
    SAVES.set(s.rootId, job);
    return job;
  }

  /** Run `fn` with exclusive access to one root's read-modify-write cycle. */
  function withRootLock(rootId, fn) {
    const key = String(rootId);
    const previous = LOCKS.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {});
    LOCKS.set(key, tail);
    tail.then(() => {
      if (LOCKS.get(key) === tail) LOCKS.delete(key);
    });
    return run;
  }

  /**
   * Re-read the persisted record (after any queued write has settled) so a
   * tool/command never acts on a stale cache when the file changed on disk.
   */
  async function refreshFromDisk(rootId) {
    const s = await stateForRoot(rootId);
    const pending = SAVES.get(rootId);
    if (pending) await pending.catch(() => {});
    let raw = null;
    let readError = null;
    try {
      raw = await readFile(fileOf(rootId), 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') readError = error;
    }
    if (raw !== null) {
      const { state, error } = hydrate(rootId, raw);
      adopt(s, state);
      if (error) {
        s.lastError = `state file ignored: ${error}`;
        warnLoadError(rootId, error);
      }
    } else {
      adopt(s, emptyState(rootId));
      if (readError) {
        const message = `cannot read state file: ${errorText(readError)}`;
        s.lastError = message;
        warn(`[agy-native/persistent] ${message} (root ${rootId}); Persistent stays OFF.`);
      }
    }
    return s;
  }

  // ------------------------------------------------------------------ mount

  function ensureMounted() {
    if (disposed || mountedOnce) return;
    if (typeof mount !== 'function') return;
    mountedOnce = true;
    try {
      mount('persistent', toolSpecs, promptTextFor);
    } catch (error) {
      mountedOnce = false;
      warn('[agy-native/persistent] mount failed:', error);
    }
  }

  function promptTextFor(context) {
    const agent = context?.agent;
    if (!agent || !isRootAgent(agent)) return '';
    const rootId = rootIdOf(ctx, agent);
    if (!rootId) return '';
    const s = peekStateSync(String(rootId));
    if (!s?.enabled) return '';
    return persistentPromptText(s);
  }

  // ------------------------------------------------------- auto-continue

  /** Short steer text for one automatic continuation (capped, notice-shaped). */
  function continueText(s, ordinal) {
    const deadlineMs = isoMs(s.deadlineAt);
    const remainingMin = deadlineMs === null
      ? 'unknown'
      : String(Math.max(0, Math.ceil((deadlineMs - Date.now()) / 60000)));
    const last = s.checkpoints[s.checkpoints.length - 1];
    const lines = [
      `[agy persistent] continue n=${ordinal}/${MAX_AUTO_CONTINUES} · remaining=${remainingMin} min`,
      `Do not stop here. Take the next concrete step toward the user's task. Call persistent_checkpoint(next_step, note) to record progress, persistent_sleep(seconds, reason) to wait, and only persistent_finish(summary) when the task is truly done or you are blocked.`,
    ];
    if (s.taskSummary) lines.push(`Task: ${s.taskSummary}`);
    if (last?.next_step) lines.push(`Next step: ${last.next_step}`);
    return lines.join('\n').slice(0, MAX_CONTINUE_TEXT);
  }

  /**
   * Host-side equivalent of a Stop hook: when the model is about to end its
   * turn and a Persistent run is still running, steer a notice back in so the
   * agent loop takes another step (`inbox.nextStep` is non-empty).
   *
   * Everything here is synchronous on purpose: this runs inside the serial
   * `agent/turn-stopping` dispatch, so the decision uses the in-memory state
   * (`peekStateSync`) and the save is queued without awaiting it.
   */
  function onTurnStopping(payload) {
    try {
      if (disposed) return;
      const agent = payload?.agent;
      if (!agent || !isRootAgent(agent)) return;
      const rootId = rootIdFor(agent);
      if (!rootId) return;
      if (payload?.signal?.aborted) return;

      let s;
      try {
        s = peekStateSync(rootId);
      } catch {
        // A state read failure counts as "do not continue".
        return;
      }
      if (!s?.enabled || s.status !== 'running') return;
      // A run that outlived its process is not auto-resumed after a restart.
      if (s.stopReason === 'disposed') return;

      const deadlineMs = isoMs(s.deadlineAt);
      if (deadlineMs !== null && deadlineMs <= Date.now()) {
        s.status = 'budget-exhausted';
        s.stopReason = 'budget';
        void persist(s);
        return;
      }

      const continues = intOf(s.autoContinues, 0);
      if (continues >= MAX_AUTO_CONTINUES) return;

      // No-progress protection: count continuations that did not add a new
      // checkpoint since the previous continuation. Once MAX_STALLED_CONTINUES
      // stalled continuations happened in a row, stop steering.
      const checkpointCount = s.checkpoints.length;
      const lastCheckpoint = checkpointCount > 0 ? s.checkpoints[checkpointCount - 1] : null;
      const mark = lastCheckpoint ? `${lastCheckpoint.at || ''}\u0000${lastCheckpoint.next_step || ''}` : '';
      // The first continuation of a run only establishes the baseline: there is
      // no previous continuation to be compared against, so it never counts as
      // a stalled round.
      const progressed = continues === 0
        || checkpointCount > intOf(s.continueCheckpoints, 0)
        || mark !== (s.continueMark || '');
      const stalledBefore = progressed ? 0 : intOf(s.stalled, 0);
      if (stalledBefore >= MAX_STALLED_CONTINUES) {
        s.stalled = stalledBefore;
        s.stopReason = 'stalled';
        s.note = `auto-continue stopped: no checkpoint progress for ${MAX_STALLED_CONTINUES} rounds`;
        void persist(s);
        return;
      }

      const delivered = steerAgent(createUserMessage, agent, continueText(s, continues + 1), '/persistent');
      if (!delivered) return;

      s.autoContinues = continues + 1;
      s.stalled = progressed ? 0 : stalledBefore + 1;
      s.continueCheckpoints = checkpointCount;
      s.continueMark = mark;
      void persist(s);
    } catch (error) {
      warn(`[agy-native/persistent] agent/turn-stopping hook failed: ${errorText(error)}`);
    }
  }

  function connectHostHook() {
    const on = safeGet(ctx, 'on');
    if (typeof on !== 'function') return;
    try {
      const dispose = on.call(ctx, 'agent/turn-stopping', onTurnStopping);
      if (typeof dispose === 'function') listenerDisposers.push(dispose);
    } catch (error) {
      warn(`[agy-native/persistent] could not subscribe to agent/turn-stopping: ${errorText(error)}`);
    }
    // When the host supports effect scopes, let them own the teardown too.
    const effect = safeGet(ctx, 'effect');
    if (typeof effect === 'function') {
      try {
        effect.call(ctx, () => () => {
          for (const dispose of listenerDisposers.splice(0)) {
            try {
              dispose();
            } catch {
              // A listener that is already gone is harmless.
            }
          }
        });
      } catch (error) {
        warn(`[agy-native/persistent] could not scope the turn-stopping hook: ${errorText(error)}`);
      }
    }
  }

  connectHostHook();

  // ------------------------------------------------------------------ waits

  function cancelSleepers(rootId, message) {
    const set = SLEEPERS.get(String(rootId));
    if (!set) return;
    for (const entry of [...set]) {
      try {
        entry.cancel(message);
      } catch {
        // A waiter that already settled is harmless.
      }
    }
  }

  /**
   * In-turn wait that settles on timeout, exec.signal abort, /persistent off,
   * or dispose. The timer and listeners are always cleaned up.
   */
  function sleepFor(rootId, ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('persistent_sleep was aborted by the host before waiting (turn cancelled).'));
        return;
      }
      let set = SLEEPERS.get(rootId);
      if (!set) {
        set = new Set();
        SLEEPERS.set(rootId, set);
      }
      let timer = null;
      let entry = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          signal?.removeEventListener?.('abort', onAbort);
        } catch {
          // ignore odd signal shapes
        }
        set.delete(entry);
        if (set.size === 0 && SLEEPERS.get(rootId) === set) SLEEPERS.delete(rootId);
      };

      const finish = () => {
        if (entry.done) return;
        entry.done = true;
        cleanup();
        resolve();
      };

      const onAbort = () => {
        entry.cancel('persistent_sleep was aborted by the host (turn cancelled).');
      };

      entry = {
        done: false,
        cancel(message) {
          if (entry.done) return;
          entry.done = true;
          cleanup();
          reject(new Error(message || 'persistent_sleep was cancelled.'));
        },
      };

      set.add(entry);
      try {
        signal?.addEventListener?.('abort', onAbort, { once: true });
      } catch {
        // ignore odd signal shapes
      }
      if (signal?.aborted) {
        onAbort();
        return;
      }
      timer = setTimeout(finish, Math.max(0, Math.floor(ms)));
    });
  }

  // ------------------------------------------------------------------ tools

  function rootIdFor(agent) {
    try {
      return String(rootIdOf(ctx, agent) || '');
    } catch {
      return '';
    }
  }

  function requireRootAgent(agent, toolName) {
    if (!agent || !isRootAgent(agent)) {
      throw new Error(`${toolName} is only available to the root agent (not to subagents).`);
    }
    const rootId = rootIdFor(agent);
    if (!rootId) throw new Error(`${toolName}: cannot determine the root session id.`);
    return rootId;
  }

  function requireRunning(s, toolName) {
    if (!s.enabled) {
      throw new Error(
        `${toolName} is unavailable: AGY Persistent mode is OFF for this session. Ask the user to run /persistent <task> or /persistent on.`,
      );
    }
    if (s.status !== 'running') {
      throw new Error(
        `${toolName} is unavailable: no Persistent task is running (status=${s.status}). Use /persistent <task> to start a new run.`,
      );
    }
  }

  function buildTools() {
    if (!tools || typeof tools.register !== 'function' || typeof defineTool !== 'function') return [];
    const output = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] };
    const specs = [];

    specs.push(defineTool({
      name: 'persistent_sleep',
      description:
        'Wait in this same turn for time or an external state to change. Use only in AGY Persistent mode while a task is running; after waking, verify the real state before continuing.',
      parameters: {
        seconds: {
          type: 'number',
          required: true,
          description: 'Seconds to wait, 1..43200 (at most 12 hours). Clamped and capped by the run deadline.',
        },
        reason: {
          type: 'string',
          description: 'Why you must wait now and what you will verify after waking.',
        },
      },
      output,
      async execute(args, exec) {
        const agent = exec?.agent;
        const rootId = requireRootAgent(agent, 'persistent_sleep');
        const rawSeconds = args?.seconds;
        const numeric = typeof rawSeconds === 'number'
          ? rawSeconds
          : (typeof rawSeconds === 'string' && rawSeconds.trim() ? Number(rawSeconds) : NaN);
        if (!Number.isFinite(numeric)) {
          throw new Error('persistent_sleep: seconds must be a finite number in 1..43200.');
        }
        const requestedSeconds = Math.max(1, Math.min(MAX_SLEEP_SECONDS, Math.round(numeric)));
        const reason = textOf(args?.reason, MAX_REASON).trim();

        const prepared = await withRootLock(rootId, async () => {
          const s = await refreshFromDisk(rootId);
          requireRunning(s, 'persistent_sleep');
          const deadlineMs = isoMs(s.deadlineAt);
          const remainingBefore = deadlineMs === null ? Infinity : deadlineMs - Date.now();
          return { s, deadlineMs, remainingBefore };
        });

        const { deadlineMs, remainingBefore } = prepared;
        if (remainingBefore <= 0) {
          return `Persistent budget exhausted: 0.0 minutes remaining before the wait started. Do not call persistent_sleep again. Wrap up now and give the user your final result — what is done, what remains, and any blocker.`;
        }

        let waitMs = requestedSeconds * 1000;
        let clamped = false;
        if (Number.isFinite(remainingBefore) && waitMs >= remainingBefore) {
          waitMs = Math.max(1, Math.floor(remainingBefore));
          clamped = true;
        }

        const startedAt = Date.now();
        await sleepFor(rootId, waitMs, exec?.signal);
        const elapsedMs = Date.now() - startedAt;
        const remainingAfter = deadlineMs === null ? Infinity : deadlineMs - Date.now();

        if (clamped || remainingAfter <= 0) {
          return `Slept ${(elapsedMs / 1000).toFixed(1)}s (requested ${requestedSeconds}s${clamped ? ', truncated at deadlineAt' : ''}). Reason: ${reason || '(not provided)'}. Persistent budget exhausted: 0.0 minutes remaining. Stop calling persistent_sleep now and wrap up immediately: give the user your final result — what is done, what remains, and any blocker.`;
        }

        const budget = Number.isFinite(remainingAfter)
          ? `${(remainingAfter / 60000).toFixed(1)} minutes`
          : 'unknown (no deadline recorded)';
        return `Slept ${(elapsedMs / 1000).toFixed(1)}s (requested ${requestedSeconds}s). Reason: ${reason || '(not provided)'}. Budget remaining: ${budget}. Wake-up check: verify the actual state (files, processes, build output, external systems) first, then decide the next step.`;
      },
    }));

    specs.push(defineTool({
      name: 'persistent_checkpoint',
      description:
        'Save the next step (and optional note) of the current AGY Persistent run so progress and the planned next action are on disk. Use before a long wait or at the end of a phase.',
      parameters: {
        next_step: {
          type: 'string',
          required: true,
          description: 'The concrete next action to take when work resumes (stored up to 1000 characters).',
        },
        note: {
          type: 'string',
          description: 'Optional note about progress, findings, or blockers (stored up to 2000 characters).',
        },
      },
      output,
      async execute(args, exec) {
        const agent = exec?.agent;
        const rootId = requireRootAgent(agent, 'persistent_checkpoint');
        const nextStep = textOf(args?.next_step, MAX_NEXT_STEP).trim();
        if (!nextStep) throw new Error('persistent_checkpoint: next_step must be non-empty.');
        const note = textOf(args?.note, MAX_NOTE).trim();

        return await withRootLock(rootId, async () => {
          const s = await refreshFromDisk(rootId);
          requireRunning(s, 'persistent_checkpoint');
          s.note = note;
          const entry = { at: nowIso(), next_step: nextStep };
          if (note) entry.note = note;
          s.checkpoints.push(entry);
          if (s.checkpoints.length > MAX_CHECKPOINTS) s.checkpoints = s.checkpoints.slice(-MAX_CHECKPOINTS);
          // A new checkpoint is real progress: reset the no-progress counter so
          // the host keeps auto-continuing this run.
          s.stalled = 0;
          const saved = await persist(s);
          if (!saved.ok) throw new Error(`persistent_checkpoint: failed to save state: ${saved.error}`);
          return `Checkpoint saved (kept ${s.checkpoints.length}/${MAX_CHECKPOINTS}). Next step: ${nextStep}${note ? ` | Note: ${note}` : ''} | Budget remaining: ${remainingBudgetText(s)}.`;
        });
      },
    }));

    specs.push(defineTool({
      name: 'persistent_finish',
      description:
        'Mark the current AGY Persistent run as completed with a final summary. Call this when the task is fully done, before giving the user the final answer. Persistent mode stays enabled for a later run.',
      parameters: {
        summary: {
          type: 'string',
          required: true,
          description: 'Final summary of what was accomplished (stored up to 4000 characters).',
        },
      },
      output,
      async execute(args, exec) {
        const agent = exec?.agent;
        const rootId = requireRootAgent(agent, 'persistent_finish');
        return await withRootLock(rootId, async () => {
          const s = await refreshFromDisk(rootId);
          if (!s.enabled) {
            throw new Error(
              'persistent_finish is unavailable: AGY Persistent mode is OFF for this session. Ask the user to run /persistent <task> or /persistent on.',
            );
          }
          if (s.status === 'completed') {
            return 'Persistent task is already marked completed; the recorded final summary is unchanged. 已记录完成，现在给用户最终答复。';
          }
          if (s.status !== 'running') {
            throw new Error(
              `persistent_finish: no Persistent task is running (status=${s.status}). Use /persistent <task> to start one.`,
            );
          }
          const summary = textOf(args?.summary, MAX_SUMMARY).trim();
          if (!summary) throw new Error('persistent_finish: summary must be non-empty.');
          const prev = {
            status: s.status,
            completedAt: s.completedAt,
            finalSummary: s.finalSummary,
            note: s.note,
            stopReason: s.stopReason,
          };
          s.status = 'completed';
          s.completedAt = nowIso();
          s.finalSummary = summary;
          s.note = '';
          s.stopReason = 'completed';
          const saved = await persist(s);
          if (!saved.ok) {
            s.status = prev.status;
            s.completedAt = prev.completedAt;
            s.finalSummary = prev.finalSummary;
            s.note = prev.note;
            s.stopReason = prev.stopReason;
            throw new Error(`persistent_finish: failed to save completion: ${saved.error}`);
          }
          return '已记录完成，现在给用户最终答复。 Persistent status=completed; final summary recorded. Do not continue work for this run.';
        });
      },
    }));

    return specs;
  }

  let toolSpecs = buildTools();

  // --------------------------------------------------------------- commands

  function usageError() {
    return { kind: 'error', text: USAGE };
  }

  async function startRunLocked(s, agent, task) {
    const prev = cloneFields(s);
    const now = new Date();
    s.enabled = true;
    s.status = 'running';
    s.runId = randomUUID();
    s.taskSummary = textOf(task, MAX_TASK);
    s.startedAt = now.toISOString();
    s.deadlineAt = new Date(now.getTime() + RUN_BUDGET_MS).toISOString();
    s.completedAt = '';
    s.note = '';
    s.checkpoints = [];
    s.finalSummary = '';
        s.autoContinues = 0;
        s.stalled = 0;
        s.stopReason = '';
        s.continueCheckpoints = 0;
        s.continueMark = '';
    s.lastError = '';

    const saved = await persist(s);
    if (!saved.ok) {
      restoreFields(s, prev);
      return { kind: 'error', text: `AGY Persistent ON failed: could not save state: ${saved.error}` };
    }

    let delivered = false;
    try {
      delivered = Boolean(steerAgent(createUserMessage, agent, task, '/persistent', { asUser: true }));
    } catch {
      delivered = false;
    }
    if (!delivered) {
      restoreFields(s, prev);
      const rolled = await persist(s);
      return {
        kind: 'error',
        text: `AGY Persistent ON failed: the task could not be delivered to the model (steer failed). State rolled back to ${prev.enabled ? `ON/${prev.status}` : 'OFF'}${rolled.ok ? '' : ` (rollback save failed: ${rolled.error})`}.`,
      };
    }
    return {
      kind: 'success',
      text: `AGY Persistent ON — task submitted to the model. Budget: 24h (deadline ${s.deadlineAt}). The model keeps working in this turn via persistent_sleep / persistent_checkpoint / persistent_finish. Stop with /persistent off.`,
    };
  }

  async function handleCommand({ agent, rawInput } = {}) {
    try {
      if (!agent) return { kind: 'error', text: 'persistent: missing agent.' };
      if (!isRootAgent(agent)) {
        return { kind: 'error', text: 'Persistent commands are only available to the root agent (not to subagents).' };
      }
      const rootId = rootIdFor(agent);
      if (!rootId) return { kind: 'error', text: 'persistent: cannot determine the root session id.' };

      return await withRootLock(rootId, async () => {
        const s = await refreshFromDisk(rootId);
        const raw = String(rawInput ?? '').trim();
        if (!raw) return { kind: 'success', text: statusText(s) };

        const space = raw.search(/\s/u);
        const first = (space === -1 ? raw : raw.slice(0, space)).toLowerCase();
        const rest = space === -1 ? '' : raw.slice(space).trim();

        if (first === 'status') {
          if (rest) return usageError();
          return { kind: 'success', text: statusText(s) };
        }

        if (first === 'off') {
          if (rest) return usageError();
          s.enabled = false;
          s.status = 'idle';
          s.note = '';
          s.stopReason = 'user';
          cancelSleepers(rootId, 'persistent_sleep was interrupted because /persistent off turned Persistent mode off for this session. Stop waiting and do not continue the task unless the user asks again.');
          const saved = await persist(s);
          if (!saved.ok) {
            return { kind: 'error', text: `AGY Persistent OFF in memory, but saving state failed: ${saved.error}` };
          }
          return { kind: 'success', text: 'AGY Persistent OFF. Pending persistent_sleep calls for this session were interrupted; state saved. Start again with /persistent <task> or /persistent on.' };
        }

        if (first === 'renew') {
          if (rest) return usageError();
          if (s.status !== 'running') {
            return { kind: 'error', text: `Only a running Persistent task can be renewed (status=${s.status}).` };
          }
          s.deadlineAt = new Date(Date.now() + RUN_BUDGET_MS).toISOString();
          const saved = await persist(s);
          if (!saved.ok) return { kind: 'error', text: `AGY Persistent renew failed: could not save state: ${saved.error}` };
          return { kind: 'success', text: `AGY Persistent budget renewed: 24h from now (deadline ${s.deadlineAt}). Remaining budget: ${remainingBudgetText(s)}.` };
        }

        if (first === 'on') {
          ensureMounted();
          if (!rest) {
            const prevEnabled = s.enabled;
            const prevError = s.lastError;
            s.enabled = true;
            s.lastError = '';
            const saved = await persist(s);
            if (!saved.ok) {
              s.enabled = prevEnabled;
              s.lastError = prevError;
              return { kind: 'error', text: `AGY Persistent ON failed: could not save state: ${saved.error}` };
            }
            return { kind: 'success', text: `AGY Persistent ON (status=${s.status}). No task was submitted. Use /persistent <task> to start a run, /persistent off to stop.` };
          }
          return await startRunLocked(s, agent, rest);
        }

        // Any other non-empty text is treated as a task.
        ensureMounted();
        return await startRunLocked(s, agent, raw);
      });
    } catch (error) {
      const message = errorText(error);
      warn(`[agy-native/persistent] command failed: ${message}`);
      return { kind: 'error', text: `persistent: command failed: ${message}` };
    }
  }

  // ---------------------------------------------------------------- startup

  const ready = (async () => {
    try {
      if (disposed) return;
      let names = [];
      try {
        names = await readdir(baseDir);
      } catch (error) {
        if (error?.code !== 'ENOENT') warn(`[agy-native/persistent] cannot scan ${baseDir}: ${errorText(error)}`);
        return;
      }
      let anyEnabled = false;
      for (const name of names) {
        if (disposed) return;
        if (!name.toLowerCase().endsWith('.json')) continue;
        const file = join(baseDir, name);
        let raw;
        try {
          raw = await readFile(file, 'utf8');
        } catch (error) {
          warn(`[agy-native/persistent] cannot read ${file}: ${errorText(error)}`);
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          warn(`[agy-native/persistent] ignoring corrupt state file ${file}: ${errorText(error)}`);
          continue;
        }
        const rootId = typeof parsed?.rootId === 'string' && parsed.rootId ? parsed.rootId : '';
        if (!rootId) {
          warn(`[agy-native/persistent] ignoring ${file}: missing rootId`);
          continue;
        }
        if (fileOf(rootId) !== file) {
          warn(`[agy-native/persistent] ignoring ${file}: rootId does not match the file name`);
          continue;
        }
        const { state, error } = hydrate(rootId, raw);
        if (error) {
          warn(`[agy-native/persistent] ignoring ${file}: ${error}`);
          continue;
        }
        let s = STATES.get(rootId);
        if (!s) {
          s = { ...emptyState(rootId), loaded: false };
          STATES.set(rootId, s);
        }
        // Do not clobber a root that was already loaded (or enabled) in-process.
        if (!s.loaded) adopt(s, state);
        if (s.enabled) anyEnabled = true;
      }
      if (anyEnabled) ensureMounted();
    } catch (error) {
      warn('[agy-native/persistent] ready scan failed:', error);
    }
  })();

  async function disposeAll() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      disposed = true;
      for (const dispose of listenerDisposers.splice(0)) {
        try {
          dispose();
        } catch {
          // Teardown must tolerate a host that already dropped the listener.
        }
      }
      for (const rootId of [...SLEEPERS.keys()]) {
        cancelSleepers(rootId, 'persistent_sleep was interrupted because the AGY Persistent manager was disposed.');
      }
      // A run that was alive when this process tore down must not be revived
      // automatically after a restart: mark it as disposed (persisted below).
      for (const s of STATES.values()) {
        if (s?.status === 'running') {
          s.stopReason = 'disposed';
          void persist(s);
        }
      }
      await Promise.allSettled([...LOCKS.values()]);
      await Promise.allSettled([...SAVES.values()]);
    })();
    return disposePromise;
  }

  return { toolSpecs, handleCommand, promptTextFor, ready, disposeAll };
}
