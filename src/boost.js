/**
 * Antigravity Owl Routing (`/boost`) for DSH.
 *
 * Implements Solo vs Delegation routing with two specialist roles:
 * - `DeepCoder`: coding tasks (L0 implement -> break-test -> fix loop)
 * - `DeepInvestigator`: root-cause analysis, debugging, verification
 *
 * Both run in the shared workspace and keep their session alive so incomplete
 * passes can be followed up on the SAME instance via `followup`.
 *
 * State is isolated per root agent, persisted atomically under
 * `<dshHome>/agy-native/boost` (or `opts.stateDir`), and protected against
 * stale async completions by a per-root generation counter + runId checks.
 *
 * Optional injection points (`opts.overrides` or `opts.deps`), all with the
 * same shape as the helpers in `./host.js`:
 *   spawnChild(ctx, spec)
 *   wakeSubagent(ctx, parentAgent, childSessionId, text, signal)
 *   stopChild(ctx, parentAgent, childSessionId)
 *   selectChildModel(ctx, parentAgent, childSessionId, selection, signal)
 * plus `opts.timeoutMs` for spawn/send/model-selection waits.
 *
 * @module dsh-agy-native/boost
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  agentIdOf,
  dshHomeOf,
  isRootAgent,
  parseRoute,
  rootIdOf,
  safeGet,
  selectChildModel,
  spawnChild,
  stopChild,
} from './host.js';

const VERSION = 1;
const ROLES = ['DeepCoder', 'DeepInvestigator'];
const DEFAULT_TIMEOUT_MS = 120_000;
const ACTIVE_RUN_STATUSES = new Set(['starting', 'running', 'sending']);
const ROLE_ALIASES = new Map([
  ['deepcoder', 'DeepCoder'],
  ['deepinvestigator', 'DeepInvestigator'],
]);
const ROUTE_BAD_CHARS = /[\s\u0000-\u001f\u007f]/u;

let tmpCounter = 0;
let runCounter = 0;

const USAGE = [
  'Usage: /boost <task> | /boost on [<task>] | /boost off | /boost status | /boost model DeepCoder|DeepInvestigator <provider/model>',
  '  <task>     enable Boost and steer the task to the Owl dispatcher',
  '  on|off     enable or disable Boost for this root only',
  '  status     show routing state, live specialists and the latest run',
  '  model ...  persist the default provider/model for a specialist role',
].join('\n');

const BOOST_PROTOCOL = [
  '## Boost — Owl Specialist Router (active)',
  '',
  'For each incoming request, choose **Solo** (trivial/non-coding/non-investigation) or **Delegation**:',
  '- Coding task -> `boost{action:"dispatch", specialist:"DeepCoder", brief:"..."}`',
  '- Investigation / root-cause / verification -> `boost{action:"dispatch", specialist:"DeepInvestigator", brief:"..."}`',
  '',
  '### Rules',
  '- Do NOT do pre-work (reading/planning/editing) before the first `dispatch` in Delegation mode.',
  '- Pass the user request verbatim in `brief` (plus prior context only on follow-up turns).',
  '- You are the judge and acceptance gate: verify the specialist result independently once returned; a specialist claiming success is a claim, not a verdict. Never blindly accept claims.',
  '- If anything is incomplete or broken, call `boost{action:"followup", name:"...", brief:"<gap>"}` on the SAME specialist instance rather than spawning a fresh one.',
  '- Synthesize the final outcome yourself only after verification passes.',
].join('\n');

class BoostError extends Error {
  constructor(message, code = 'BOOST_ERROR') {
    super(message);
    this.name = 'BoostError';
    this.code = code;
  }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? 'unknown error');
}

function nowIso() {
  return new Date().toISOString();
}

function clip(text, max = 240) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function safeComponent(rootId) {
  const s = String(rootId ?? '')
    .replace(/[^a-zA-Z0-9._-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 40);
  return s || 'root';
}

function normalizeRole(value) {
  if (typeof value !== 'string') return null;
  return ROLE_ALIASES.get(value.trim().toLowerCase()) ?? null;
}

function normalizeName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^@+/u, '');
}

/** Strict provider/model route parser: no whitespace/control chars, both sides non-empty. */
function parseStrictRoute(spec) {
  if (typeof spec !== 'string') return null;
  const raw = spec.trim();
  if (!raw || ROUTE_BAD_CHARS.test(raw)) return null;
  if (raw.startsWith('/') || raw.startsWith(':') || raw.endsWith('/') || raw.endsWith(':')) return null;
  const route = parseRoute(raw);
  if (!route) return null;
  const provider = String(route.provider).trim();
  const model = String(route.model).trim();
  if (!provider || !model) return null;
  if (ROUTE_BAD_CHARS.test(provider) || ROUTE_BAD_CHARS.test(model)) return null;
  if (provider.includes('/') || provider.includes(':')) return null;
  return { provider, model };
}

