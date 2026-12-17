/**
 * Dual-model Same-Turn Orchestrator (`/orchestrator`) for DSH.
 *
 * Planner (read-only) <-> Executor (workspace edits) with hard tool gates,
 * explicit handoff tools, friction fallback and optional post-mutation review.
 * State is per-root, persisted, and safe when multiple roots share one plugin.
 *
 * @module dsh-agy-native/orchestrator
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  dshHomeOf,
  isRootAgent,
  listRoutesText,
  parseRoute,
  rootIdOf,
  safeGet,
  steerAgent,
} from './host.js';

const PLAN_DENY_TOOLS = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'multi_edit', 'apply_patch',
  'str_replace_editor', 'memory', 'office_render', 'office_convert',
  'office_recalculate', 'create_worktree', 'enter_worktree',
]);

const MUTATING_TOOLS = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'multi_edit', 'apply_patch',
  'str_replace_editor',
]);

const HOT_FILE_EDIT_LIMIT = 4;
const PHASES = new Set(['planning', 'executing', 'reviewing']);

function routeObject(route) {
  if (!route?.provider || !route?.model) return null;
  return {
    provider: String(route.provider),
    model: String(route.model),
    ...(route.reasoningEffort ? { reasoningEffort: String(route.reasoningEffort) } : {}),
  };
}

function sameRoute(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.provider === b.provider && a.model === b.model
    && (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '');
}

function formatRoute(r) {
  return r ? `${r.provider}/${r.model}${r.reasoningEffort ? ` (${r.reasoningEffort})` : ''}` : '(current)';
}

export function createOrchestratorManager(ctx, options = {}) {
  const {
    defineTool,
    createUserMessage,
    mount,
    stateDir,
    logger = ctx?.logger,
  } = options;
  const tools = safeGet(ctx, 'tools');
  const agentsSvc = safeGet(ctx, 'agents');
  const baseDir = stateDir ?? join(dshHomeOf(ctx), 'agy-native', 'orchestrator');

  /** @type {Map<string, object>} */
  const STATES = new Map();
  const loading = new Map();
  const saves = new Map();
  const disposers = [];
  let toolSpecs = [];

  function fileOf(rootId) {
    const hash = createHash('sha256').update(String(rootId)).digest('hex').slice(0, 32);
    return join(baseDir, `orchestrator-${hash}.json`);
  }

  function warn(...args) {
    try { logger?.warn?.(...args); } catch { /* logging must never break the loop */ }
  }

  function currentModel(agent) {
    try {
      const sel = agent?.model?.current?.();
      return routeObject(sel);
    } catch {
      return null;
    }
  }

  function makeState(id, agent) {
    return {
      rootId: id,
      agent: agent ?? null,
      active: false,
      loaded: false,
      phase: 'planning',
      planner: null,
      executor: null,
      autoReview: true,
      frictionThreshold: 3,
      consecutiveFailures: 0,
      mutationsInPhase: 0,
      fileEdits: new Map(),
      replanTriggers: [],
      handoffs: 0,
      lastError: '',
    };
  }

  function getOrCreate(agent) {
    const id = rootIdOf(ctx, agent);
    let s = STATES.get(id);
    if (!s) {
      s = makeState(id, agent);
      STATES.set(id, s);
    } else if (agent && isRootAgent(agent)) {
      s.agent = agent;
    }
    return s;
  }

  function applySaved(s, saved) {
    if (!saved || typeof saved !== 'object') return;
    const planner = routeObject(parseRoute(saved.planner));
    const executor = routeObject(parseRoute(saved.executor));
    if (planner) s.planner = planner;
    if (executor) s.executor = executor;
    s.phase = PHASES.has(saved.phase) ? saved.phase : 'planning';
    s.autoReview = saved.autoReview !== false;
    const threshold = Number(saved.frictionThreshold);
    if (Number.isFinite(threshold)) s.frictionThreshold = Math.max(1, Math.min(Math.trunc(threshold), 10));
    s.handoffs = Number.isFinite(Number(saved.handoffs)) ? Math.max(0, Math.trunc(Number(saved.handoffs))) : 0;
    s.lastError = typeof saved.lastError === 'string' ? saved.lastError : '';
    // Active mode is meaningful only with two distinct configured routes.
    s.active = Boolean(saved.active && s.planner && s.executor && !sameRoute(s.planner, s.executor));
  }

  function snapshotOf(s) {
    return {
      version: 1,
      active: Boolean(s.active),
      phase: s.phase,
      planner: s.planner,
      executor: s.executor,
      autoReview: Boolean(s.autoReview),
      frictionThreshold: s.frictionThreshold,
      handoffs: s.handoffs,
      lastError: s.lastError || '',
      updatedAt: new Date().toISOString(),
    };
  }

  function persist(s) {
    if (!s?.rootId) return Promise.resolve();
    const snapshot = snapshotOf(s);
    const prev = saves.get(s.rootId) ?? Promise.resolve();
    const job = prev.catch(() => {}).then(async () => {
      await mkdir(baseDir, { recursive: true });
      const file = fileOf(s.rootId);
      const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
      const data = JSON.stringify(snapshot, null, 2);
      try {
        await writeFile(tmp, data, 'utf8');
        await rename(tmp, file);
      } catch (error) {
        await unlink(tmp).catch(() => {});
        // Windows may transiently refuse rename over an existing file. The
        // per-root queue still keeps writers ordered in that fallback.
        await writeFile(file, data, 'utf8');
      }
    }).catch((error) => {
      s.lastError = `persist: ${error instanceof Error ? error.message : String(error)}`;
      warn('[agy-native/orchestrator] persist failed:', error);
    });
    saves.set(s.rootId, job);
    return job;
  }

  function selectRoute(s, route) {
    if (!route) return false;
    try {
      const target = routeObject(route);
      if (!target) return false;
      if (sameRoute(currentModel(s.agent), target)) return true;
      if (typeof s.agent?.model?.select !== 'function') return false;
      s.agent.model.select(target);
      return true;
    } catch (error) {
      s.lastError = `select model: ${error instanceof Error ? error.message : String(error)}`;
      warn('[agy-native/orchestrator] model select failed:', error);
      return false;
    }
  }

  function guardDecision(s, toolName) {
    if (!s?.active) return null;
    if (toolName === 'run_code') return null; // PTC nested calls are checked individually
    if (s.phase === 'planning' || s.phase === 'reviewing') {
      if (PLAN_DENY_TOOLS.has(toolName)) {
        return `Plan mode is on (${s.phase}), and ${toolName} changes the workspace. Finish planning/review and call orchestrator_handoff_to_executor.`;
      }
      if (toolName === 'orchestrator_request_replan') {
        return 'orchestrator_request_replan is only available in the executing phase.';
      }
    } else if (s.phase === 'executing') {
      if (toolName === 'orchestrator_handoff_to_executor') {
        return 'orchestrator_handoff_to_executor is only available in planning/reviewing phase.';
      }
    }
    return null;
  }

  function makeNotice(text, summary = 'orchestrator') {
    if (typeof createUserMessage !== 'function') return null;
    try {
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'agy-native', form: 'notice', summary: String(summary).slice(0, 120) },
      });
    } catch {
      return null;
    }
  }

  function withNotice(decision, noticeText, agent) {
    const base = decision ?? { kind: 'accept' };
    const notice = makeNotice(noticeText);
    if (notice) {
      return { ...base, additionalContexts: [...(base.additionalContexts ?? []), notice] };
    }
    // Last-resort channel when no message factory is available: steer a fresh
    // step so the model still receives the friction notice.
    steerAgent(createUserMessage, agent, noticeText, 'orchestrator');
    return base;
  }

  function addDisposer(d) {
    if (typeof d === 'function') disposers.push(d);
  }

  // ── direct/mounted tool registration ────────────────────────────────────
  function buildTools() {
    if (!tools || typeof tools.register !== 'function' || typeof defineTool !== 'function') return [];
    const output = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] };
    const specs = [];
    specs.push(defineTool({
      name: 'orchestrator_handoff_to_executor',
      description: 'End read-only planning/reviewing and switch to the execution model with the complete plan.',
      parameters: {
        plan: { type: 'string', required: true, description: 'Ordered plan naming files, symbols, edits, and verification commands.' },
        replan_triggers: { type: 'array', items: { type: 'string' }, description: 'Conditions that require handing back to Planner.' },
      },
      output,
      async execute(args, exec) {
        const agent = exec?.agent;
        if (!isRootAgent(agent)) throw new Error('orchestrator_handoff_to_executor is only available to the root agent.');
        const s = await ensureState(agent);
        if (!s.active) throw new Error('Orchestrator is off.');
        if (s.phase === 'executing') throw new Error('Already in executing phase.');
        const plan = String(args?.plan ?? '').trim();
        if (!plan) throw new Error('plan must be non-empty.');
        if (!s.planner) s.planner = currentModel(agent);
        if (s.executor && !selectRoute(s, s.executor)) {
          throw new Error(`Failed to select executor ${formatRoute(s.executor)}.`);
        }
        s.phase = 'executing';
        s.consecutiveFailures = 0;
        s.mutationsInPhase = 0;
        s.fileEdits.clear();
        s.replanTriggers = Array.isArray(args?.replan_triggers)
          ? args.replan_triggers.map((x) => String(x)).filter(Boolean).slice(0, 20)
          : [];
        s.handoffs += 1;
        await persist(s);
        return `[plan mode off] Switched to Executor (${formatRoute(s.executor)}). Execute the plan above; call orchestrator_request_replan if blocked or triggers hit.`;
      },
    }));
    specs.push(defineTool({
      name: 'orchestrator_request_replan',
      description: 'Hand control from Executor back to Planner when blocked, verification fails twice, or a replan trigger fires.',
      parameters: {
        reason: { type: 'string', required: true, description: 'What failed, what was verified, and what decision is needed.' },
      },
      output,
      async execute(args, exec) {
        const agent = exec?.agent;
        if (!isRootAgent(agent)) throw new Error('orchestrator_request_replan is only available to the root agent.');
        const s = await ensureState(agent);
        if (!s.active) throw new Error('Orchestrator is off.');
        if (s.phase !== 'executing') throw new Error('Only callable in executing phase.');
        const reason = String(args?.reason ?? '').trim();
        if (!reason) throw new Error('reason must be non-empty.');
        if (s.planner && !selectRoute(s, s.planner)) {
          throw new Error(`Failed to select planner ${formatRoute(s.planner)}.`);
        }
        s.phase = 'planning';
        s.consecutiveFailures = 0;
        s.mutationsInPhase = 0;
        s.handoffs += 1;
        await persist(s);
        return `[plan mode on] Switched back to Planner (${formatRoute(s.planner)}).\n<report>\n${reason}\n</report>`;
      },
    }));
    return specs;
  }

  function promptTextFor(context) {
    const agent = context?.agent;
    if (!agent || !isRootAgent(agent)) return '';
    const s = STATES.get(rootIdOf(ctx, agent));
    if (!s?.active) return '';
    if (s.phase === 'executing') {
      return [
        `<orchestrator_mode phase="executing" planner="${formatRoute(s.planner)}" executor="${formatRoute(s.executor)}">`,
        'You are the **execution model**. Follow the latest `orchestrator_handoff_to_executor` plan verbatim.',
        'If blocked, verification fails twice, or a replan trigger appears, call `orchestrator_request_replan`.',
        '</orchestrator_mode>',
      ].join('\n');
    }
    return [
      `<orchestrator_mode phase="${s.phase}" planner="${formatRoute(s.planner)}" executor="${formatRoute(s.executor)}">`,
      `You are the **planning model** (${s.phase}, read-only). Workspace edits are blocked by gate.`,
      'Investigate read-only, decide design & verification steps, then call `orchestrator_handoff_to_executor`.',
      '</orchestrator_mode>',
    ].join('\n');
  }

  async function ensureState(agent) {
    const s = getOrCreate(agent);
    if (s.loaded || !isRootAgent(agent)) return s;
    let pending = loading.get(s.rootId);
    if (!pending) {
      pending = (async () => {
        try {
          const saved = JSON.parse(await readFile(fileOf(s.rootId), 'utf8'));
          applySaved(s, saved);
        } catch (error) {
          if (error?.code !== 'ENOENT') warn('[agy-native/orchestrator] load failed:', error);
        }
        s.loaded = true;
        if (s.active) {
          try { mount?.('orchestrator', toolSpecs, promptTextFor); } catch (error) { warn('mount failed', error); }
        }
      })().finally(() => loading.delete(s.rootId));
      loading.set(s.rootId, pending);
    }
    await pending;
    return s;
  }

  // ── host-level listeners (registered once per plugin, all roots) ────────
  const listen = (name, fn) => {
    if (typeof ctx.on !== 'function') return;
    try {
      const d = ctx.on(name, fn);
      if (typeof d === 'function') addDisposer(d);
    } catch (error) {
      warn(`listen ${name} failed:`, error);
    }
  };

  listen('agent/pre-step', async (payload, next) => {
    const decision = await next();
    const agent = payload?.agent;
    if (!agent || !isRootAgent(agent) || payload?.signal?.aborted) return decision;
    try {
      const s = await ensureState(agent);
      if (s.active) {
        const target = s.phase === 'executing' ? s.executor : s.planner;
        // A selection recorded during the preceding tool/turn boundary should
        // already be in effect. This is a safety net for restored or externally
        // modified sessions; select() takes effect from the following step.
        if (target && !sameRoute(currentModel(agent), target)) {
          selectRoute(s, target);
        }
      }
    } catch (error) {
      warn('[agy-native/orchestrator] pre-step failed:', error);
    }
    return decision;
  });

  listen('agent/turn-stopping', async (payload) => {
    const agent = payload?.agent;
    if (!agent || !isRootAgent(agent) || payload?.signal?.aborted) return;
    try {
      const s = await ensureState(agent);
      if (!s?.active) return;
      if (s.phase === 'executing' && s.mutationsInPhase > 0 && s.autoReview) {
        if (!selectRoute(s, s.planner)) return;
        s.phase = 'reviewing';
        s.mutationsInPhase = 0;
        await persist(s);
        const ok = steerAgent(
          createUserMessage,
          agent,
          `[orchestrator review] Execution finished (${formatRoute(s.executor)}). Review diffs/checks read-only as Planner (${formatRoute(s.planner)}), then conclude or call orchestrator_handoff_to_executor for fixes.`,
          '/orchestrator review',
        );
        if (!ok) {
          // The turn is closing without a review step; keep state honest so a
          // later turn does not think it is still in review.
          s.phase = 'executing';
          selectRoute(s, s.executor);
          await persist(s);
        }
      } else if (s.phase === 'reviewing') {
        s.phase = 'planning';
        s.fileEdits.clear();
        await persist(s);
      }
    } catch (error) {
      warn('[agy-native/orchestrator] turn-stopping failed:', error);
    }
  });

  listen('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    const agent = exec?.agent;
    if (!agent || !isRootAgent(agent)) return decision;
    try {
      const s = await ensureState(agent);
      if (!s?.active || s.phase !== 'executing') return decision;

      const execArgs = exec?.arguments ?? exec?.args ?? {};
      const name = exec?.name ?? exec?.tool?.name ?? '';
      const failed = Boolean(result?.isError || decision?.kind === 'block');
      s.consecutiveFailures = failed ? s.consecutiveFailures + 1 : 0;
      let notice = null;

      if (!failed && MUTATING_TOOLS.has(name)) {
        s.mutationsInPhase += 1;
        const filePath = String(execArgs.Path ?? execArgs.path ?? execArgs.file_path ?? execArgs.file ?? '');
        if (filePath) {
          const count = (s.fileEdits.get(filePath) ?? 0) + 1;
          s.fileEdits.set(filePath, count);
          if (count >= HOT_FILE_EDIT_LIMIT) {
            if (selectRoute(s, s.planner)) {
              s.phase = 'planning';
              s.consecutiveFailures = 0;
              notice = `[orchestrator friction] File ${filePath} edited ${count} times without converging. Handed back to Planner (${formatRoute(s.planner)}).`;
            }
          }
        }
      }

      if (!notice && s.phase === 'executing' && s.consecutiveFailures >= s.frictionThreshold) {
        if (selectRoute(s, s.planner)) {
          s.phase = 'planning';
          s.consecutiveFailures = 0;
          notice = `[orchestrator friction] ${s.frictionThreshold} consecutive failures in executing phase. Handed back to Planner (${formatRoute(s.planner)}).`;
        } else {
          s.consecutiveFailures = 0;
        }
      }

      if (notice) {
        await persist(s);
        return withNotice(decision, notice, agent);
      }
      return decision;
    } catch (error) {
      warn('[agy-native/orchestrator] post-execute failed:', error);
      return decision;
    }
  });

  if (tools && typeof tools.guard === 'function') {
    try {
      const d = tools.guard((exec) => {
        if (!exec?.agent || !isRootAgent(exec.agent)) return undefined;
        const s = STATES.get(rootIdOf(ctx, exec.agent));
        return guardDecision(s, exec?.name ?? exec?.tool?.name) ?? undefined;
      });
      addDisposer(d);
    } catch (error) {
      warn('tools.guard registration failed:', error);
    }
  }

  async function pickFallbackExecutor(planner) {
    const llm = safeGet(ctx, 'llm');
    if (!llm || typeof llm.listProviders !== 'function') return null;
    try {
      let providers = await llm.listProviders();
      if (!Array.isArray(providers)) providers = providers?.providers ?? providers?.items ?? [];
      for (const p of providers ?? []) {
        const pid = typeof p === 'string' ? p : p?.id;
        if (!pid) continue;
        let models = typeof llm.listModels === 'function' ? await llm.listModels(pid) : p?.models ?? [];
        if (!Array.isArray(models)) models = models?.models ?? models?.items ?? [];
        for (const m of models ?? []) {
          const mid = typeof m === 'string' ? m : m?.id ?? m?.name;
          if (!mid) continue;
          const candidate = { provider: pid, model: mid };
          if (!sameRoute(planner, candidate)) return candidate;
        }
      }
    } catch (error) {
      warn('[agy-native/orchestrator] fallback model lookup failed:', error);
    }
    return null;
  }

  function statusText(s) {
    return [
      `Orchestrator ${s.active ? 'ON' : 'OFF'} · phase=${s.phase}`,
      `Planner: ${formatRoute(s.planner)} | Executor: ${formatRoute(s.executor)} | handoffs=${s.handoffs}`,
      `autoReview=${s.autoReview} | friction=${s.frictionThreshold}${s.lastError ? ` | lastError=${s.lastError}` : ''}`,
    ].join('\n');
  }

  async function handleCommand({ agent, rawInput } = {}) {
    if (!agent) return { kind: 'error', text: 'orchestrator: missing agent.' };
    if (!isRootAgent(agent)) return { kind: 'error', text: 'Orchestrator commands are only available to the root agent.' };
    const s = await ensureState(agent);
    const raw = String(rawInput ?? '').trim();
    const tokens = raw.split(/\s+/u).filter(Boolean);
    const sub = (tokens[0] ?? '').toLowerCase();

    if (sub === 'models') {
      return { kind: 'success', text: await listRoutesText(ctx) };
    }

    if (sub === 'off') {
      s.active = false;
      s.phase = 'planning';
      s.consecutiveFailures = 0;
      s.mutationsInPhase = 0;
      s.fileEdits.clear();
      if (s.planner) selectRoute(s, s.planner);
      await persist(s);
      return { kind: 'success', text: `Orchestrator OFF. Restored ${formatRoute(s.planner)}.` };
    }

    if (sub === 'config') {
      const k = (tokens[1] ?? '').toLowerCase();
      const v = (tokens[2] ?? '').toLowerCase();
      if (k === 'auto-review') {
        if (v !== 'on' && v !== 'off') return { kind: 'error', text: 'Usage: /orchestrator config auto-review on|off' };
        s.autoReview = v === 'on';
        await persist(s);
        return { kind: 'success', text: `auto-review=${s.autoReview}` };
      }
      if (k === 'friction') {
        const n = Number.parseInt(v, 10);
        if (!Number.isFinite(n)) return { kind: 'error', text: 'Usage: /orchestrator config friction <1-10>' };
        s.frictionThreshold = Math.max(1, Math.min(n, 10));
        await persist(s);
        return { kind: 'success', text: `frictionThreshold=${s.frictionThreshold}` };
      }
      return { kind: 'error', text: 'Usage: /orchestrator config auto-review on|off | friction <1-10>' };
    }

    if (sub === 'phase') {
      const phase = (tokens[1] ?? '').toLowerCase();
      if (!PHASES.has(phase)) return { kind: 'error', text: 'Usage: /orchestrator phase planning|executing|reviewing' };
      if (!s.active) return { kind: 'error', text: 'Orchestrator is off.' };
      const target = phase === 'executing' ? s.executor : s.planner;
      if (target && !selectRoute(s, target)) return { kind: 'error', text: `Failed to select ${formatRoute(target)}.` };
      s.phase = phase;
      s.consecutiveFailures = 0;
      s.mutationsInPhase = 0;
      if (phase !== 'executing') s.fileEdits.clear();
      await persist(s);
      return { kind: 'success', text: `Phase=${s.phase} (${formatRoute(target)})` };
    }

    if (sub === 'status') {
      return { kind: 'success', text: statusText(s) };
    }

    // Bare `/orchestrator`, `/orchestrator on [<planner>] [<executor>]`, or `/orchestrator <executor>`.
    const offset = sub === 'on' ? 1 : 0;
    const rest = tokens.slice(offset);
    if (tokens[0] && sub !== 'on') {
      // Any non-command token must be a route; otherwise show usage.
      if (!parseRoute(rest[0])) {
        return { kind: 'error', text: 'Usage: /orchestrator [on] [<plannerProvider/model>] [<executorProvider/model>] | status | models | off | phase | config' };
      }
    }
    if (rest.length > 2) {
      return { kind: 'error', text: 'Usage: /orchestrator [on] [<plannerProvider/model>] [<executorProvider/model>]' };
    }
    const r1 = rest[0] ? routeObject(parseRoute(rest[0])) : null;
    const r2 = rest[1] ? routeObject(parseRoute(rest[1])) : null;
    if (rest[0] && !r1) return { kind: 'error', text: `Invalid route: ${rest[0]}. Use provider/model.` };
    if (rest[1] && !r2) return { kind: 'error', text: `Invalid route: ${rest[1]}. Use provider/model.` };

    if (sub === 'on' && rest.length === 0 && s.active) {
      return { kind: 'success', text: statusText(s) };
    }

    // Validate every candidate route before touching live state: a rejected
    // `/orchestrator on` must not poison a later, valid command.
    let nextPlanner = s.planner;
    let nextExecutor = s.executor;
    if (rest.length === 0) {
      if (!s.active) nextPlanner = currentModel(agent) ?? nextPlanner;
    } else if (r2) {
      nextPlanner = r1;
      nextExecutor = r2;
    } else if (r1) {
      // One route names the executor; keep an already stored planner when this
      // root is switching executor mid-session, otherwise use the current model.
      const current = currentModel(agent);
      nextExecutor = r1;
      if (!s.active || sameRoute(nextPlanner, nextExecutor)) {
        nextPlanner = current && !sameRoute(current, nextExecutor) ? current : nextPlanner;
      }
    }

    if (!nextPlanner) nextPlanner = currentModel(agent);
    if (!nextExecutor) nextExecutor = await pickFallbackExecutor(nextPlanner);
    if (!nextPlanner || !nextExecutor) {
      return { kind: 'error', text: 'Orchestrator needs both a Planner and an Executor model. Usage: /orchestrator on <plannerProvider/model> <executorProvider/model>.' };
    }
    if (sameRoute(nextPlanner, nextExecutor)) {
      return { kind: 'error', text: `Planner and Executor cannot be identical (${formatRoute(nextExecutor)}).` };
    }
    if (!selectRoute(s, nextPlanner)) {
      return { kind: 'error', text: `Failed to select Planner ${formatRoute(nextPlanner)}.` };
    }
    s.planner = nextPlanner;
    s.executor = nextExecutor;
    s.active = true;
    s.phase = 'planning';
    s.consecutiveFailures = 0;
    s.mutationsInPhase = 0;
    s.fileEdits.clear();
    s.lastError = '';
    await persist(s);
    try { mount?.('orchestrator', toolSpecs, promptTextFor); } catch (error) { warn('mount failed', error); }
    return {
      kind: 'success',
      text: `Orchestrator ON · Planner=${formatRoute(s.planner)} · Executor=${formatRoute(s.executor)} · autoReview=${s.autoReview}`,
    };
  }

  toolSpecs = buildTools();

  // Restore existing root agents (plugin reload while a session is alive).
  if (agentsSvc && typeof agentsSvc.list === 'function') {
    Promise.resolve().then(async () => {
      try {
        let list = agentsSvc.list();
        if (!Array.isArray(list)) list = [];
        for (const a of list) {
          if (a && isRootAgent(a)) await ensureState(a);
        }
      } catch (error) {
        warn('[agy-native/orchestrator] restore scan failed:', error);
      }
    }).catch(() => {});
  }
  if (typeof ctx.on === 'function') {
    listen('agent/created', async (payload) => {
      const agent = payload?.agent ?? payload;
      if (!agent || !isRootAgent(agent)) return;
      try { await ensureState(agent); } catch (error) { warn('agent restore failed:', error); }
    });
  }

  async function disposeAll() {
    for (const d of disposers.splice(0)) {
      try { d(); } catch { /* ignore */ }
    }
    await Promise.allSettled([...saves.values()]);
  }

  return {
    toolSpecs,
    handleCommand,
    promptTextFor,
    guardDecision,
    getState: getOrCreate,
    ensureState,
    disposeAll,
  };
}