function childIdOf(activation) {
  const sid = activation?.childId ?? activation?.id ?? null;
  if (sid === null || sid === undefined || sid === '') return null;
  return String(sid);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function atomicWrite(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${++tmpCounter}.tmp`;
  try {
    await writeFile(tmp, data, 'utf8');
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await rename(tmp, file);
        return;
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
        await delay(15 * (attempt + 1));
      }
    }
    throw lastError;
  } catch (error) {
    try {
      await rm(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

function sanitizeLastRun(raw) {
  const now = nowIso();
  const run = {};
  for (const key of [
    'runId', 'kind', 'specialist', 'name', 'brief', 'status', 'message', 'error',
    'childId', 'startedAt', 'updatedAt', 'finishedAt',
  ]) {
    if (typeof raw[key] === 'string') run[key] = raw[key].length > 2000 ? raw[key].slice(0, 2000) : raw[key];
  }
  if (!run.runId) run.runId = 'run-loaded';
  if (!run.status) run.status = 'failed';
  if (!run.updatedAt) run.updatedAt = now;
  return run;
}

function buildDispatchPrompt(specialist, brief) {
  if (specialist === 'DeepCoder') {
    return [
      'You are DeepCoder, an iterative coding specialist working directly in the shared workspace.',
      '',
      'Workflow:',
      '1. Implement the solution cleanly from scratch or existing code (L0 pass).',
      '2. Critically try to break your own implementation (edge cases, tests, types, lint).',
      '3. Fix every defect found and paste exact verification output.',
      '4. Never weaken tests or skip checks.',
      '',
      `Task: ${brief}`,
    ].join('\n');
  }
  return [
    'You are DeepInvestigator, a root-cause analysis and verification specialist.',
    '',
    'Workflow:',
    '1. Trace the exact execution path and failure mechanism.',
    '2. Cite exact file paths, symbol names, and 1-based line numbers.',
    '3. Verify hypotheses empirically without altering code unless requested.',
    '',
    `Task: ${brief}`,
  ].join('\n');
}

export function createBoostManager(ctx, opts = {}) {
  const { defineTool, createUserMessage, mount, unmount } = opts ?? {};
  const overrides = { ...(opts?.overrides ?? {}), ...(opts?.deps ?? {}) };
  const tools = safeGet(ctx, 'tools');
  const subagents = safeGet(ctx, 'subagents');
  const agentsSvc = safeGet(ctx, 'agents');

  const baseStateDir = opts?.stateDir
    ? resolve(String(opts.stateDir))
    : join(dshHomeOf(ctx), 'agy-native', 'boost');
  const timeoutMs = positiveNumber(
    opts?.timeoutMs ?? opts?.operationTimeoutMs ?? opts?.timeout,
    DEFAULT_TIMEOUT_MS,
  );

  const spawnFn = overrides.spawnChild ?? overrides.spawn ?? spawnChild;
  const stopFn = overrides.stopChild ?? overrides.stop ?? stopChild;
  const selectFn = overrides.selectChildModel ?? overrides.selectModel ?? selectChildModel;

  /** @type {Map<string, object>} */
  const STATES = new Map();
  /** @type {Map<string, Promise<object>>} */
  const LOADING = new Map();
  let mounted = false;
  let disposed = false;

  function warn(message) {
    try {
      const logger = safeGet(ctx, 'logger');
      if (typeof logger?.warn === 'function') logger.warn(message);
    } catch {
      // logging must never take the plugin down
    }
  }

  function stateFileFor(rootId) {
    const id = String(rootId ?? '');
    const hash = createHash('sha1').update(id).digest('hex').slice(0, 10);
    return join(baseStateDir, `boost-${safeComponent(id)}-${hash}.json`);
  }

  function freshState(rootId, loadError = null) {
    const now = nowIso();
    return {
      rootId,
      stateFile: stateFileFor(rootId),
      enabled: false,
      models: { DeepCoder: null, DeepInvestigator: null },
      instances: new Map(),
      lastRun: null,
      generation: 0,
      activeOp: null,
      createdAt: now,
      updatedAt: now,
      loadError,
      persistChain: Promise.resolve(),
      commandChain: Promise.resolve(),
    };
  }

  function hydrateState(rootId, raw) {
    let saved;
    try {
      saved = JSON.parse(raw);
    } catch (error) {
      const why = `state file is not valid JSON: ${errorMessage(error)}`;
      return { state: freshState(rootId, why), error: why };
    }
    const fail = (why) => ({
      state: freshState(rootId, `state file is unusable (${why}); Boost started disabled`),
      error: why,
    });
    if (!isPlainObject(saved)) return fail('not a JSON object');
    if (saved.version !== undefined && saved.version !== VERSION) {
      return fail(`unsupported version ${JSON.stringify(saved.version)}`);
    }
    if (saved.rootId !== undefined && String(saved.rootId) !== rootId) return fail('rootId mismatch');

    const state = freshState(rootId);
    state.enabled = saved.enabled === true;
    for (const role of ROLES) {
      const candidate = saved.models?.[role];
      if (typeof candidate === 'string') {
        const route = parseStrictRoute(candidate);
        if (route) state.models[role] = `${route.provider}/${route.model}`;
      }
    }
    if (typeof saved.createdAt === 'string') state.createdAt = saved.createdAt;
    if (typeof saved.updatedAt === 'string') state.updatedAt = saved.updatedAt;
    if (isPlainObject(saved.lastRun)) {
      state.lastRun = sanitizeLastRun(saved.lastRun);
      if (ACTIVE_RUN_STATUSES.has(state.lastRun.status)) {
        const now = nowIso();
        state.lastRun = {
          ...state.lastRun,
          status: 'interrupted',
          message: 'process restarted before the run completed',
          error: 'process restarted before the run completed',
          updatedAt: now,
          finishedAt: state.lastRun.finishedAt ?? now,
        };
        state.updatedAt = now;
      }
    }
    return { state, error: null };
  }

  function hydrateWithWarning(rootId, raw, file) {
    const { state, error } = hydrateState(rootId, raw);
    if (error) warn(`boost: ${error} (root ${rootId}, file ${file}); Boost is disabled until reconfigured.`);
    return state;
  }

  function loadStateSync(rootId) {
    const file = stateFileFor(rootId);
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return freshState(rootId);
      const why = `cannot read state file ${file}: ${errorMessage(error)}`;
      warn(`boost: ${why} (root ${rootId}); Boost is disabled until reconfigured.`);
      return freshState(rootId, why);
    }
    return hydrateWithWarning(rootId, raw, file);
  }

  async function stateForRoot(rootId) {
    const existing = STATES.get(rootId);
    if (existing) return existing;
    const inflight = LOADING.get(rootId);
    if (inflight) return inflight;
    const loading = (async () => {
      let state;
      const file = stateFileFor(rootId);
      try {
        const raw = await readFile(file, 'utf8');
        state = hydrateWithWarning(rootId, raw, file);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          state = freshState(rootId);
        } else {
          const why = `cannot read state file ${file}: ${errorMessage(error)}`;
          warn(`boost: ${why} (root ${rootId}); Boost is disabled until reconfigured.`);
          state = freshState(rootId, why);
        }
      }
      // promptTextFor may have synchronously hydrated this root while the async
      // read was in flight; never replace that live object with a stale copy.
      const raced = STATES.get(rootId);
      if (raced) state = raced;
      else STATES.set(rootId, state);
      return state;
    })();
    LOADING.set(rootId, loading);
    try {
      return await loading;
    } finally {
      if (LOADING.get(rootId) === loading) LOADING.delete(rootId);
    }
  }

  async function stateOf(agent) {
    return stateForRoot(String(rootIdOf(ctx, agent) || 'root'));
  }

  function peekStateSync(rootId) {
    const existing = STATES.get(rootId);
    if (existing) return existing;
    // Read synchronously even if the startup preload is still in flight so the
    // first system-prompt render after a restart already sees persisted state.
    const state = loadStateSync(rootId);
    STATES.set(rootId, state);
    return state;
  }

  function serializeState(state) {
    const now = nowIso();
    state.updatedAt = now;
    return JSON.stringify({
      version: VERSION,
      rootId: state.rootId,
      enabled: state.enabled === true,
      models: {
        DeepCoder: state.models.DeepCoder ?? null,
        DeepInvestigator: state.models.DeepInvestigator ?? null,
      },
      lastRun: state.lastRun ? { ...state.lastRun } : null,
      createdAt: state.createdAt,
      updatedAt: now,
    }, null, 2);
  }

  /**
   * Queue one atomic snapshot write for this root. Snapshots are serialized
   * synchronously, so a newer state change always queues after an older one.
   */
  function persist(state) {
    let data;
    try {
      data = serializeState(state);
    } catch (error) {
      const message = errorMessage(error);
      warn(`boost: failed to serialize state for ${state.rootId}: ${message}`);
      return Promise.resolve({ ok: false, error: message });
    }
    const op = state.persistChain
      .then(() => atomicWrite(state.stateFile, data))
      .then(
        () => {
          if (state.loadError) state.loadError = null;
          return { ok: true };
        },
        (error) => {
          const message = errorMessage(error);
          warn(`boost: failed to save state for ${state.rootId} (${state.stateFile}): ${message}`);
          return { ok: false, error: message };
        },
      );
    state.persistChain = op.then(() => {}, () => {});
    return op;
  }

  function saveWarning(result) {
    return result && result.ok === false ? `\n[state save failed: ${result.error}]` : '';
  }

  // ------------------------------------------------------------------ tools

  const toolSpecs = [];
  if (tools && typeof tools.register === 'function' && typeof defineTool === 'function') {
    toolSpecs.push(
      defineTool({
        name: 'boost',
        description:
          'Owl specialist router: dispatch (DeepCoder or DeepInvestigator, shared workspace), followup (same instance, preserves context), status, kill.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['dispatch', 'followup', 'status', 'kill'],
            description: 'Routing operation.',
          },
          specialist: {
            type: 'string',
            enum: ['DeepCoder', 'DeepInvestigator'],
            description: 'Specialist role for dispatch.',
          },
          name: { type: 'string', description: 'Existing specialist instance name for followup/kill.' },
          brief: { type: 'string', description: 'Verbatim task for dispatch, or remaining gap for followup.' },
          model: { type: 'string', description: 'Optional provider/model route override.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          try {
            const a = args && typeof args === 'object' ? args : {};
            const state = await stateOf(exec?.agent);
            refreshStates(state);
            if (a.action === 'status') return statusBody(state);
            if (a.action === 'kill') return await toolKill(state, a, exec);
            if (a.action === 'dispatch') return await toolDispatch(state, a, exec);
            if (a.action === 'followup') return await toolFollowup(state, a, exec);
            return `Unknown action "${a.action}". Valid actions: dispatch, followup, status, kill.`;
          } catch (error) {
            const message = errorMessage(error);
            warn(`boost: tool execute failed: ${message}`);
            return `Boost tool failed: ${message}`;
          }
        },
      }),
    );
  }

  function ensureMounted() {
    if (mounted) return;
    if (typeof mount !== 'function') return;
    mount('boost', toolSpecs, promptTextFor);
    mounted = true;
  }

  function promptTextFor(context) {
    const agent = context?.agent;
    const rootId = rootIdOf(ctx, agent);
    if (!rootId) return '';
    const state = peekStateSync(String(rootId));
    if (!state?.enabled) return '';
    return agentIdOf(agent) === String(rootId) ? BOOST_PROTOCOL : '';
  }

  function refreshStates(state) {
    if (!agentsSvc?.get) return;
    for (const inst of state.instances.values()) {
      if (inst.state === 'killed' || !inst.sessionId) continue;
      try {
        const agent = agentsSvc.get(inst.sessionId);
        inst.state = agent?.status === 'running' ? 'working' : 'waiting';
      } catch {
        // keep the last known state
      }
    }
  }

  function hasSubagentCapability() {
    if (typeof overrides.spawnChild === 'function' || typeof overrides.spawn === 'function') return true;
    return typeof subagents?.startActivation === 'function';
  }

  function defaultWake(c, parentAgent, childSessionId, text, signal) {
    const svc = safeGet(c, 'subagents');
    if (!svc || typeof svc.sendMessage !== 'function') {
      throw new Error('ctx.subagents.sendMessage is unavailable in this profile');
    }
    if (!parentAgent) throw new Error('followup requires the live parent agent');
    if (!childSessionId) throw new Error('followup requires a child session id');
    return svc.sendMessage(parentAgent, childSessionId, [{ type: 'text', text }], { signal });
  }

  async function sendToChild(parentAgent, childSessionId, text, signal) {
    const fn = overrides.wakeSubagent ?? overrides.wake ?? defaultWake;
    const result = await fn(ctx, parentAgent, childSessionId, text, signal);
    if (result === false || result?.ok === false) {
      const why = typeof result?.error === 'string' && result.error ? result.error : 'subagent messaging was rejected by the host';
      throw new BoostError(why, 'SEND_FAILED');
    }
    return result;
  }

  function stopChildSafe(parentAgent, childSessionId) {
    if (!childSessionId) return { ok: false, error: 'child session id unavailable' };
    if (typeof stopFn !== 'function') return { ok: false, error: 'stopChild is unavailable' };
    try {
      const result = stopFn(ctx, parentAgent, childSessionId);
      if (result === false) return { ok: false, error: 'host stopChild returned false (unavailable or rejected)' };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  // ------------------------------------------------------------ run guards

  function runGuarded(controller, ms, fn, { onLateResolve } = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        controller.signal.removeEventListener('abort', onAbort);
      };
      const settle = (ok, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (ok) resolvePromise(value);
        else rejectPromise(value);
      };
      const onAbort = () => {
        const reason = controller.signal.reason;
        if (reason instanceof BoostError) settle(false, reason);
        else if (reason instanceof Error) settle(false, new BoostError(reason.message || 'operation cancelled', 'CANCELLED'));
        else settle(false, new BoostError('operation cancelled', 'CANCELLED'));
      };
      timer = setTimeout(() => {
        const timeoutError = new BoostError(`timed out after ${ms}ms`, 'TIMEOUT');
        settle(false, timeoutError);
        try {
          controller.abort(timeoutError);
        } catch {
          // ignore
        }
      }, ms);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      Promise.resolve().then(fn).then(
        (value) => {
          if (settled) {
            try {
              onLateResolve?.(value);
            } catch (error) {
              warn(`boost: late cleanup failed: ${errorMessage(error)}`);
            }
          } else {
            settle(true, value);
          }
        },
        (error) => {
          if (!settled) settle(false, error instanceof BoostError ? error : new BoostError(errorMessage(error), 'FAILED'));
        },
      );
    });
  }

  function newRunId() {
    if (typeof overrides.newRunId === 'function') return String(overrides.newRunId());
    runCounter += 1;
    return `run-${Date.now().toString(36)}-${runCounter.toString(36)}-${randomBytes(3).toString('hex')}`;
  }

  function beginRun(state, fields) {
    // A new run supersedes any caller-signal listeners left on old instances.
    for (const inst of state.instances.values()) {
      try {
        inst.detachExternal?.();
      } catch {
        // ignore
      }
      inst.detachExternal = null;
    }
    const generation = ++state.generation;
    const runId = newRunId();
    const now = nowIso();
    const run = {
      runId,
      kind: fields.kind,
      specialist: fields.specialist ?? null,
      instanceName: fields.instanceName ?? null,
      brief: clip(fields.brief ?? '', 240),
      startedAt: now,
      generation,
      controller: new AbortController(),
      parentAgent: fields.parentAgent,
      detachExternal: null,
    };
    state.activeOp = run;
    state.lastRun = {
      runId,
      kind: run.kind,
      specialist: run.specialist,
      name: run.instanceName,
      brief: run.brief,
      status: fields.status ?? 'starting',
      message: fields.message ?? null,
      error: null,
      childId: fields.childId ?? null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    return run;
  }

  function isCurrent(state, run) {
    return state.generation === run.generation && state.activeOp === run;
  }

  function detachRun(run) {
    try {
      run.detachExternal?.();
    } catch {
      // ignore
    }
    run.detachExternal = null;
  }

  function attachExternalSignal(state, run, externalSignal) {
    if (!externalSignal || typeof externalSignal.addEventListener !== 'function') return;
    const onAbort = () => {
      try {
        run.controller.abort(new BoostError('cancelled by caller signal', 'CANCELLED'));
      } catch {
        // ignore
      }
      // Once the run has committed to a live instance, aborting the run
      // controller no longer rejects anything; finish cancellation explicitly.
      if (state.activeOp !== run) {
        try {
          handleExternalAbortAfterCommit(state, run);
        } catch (error) {
          warn(`boost: failed to finish cancellation after caller abort: ${errorMessage(error)}`);
        }
      }
    };
    if (externalSignal.aborted) {
      onAbort();
      return;
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
    run.detachExternal = () => {
      try {
        externalSignal.removeEventListener('abort', onAbort);
      } catch {
        // ignore
      }
    };
  }

  function handleExternalAbortAfterCommit(state, run) {
    if (state.lastRun?.runId !== run.runId) return;
    const inst = run.instanceName ? state.instances.get(run.instanceName) : null;
    let stopped = null;
    if (inst && inst.state !== 'killed' && inst.runId === run.runId) {
      stopped = stopInstance(inst, run.parentAgent, 'cancelled by caller signal');
    }
    state.generation += 1;
    if (ACTIVE_RUN_STATUSES.has(state.lastRun?.status)) {
      const now = nowIso();
      state.lastRun = {
        ...state.lastRun,
        status: 'cancelled',
        message: 'cancelled by caller signal',
        error: 'cancelled by caller signal',
        updatedAt: now,
        finishedAt: now,
      };
    }
    if (stopped && !stopped.ok) {
      warn(`boost: stop after caller cancellation failed for @${inst?.name}: ${stopped.error}`);
    }
    void persist(state);
  }

  function stopInstance(inst, fallbackAgent, reason) {
    if (inst.state === 'killed') return { ok: true, already: true };
    inst.state = 'killed';
    try {
      inst.detachExternal?.();
    } catch {
      // ignore
    }
    inst.detachExternal = null;
    if (!inst.sessionId) return { ok: false, error: 'child session id unavailable' };
    return stopChildSafe(inst.parentAgent ?? fallbackAgent, inst.sessionId);
  }

  /**
   * Abort the in-flight operation and stop every live specialist for a root.
   * Subsequent completions from the old generation cannot write state.
   */
  function cancelActiveRun(state, reason, fallbackAgent) {
    const details = [];
    let cancelled = false;
    const op = state.activeOp;
    if (op) {
      state.activeOp = null;
      detachRun(op);
      try {
        op.controller.abort(new BoostError(reason, 'SUPERSEDED'));
      } catch {
        // ignore
      }
      cancelled = true;
      details.push(`aborted in-flight ${op.kind} (${op.runId})`);
    }
    for (const inst of state.instances.values()) {
      if (inst.state === 'killed') continue;
      const result = stopInstance(inst, fallbackAgent, reason);
      cancelled = true;
      if (result.ok) details.push(`stopped @${inst.name}`);
      else details.push(`stop @${inst.name} failed: ${result.error}`);
    }
    const activeRecord = Boolean(state.lastRun && ACTIVE_RUN_STATUSES.has(state.lastRun.status));
    if (cancelled || activeRecord) {
      cancelled = true;
      state.generation += 1;
      if (state.lastRun && ACTIVE_RUN_STATUSES.has(state.lastRun.status)) {
        const now = nowIso();
        state.lastRun = {
          ...state.lastRun,
          status: 'cancelled',
          message: reason,
          error: reason,
          updatedAt: now,
          finishedAt: now,
        };
      }
    }
    return { cancelled, details };
  }

  function stopNoteFrom(details) {
    const failures = details.filter((line) => line.includes('failed'));
    return failures.length ? `\nWarning: ${failures.join('; ')}` : '';
  }

  function stopLateActivation(state, run, activation) {
    const sid = childIdOf(activation);
    if (!sid) return;
    const result = stopChildSafe(run.parentAgent, sid);
    if (!result.ok) warn(`boost: failed to stop late child ${sid} from a superseded boost run: ${result.error}`);
    else warn(`boost: stopped late child ${sid} from a superseded boost run`);
    // Only annotate the run if it is still the latest record; never touch a newer run.
    if (state.lastRun?.runId === run.runId) {
      const message = state.lastRun.message ?? '';
      state.lastRun = {
        ...state.lastRun,
        message: `${message}${message ? '; ' : ''}late child ${sid} cleaned up after the run ended`,
        updatedAt: nowIso(),
      };
      void persist(state);
    }
  }

  function recordImmediateFailure(state, fields) {
    const now = nowIso();
    const runId = newRunId();
    state.lastRun = {
      runId,
      kind: fields.kind,
      specialist: fields.specialist ?? null,
      name: fields.name ?? null,
      brief: clip(fields.brief ?? '', 240),
      status: 'failed',
      message: fields.error,
      error: fields.error,
      childId: fields.childId ?? null,
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
    };
    return runId;
  }

  async function toolDispatch(state, args, exec) {
    const specialistRaw = args?.specialist;
    let specialist;
    if (specialistRaw === undefined || specialistRaw === null || specialistRaw === '') specialist = 'DeepCoder';
    else specialist = normalizeRole(specialistRaw);
    if (!specialist) {
      return `Invalid specialist ${JSON.stringify(specialistRaw)}. Use DeepCoder or DeepInvestigator.`;
    }
    const brief = typeof args?.brief === 'string' ? args.brief.trim() : '';
    if (!brief) return 'dispatch requires `brief`.';
    let routeOverride = null;
    if (args?.model !== undefined && args?.model !== null && args?.model !== '') {
      routeOverride = parseStrictRoute(args.model);
      if (!routeOverride) {
        return 'Invalid model route. Route must be provider/model (for example anthropic/claude-sonnet-4).';
      }
    }
    const instanceName = specialist.toLowerCase();

    if (!hasSubagentCapability()) {
      cancelActiveRun(state, 'subagent capability unavailable', exec?.agent);
      state.enabled = false;
      const message = 'subagent spawning is unavailable in this profile (ctx.subagents.startActivation is missing)';
      recordImmediateFailure(state, { kind: 'dispatch', specialist, name: instanceName, brief, error: message });
      const saved = await persist(state);
      return `Failed to dispatch ${specialist} as @${instanceName}: ${message}.${saveWarning(saved)}`;
    }
    if (exec?.signal?.aborted) {
      return `Dispatch of ${specialist} cancelled: the tool call signal was already aborted.`;
    }

    // A new task supersedes any previous run (in-flight or live child).
    const cancelledOld = cancelActiveRun(state, 'superseded by a new boost task', exec?.agent);
    const oldWarning = stopNoteFrom(cancelledOld.details);

    const modelStr = routeOverride
      ? `${routeOverride.provider}/${routeOverride.model}`
      : state.models[specialist] ?? null;
    const run = beginRun(state, {
      kind: 'dispatch',
      specialist,
      instanceName,
      brief,
      parentAgent: exec?.agent,
      externalSignal: exec?.signal,
      status: 'starting',
      message: 'starting subagent spawn',
    });
    attachExternalSignal(state, run, exec?.signal);

    await persist(state);
    if (!isCurrent(state, run)) {
      detachRun(run);
      return `Dispatch of ${specialist} was cancelled before it started.${oldWarning}`;
    }

    let activation;
    try {
      activation = await runGuarded(run.controller, timeoutMs, () => spawnFn(ctx, {
        parent: exec?.agent,
        label: `${specialist}: ${brief.slice(0, 60)}`,
        text: buildDispatchPrompt(specialist, brief),
        model: modelStr ?? undefined,
        signal: run.controller.signal,
      }), {
        onLateResolve: (late) => stopLateActivation(state, run, late),
      });
    } catch (error) {
      detachRun(run);
      const message = errorMessage(error);
      if (!isCurrent(state, run)) {
        return error?.code === 'TIMEOUT'
          ? `Dispatch of ${specialist} timed out after ${timeoutMs}ms.${oldWarning}`
          : `Dispatch of ${specialist} was cancelled: ${message}.${oldWarning}`;
      }
      state.activeOp = null;
      state.generation += 1;
      const now = nowIso();
      if (error?.code === 'CANCELLED' || error?.code === 'ABORTED') {
        state.lastRun = {
          ...state.lastRun,
          status: 'cancelled',
          message,
          error: message,
          updatedAt: now,
          finishedAt: now,
        };
        const saved = await persist(state);
        return `Dispatch of ${specialist} was cancelled: ${message}.${oldWarning}${saveWarning(saved)}`;
      }
      const failure = error?.code === 'TIMEOUT'
        ? `timed out after ${timeoutMs}ms waiting for subagent spawn`
        : message;
      state.lastRun = {
        ...state.lastRun,
        status: 'failed',
        message: failure,
        error: failure,
        updatedAt: now,
        finishedAt: now,
      };
      const saved = await persist(state);
      return `Failed to dispatch ${specialist} as @${instanceName}: ${failure}.${oldWarning}${saveWarning(saved)}`;
    }

    if (!isCurrent(state, run)) {
      // A newer dispatch/off/kill superseded this spawn while it was resolving.
      stopLateActivation(state, run, activation);
      detachRun(run);
      return `Dispatch of ${specialist} was superseded while starting; the late child was stopped.${oldWarning}`;
    }

    const sid = childIdOf(activation);
    state.activeOp = null;
    state.generation += 1; // invalidate any late duplicate resolution for this run
    if (!sid) {
      detachRun(run);
      const failure = 'host startActivation returned no child session id';
      const now = nowIso();
      state.lastRun = {
        ...state.lastRun,
        status: 'failed',
        message: failure,
        error: failure,
        updatedAt: now,
        finishedAt: now,
      };
      const saved = await persist(state);
      return `Failed to dispatch ${specialist} as @${instanceName}: ${failure}.${oldWarning}${saveWarning(saved)}`;
    }

    state.instances.set(instanceName, {
      name: instanceName,
      specialist,
      sessionId: sid,
      state: 'working',
      model: modelStr,
      parentAgent: exec?.agent,
      runId: run.runId,
      detachExternal: run.detachExternal ?? null,
    });
    const now = nowIso();
    state.lastRun = {
      ...state.lastRun,
      status: 'running',
      message: `spawned @${instanceName} (${sid})`,
      error: null,
      childId: sid,
      updatedAt: now,
      finishedAt: null,
    };
    // Keep the caller-signal link alive for the live instance; stop paths detach it.
    run.detachExternal = null;
    const saved = await persist(state);
    if (state.lastRun?.runId !== run.runId) {
      return `Dispatch of ${specialist} as @${instanceName} was superseded immediately by a newer boost task or off.${oldWarning}${saveWarning(saved)}`;
    }
    return `Dispatched ${specialist} as @${instanceName}. Wait for completion, verify independently, and use \`followup\` on @${instanceName} if gaps remain.${oldWarning}${saveWarning(saved)}`;
  }

  async function toolFollowup(state, args, exec) {
    const targetName = normalizeName(args?.name);
    if (!targetName) return 'followup requires `name` (for example "deepcoder").';
    const brief = typeof args?.brief === 'string' ? args.brief.trim() : '';
    const inst = state.instances.get(targetName);
    if (!inst || inst.state === 'killed') return `No active specialist named @${targetName}.`;
    if (!brief) return 'followup requires `brief` describing what remains.';
    if (exec?.signal?.aborted) {
      return `Followup to @${inst.name} cancelled: the tool call signal was already aborted.`;
    }
    if (state.activeOp) {
      return `Boost is busy with an in-flight ${state.activeOp.kind} for this root; followup to @${inst.name} was not sent. Wait for it to settle, or call kill/off.`;
    }
    if (!inst.sessionId) {
      return `Cannot send followup to @${inst.name}: child session id is unavailable.`;
    }
    refreshStates(state);

    const parentAgent = inst.parentAgent ?? exec?.agent;
    const run = beginRun(state, {
      kind: 'followup',
      specialist: inst.specialist,
      instanceName: inst.name,
      brief,
      parentAgent,
      externalSignal: exec?.signal,
      status: 'starting',
      message: `sending followup to @${inst.name}`,
      childId: inst.sessionId,
    });
    attachExternalSignal(state, run, exec?.signal);
    await persist(state);
    if (!isCurrent(state, run)) {
      detachRun(run);
      return `Followup to @${inst.name} was cancelled before sending.`;
    }

    try {
      await runGuarded(run.controller, timeoutMs, () => sendToChild(
        parentAgent,
        inst.sessionId,
        `[followup]\n${brief}`,
        run.controller.signal,
      ));
    } catch (error) {
      detachRun(run);
      const message = errorMessage(error);
      if (!isCurrent(state, run)) {
        return `Followup to @${inst.name} was cancelled: ${message}.`;
      }
      state.activeOp = null;
      state.generation += 1;
      const now = nowIso();
      if (error?.code === 'CANCELLED' || error?.code === 'ABORTED') {
        const stopped = stopInstance(inst, parentAgent, 'cancelled by caller signal');
        state.lastRun = {
          ...state.lastRun,
          status: 'cancelled',
          message,
          error: message,
          updatedAt: now,
          finishedAt: now,
        };
        const saved = await persist(state);
        const stopWarning = stopped.ok ? '' : `\nWarning: could not stop @${inst.name}: ${stopped.error}`;
        return `Followup to @${inst.name} was cancelled: ${message}.${stopWarning}${saveWarning(saved)}`;
      }
      const failure = error?.code === 'TIMEOUT'
        ? `timed out after ${timeoutMs}ms waiting for subagent send`
        : message;
      state.lastRun = {
        ...state.lastRun,
        status: 'failed',
        message: failure,
        error: failure,
        updatedAt: now,
        finishedAt: now,
      };
      const saved = await persist(state);
      return `Failed to send followup to @${inst.name}: ${failure}.${saveWarning(saved)}`;
    }

    if (!isCurrent(state, run)) {
      detachRun(run);
      return `Followup to @${inst.name} was superseded while sending.`;
    }
    state.activeOp = null;
    state.generation += 1;
    inst.state = 'working';
    inst.runId = run.runId;
    try {
      inst.detachExternal?.();
    } catch {
      // ignore
    }
    inst.detachExternal = run.detachExternal ?? null;
    run.detachExternal = null;
    const now = nowIso();
    state.lastRun = {
      ...state.lastRun,
      status: 'running',
      message: `followup sent to @${inst.name}`,
      error: null,
      childId: inst.sessionId,
      updatedAt: now,
      finishedAt: null,
    };
    const saved = await persist(state);
    if (state.lastRun?.runId !== run.runId) {
      return `Followup to @${inst.name} was superseded immediately by a newer boost task or off.${saveWarning(saved)}`;
    }
    return `Sent followup to @${inst.name} (same context preserved).${saveWarning(saved)}`;
  }

  async function toolKill(state, args, exec) {
    const name = normalizeName(args?.name);
    if (!name) return 'kill requires `name` (for example "deepcoder").';
    const inst = state.instances.get(name);
    if (!inst || inst.state === 'killed') return `No specialist named @${name}.`;

    if (state.activeOp) {
      const op = state.activeOp;
      state.activeOp = null;
      detachRun(op);
      try {
        op.controller.abort(new BoostError(`killed @${name}`, 'CANCELLED'));
      } catch {
        // ignore
      }
    }
    const stopped = stopInstance(inst, exec?.agent, 'killed');
    state.generation += 1;
    if (state.lastRun && state.lastRun.name === name && ACTIVE_RUN_STATUSES.has(state.lastRun.status)) {
      const now = nowIso();
      state.lastRun = {
        ...state.lastRun,
        status: 'cancelled',
        message: `killed @${name}`,
        error: `killed @${name}`,
        updatedAt: now,
        finishedAt: now,
      };
    }
    const saved = await persist(state);
    let text = `Stopped @${inst.name}.`;
    if (!stopped.ok) text += `\nWarning: the child may still be running: ${stopped.error}`;
    return text + saveWarning(saved);
  }

  function statusBody(state) {
    refreshStates(state);
    const live = [...state.instances.values()].filter((m) => m.state !== 'killed');
    const lines = live.length
      ? live.map((m) => `@${m.name} [${m.state}] ${m.specialist} · ${m.model ?? 'inherited'}`)
      : ['(no active specialists)'];
    if (state.lastRun) {
      const r = state.lastRun;
      const bits = [
        `runId=${r.runId ?? '?'}`,
        `status=${r.status ?? '?'}`,
      ];
      if (r.kind) bits.push(`kind=${r.kind}`);
      if (r.specialist) bits.push(`specialist=${r.specialist}`);
      if (r.childId) bits.push(`child=${r.childId}`);
      if (r.updatedAt) bits.push(`updatedAt=${r.updatedAt}`);
      let line = `Last run: ${bits.join(' · ')}`;
      if (r.brief) line += `\n  brief: ${r.brief}`;
      if (r.message) line += `\n  message: ${r.message}`;
      if (r.error) line += `\n  error: ${r.error}`;
      lines.push(line);
    } else {
      lines.push('Last run: (none)');
    }
    if (state.loadError) lines.push(`Warning: ${state.loadError}`);
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- commands

  function preflightEnable() {
    if (!hasSubagentCapability()) {
      return {
        ok: false,
        result: {
          kind: 'error',
          text: 'Boost cannot be enabled: subagent spawning is unavailable in this profile (ctx.subagents.startActivation is missing).',
        },
      };
    }
    try {
      ensureMounted();
    } catch (error) {
      return {
        ok: false,
        result: {
          kind: 'error',
          text: `Boost could not be enabled: failed to mount the boost tool and prompt (${errorMessage(error)}).`,
        },
      };
    }
    return { ok: true };
  }

  async function steer(agent, text, tag) {
    if (typeof agent?.steer !== 'function') {
      return { ok: false, error: 'the current agent does not accept steer messages' };
    }
    if (typeof createUserMessage !== 'function') {
      return { ok: false, error: 'createUserMessage is unavailable' };
    }
    try {
      const result = agent.steer(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'agy-native', form: 'notice', summary: tag.slice(0, 120) },
      }));
      if (result && typeof result.then === 'function') await result;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  async function enableOnly(state) {
    const pre = preflightEnable();
    if (!pre.ok) return pre.result;
    state.enabled = true;
    const saved = await persist(state);
    return {
      kind: 'success',
      text: `Boost ON — Owl routing active (Solo vs DeepCoder / DeepInvestigator).${saveWarning(saved)}`,
    };
  }

  async function enableAndKickoff(state, agent, task) {
    const pre = preflightEnable();
    if (!pre.ok) return pre.result;
    const cancelledOld = cancelActiveRun(state, 'superseded by a new /boost task', agent);
    const oldWarning = stopNoteFrom(cancelledOld.details);
    state.enabled = true;
    const runId = newRunId();
    const now = nowIso();
    const brief = clip(task, 240);
    const steerResult = await steer(
      agent,
      `[agy /boost] Choose Solo or Delegation immediately (no pre-work if delegating to DeepCoder / DeepInvestigator):\n\n${task}`,
      '/boost',
    );
    if (steerResult.ok) {
      state.lastRun = {
        runId,
        kind: 'kickoff',
        specialist: null,
        name: null,
        brief,
        status: 'running',
        message: 'task routed to the Owl dispatcher',
        error: null,
        childId: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };
    } else {
      state.lastRun = {
        runId,
        kind: 'kickoff',
        specialist: null,
        name: null,
        brief,
        status: 'failed',
        message: steerResult.error,
        error: steerResult.error,
        childId: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
      };
    }
    const saved = await persist(state);
    if (!steerResult.ok) {
      return {
        kind: 'error',
        text: `Boost ON, but failed to steer task into this session: ${steerResult.error}.${oldWarning}${saveWarning(saved)}`,
      };
    }
    return {
      kind: 'success',
      text: `Boost ON — routed task to Owl dispatcher.${oldWarning}${saveWarning(saved)}`,
    };
  }

  async function applyModelCommand(state, agent, role, route) {
    const modelStr = `${route.provider}/${route.model}`;
    state.models[role] = modelStr;
    refreshStates(state);
    let target = null;
    for (const inst of state.instances.values()) {
      if (inst.state !== 'killed' && inst.specialist === role) {
        target = inst;
        break;
      }
    }
    let text = `${role} default model set to ${modelStr}.`;
    if (!target) {
      text += ' It will be used by the next dispatch.';
      const saved = await persist(state);
      return { kind: 'success', text: text + saveWarning(saved) };
    }
    if (target.state === 'working') {
      text += ` It will be used by the next dispatch; the currently running @${target.name} keeps the model it started with.`;
      const saved = await persist(state);
      return { kind: 'success', text: text + saveWarning(saved) };
    }
    let applied = false;
    if (target.sessionId) {
      const controller = new AbortController();
      try {
        await runGuarded(controller, timeoutMs, () => selectFn(
          ctx,
          target.parentAgent ?? agent,
          target.sessionId,
          route,
          controller.signal,
        ));
        target.model = modelStr;
        applied = true;
        text += ` It has also been applied to the existing @${target.name} for its next turn.`;
      } catch (error) {
        const why = error?.code === 'TIMEOUT' ? `timed out after ${timeoutMs}ms` : errorMessage(error);
        text += ` The existing @${target.name} could not be updated (${why}); the new default applies to the next dispatch.`;
      }
    } else {
      text += ` The existing @${target.name} has no child session id, so it could not be updated; the new default applies to the next dispatch.`;
    }
    const saved = await persist(state);
    return { kind: 'success', text: text + saveWarning(saved) };
  }

  async function handleCommand(payload = {}) {
    try {
      const { agent, rawInput } = payload ?? {};
      const state = await stateOf(agent);
      const raw = String(rawInput ?? '').trim();
      // Commands for one root are serialized so, for example, an `off` issued
      // while a kickoff steer is still awaiting cannot race the persisted record.
      const execute = () => executeCommand(state, agent, raw);
      const queued = state.commandChain.then(execute, execute);
      state.commandChain = queued.then(() => {}, () => {});
      return await queued;
    } catch (error) {
      const message = errorMessage(error);
      warn(`boost: command failed: ${message}`);
      return { kind: 'error', text: `Boost command failed: ${message}` };
    }
  }

  async function executeCommand(state, agent, raw) {
    try {
      if (!raw) return { kind: 'error', text: USAGE };
      const tokens = raw.split(/\s+/u).filter(Boolean);
      const sub = tokens[0].toLowerCase();

      if (sub === 'help' || sub === '?' || sub === '--help' || sub === '-h') {
        return { kind: 'success', text: USAGE };
      }

      if (sub === 'off') {
        if (tokens.length > 1) return { kind: 'error', text: 'Usage: /boost off' };
        const cancelled = cancelActiveRun(state, 'Boost turned off', agent);
        state.enabled = false;
        const saved = await persist(state);
        return {
          kind: 'success',
          text: `Boost OFF.${stopNoteFrom(cancelled.details)}${saveWarning(saved)}`,
        };
      }

      if (sub === 'status') {
        if (tokens.length > 1) return { kind: 'error', text: 'Usage: /boost status' };
        refreshStates(state);
        const header = `Boost ${state.enabled ? 'ON' : 'OFF'} (DeepCoder=${state.models.DeepCoder ?? 'inherit'}, DeepInvestigator=${state.models.DeepInvestigator ?? 'inherit'})`;
        const body = statusBody(state).split('\n').map((line) => `  ${line}`).join('\n');
        return { kind: 'success', text: `${header}\n${body}` };
      }

      if (sub === 'model') {
        if (tokens.length !== 3) {
          return { kind: 'error', text: 'Usage: /boost model DeepCoder|DeepInvestigator <provider/model>' };
        }
        const role = normalizeRole(tokens[1]);
        if (!role) {
          return {
            kind: 'error',
            text: `Unknown role "${tokens[1]}". Usage: /boost model DeepCoder|DeepInvestigator <provider/model>`,
          };
        }
        const route = parseStrictRoute(tokens[2]);
        if (!route) {
          return {
            kind: 'error',
            text: `Invalid route "${tokens[2]}". Route must be provider/model.\nUsage: /boost model DeepCoder|DeepInvestigator <provider/model>`,
          };
        }
        return await applyModelCommand(state, agent, role, route);
      }

      if (sub === 'on') {
        if (tokens.length === 1) return await enableOnly(state);
        const task = raw.replace(/^on(?:\s+|$)/iu, '').trim();
        return await enableAndKickoff(state, agent, task);
      }

      // Anything else is a task routed to the Owl dispatcher (auto-enable).
      return await enableAndKickoff(state, agent, raw);
    } catch (error) {
      const message = errorMessage(error);
      warn(`boost: command failed: ${message}`);
      return { kind: 'error', text: `Boost command failed: ${message}` };
    }
  }

  // ---------------------------------------------------------------- startup

  const ready = (async () => {
    try {
      if (typeof agentsSvc?.list !== 'function') return;
      const listed = await agentsSvc.list();
      const candidates = Array.isArray(listed) ? listed : [];
      let anyEnabled = false;
      for (const agent of candidates) {
        if (!isRootAgent(agent)) continue;
        const rootId = rootIdOf(ctx, agent);
        if (!rootId) continue;
        const state = await stateForRoot(String(rootId));
        if (state?.enabled) anyEnabled = true;
      }
      if (anyEnabled) {
        try {
          ensureMounted();
        } catch (error) {
          warn(`boost: failed to mount persisted Boost tools/prompt: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      warn(`boost: failed to preload Boost state: ${errorMessage(error)}`);
    }
  })();

  async function disposeAll() {
    if (disposed) return;
    disposed = true;
    try {
      await ready;
    } catch {
      // ready never rejects, defensive only
    }
    const saves = [];
    for (const state of STATES.values()) {
      const cancelled = cancelActiveRun(state, 'Boost manager disposed', null);
      if (cancelled.cancelled) saves.push(persist(state));
    }
    const allChains = Promise.allSettled([
      ...saves,
      ...[...STATES.values()].map((state) => state.persistChain.catch(() => {})),
    ]);
    let cutoff = null;
    try {
      await Promise.race([
        allChains,
        new Promise((resolve) => {
          cutoff = setTimeout(resolve, 2000);
          if (typeof cutoff.unref === 'function') cutoff.unref();
        }),
      ]);
    } finally {
      if (cutoff) clearTimeout(cutoff);
    }
    try {
      if (typeof unmount === 'function') unmount('boost');
    } catch (error) {
      warn(`boost: failed to unmount tools: ${errorMessage(error)}`);
    }
    mounted = false;
  }

  return { toolSpecs, handleCommand, promptTextFor, disposeAll, ready };
}
