/**
 * `dsh-agy-native` — a standard DSH bundle for on-demand orchestration.
 *
 * Startup registers only slash commands, the panel route, and passive root
 * state hooks. Feature tools and prompt guidance are mounted lazily per
 * profile; enabling a feature in one session never exposes it in another.
 *
 * @module dsh-agy-native
 */

import { join } from 'node:path';
import { dshHomeOf, resolveHostModule, safeGet } from './src/host.js';
import { registerBoardRoute } from './src/board-route.js';
import { createSwarmManager } from './src/swarm.js';
import { createTeamworkManager } from './src/teamwork.js';
import { createBoostManager } from './src/boost.js';
import { createOrchestratorManager } from './src/orchestrator.js';
import { createPersistentManager } from './src/persistent.js';
import { createLearnAndWorkflow } from './src/commands.js';

export const name = 'dsh-agy-native';
export const inject = ['commands', 'tools', 'agents', 'subagents', 'systemPrompt'];

export async function apply(ctx) {
  const commands = safeGet(ctx, 'commands');
  const tools = safeGet(ctx, 'tools');
  const systemPrompt = safeGet(ctx, 'systemPrompt');
  const warn = (message, error) => {
    try {
      ctx.logger?.warn?.(`[agy-native] ${message}: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // A logging failure must not take the plugin down.
    }
  };

  let defineTool;
  let createUserMessage;
  try {
    ({ defineTool } = await resolveHostModule(ctx, '@deepseek-ai/dsh-tools'));
  } catch (error) {
    warn('defineTool unavailable', error);
  }
  try {
    ({ createUserMessage } = await resolveHostModule(ctx, '@deepseek-ai/dsh-llm'));
  } catch (error) {
    warn('createUserMessage unavailable', error);
  }

  const home = dshHomeOf(ctx);
  const swarmDir = join(home, 'swarm');
  const nativeDir = join(home, 'agy-native');
  try {
    registerBoardRoute(ctx, swarmDir);
  } catch (error) {
    warn('board route skipped', error);
  }

  // A feature is mounted at most once for the lifetime of this plugin scope.
  // "off" is a per-root state guard inside the managers, not a global unmount:
  // switching sessions must never revoke another session's tools.
  const mounted = new Map();

  function mount(feature, specs, promptFnOrText) {
    if (mounted.has(feature)) return;
    const disposers = [];
    try {
      if (tools && typeof tools.register === 'function') {
        for (const spec of specs ?? []) {
          disposers.push(tools.register(spec));
        }
      }
      let sectionDispose = null;
      if (promptFnOrText && systemPrompt && typeof systemPrompt.section === 'function') {
        sectionDispose = systemPrompt.section({
          name: `agy-native:${feature}`,
          order: 60,
          interpolate: false,
          text: promptFnOrText,
        });
      }
      mounted.set(feature, { disposers, sectionDispose });
    } catch (error) {
      for (const dispose of disposers) {
        try { dispose?.(); } catch { /* roll back best-effort */ }
      }
      throw error;
    }
  }

  function unmount(feature) {
    const entry = mounted.get(feature);
    if (!entry) return;
    mounted.delete(feature);
    for (const dispose of entry.disposers) {
      try { dispose?.(); } catch { /* plugin teardown is best-effort */ }
    }
    try { entry.sectionDispose?.(); } catch { /* ignored */ }
  }

  let swarm;
  let teamwork;
  let boost;
  let orchestrator;
  let persistent;
  let promptCmds;
  try {
    const deps = { defineTool, createUserMessage, mount, unmount };
    swarm = createSwarmManager(ctx, { ...deps, swarmDir });
    teamwork = createTeamworkManager(ctx, { ...deps, stateDir: join(nativeDir, 'teamwork') });
    boost = createBoostManager(ctx, { ...deps, stateDir: join(nativeDir, 'boost') });
    orchestrator = createOrchestratorManager(ctx, { ...deps, stateDir: join(nativeDir, 'orchestrator') });
    persistent = createPersistentManager(ctx, { ...deps, stateDir: join(nativeDir, 'persistent') });
    promptCmds = createLearnAndWorkflow(ctx, deps);
  } catch (error) {
    for (const key of [...mounted.keys()]) unmount(key);
    throw error;
  }

  // Restored roots must be readable before the first prompt/command can use
  // them. A broken state file is reported by the owning manager and treated as
  // a fresh state; it must not abort plugin startup.
  await Promise.allSettled([teamwork.ready, boost.ready, swarm.ready, persistent.ready].filter(Boolean));

  if (commands && typeof commands.register === 'function') {
    const registerCore = (definition) => {
      let dispose;
      try {
        dispose = commands.register(definition);
      } catch (error) {
        // A built-in command with the same name belongs to the host. Keep the
        // remaining commands available instead of failing the whole bundle.
        warn(`command /${definition.name} skipped`, error);
        return () => {};
      }
      return () => {
        try {
          if (typeof dispose === 'function') dispose();
          else if (dispose && typeof dispose.dispose === 'function') dispose.dispose();
        } catch (error) {
          warn(`command /${definition.name} cleanup failed`, error);
        }
      };
    };

    const register = (definition) => {
      try {
        if (typeof ctx.effect === 'function') ctx.effect(() => registerCore(definition));
        else registerCore(definition);
      } catch (error) {
        warn(`command /${definition.name} could not be attached`, error);
      }
    };

    register({
      name: 'swarm',
      description: 'Swarm: coordinated subagents, shared board, channels and optional git worktrees',
      input: { hint: '<task> | status | board | off' },
      handler: (payload) => swarm.handleCommand(payload),
    });
    register({
      name: 'teamwork',
      description: 'Teamwork: blackboard workflow with scoped lanes and one updater at a time',
      input: { hint: '[skip-interview] <task> | status | stage <name> | off' },
      handler: (payload) => teamwork.handleCommand(payload),
    });
    register({
      name: 'boost',
      description: 'Boost: on-demand DeepCoder and DeepInvestigator specialists with persistent follow-up',
      input: { hint: '<task> | on | off | status | model <role> <provider/model>' },
      handler: (payload) => boost.handleCommand(payload),
    });
    register({
      name: 'orchestrator',
      description: 'Orchestrator: planner/executor routing with a read-only planning gate',
      input: { hint: 'on [<planner>] <executor> | off | status | models | config ...' },
      handler: (payload) => orchestrator.handleCommand(payload),
    });
    register({
      name: 'persistent',
      description: 'Persistent: keep working on a long task in this turn with sleep, checkpoints and a finish handshake (protocol-level, not host reasoning effort)',
      input: { hint: '[<task>] | on [<task>] | off | status | renew' },
      handler: (payload) => persistent.handleCommand(payload),
    });

    try {
      const report = promptCmds.registerPromptCommands(commands);
      if (report?.skipped?.length) {
        try {
          ctx.logger?.info?.(`[agy-native] prompt commands skipped: ${report.skipped.map((item) => item.name).join(', ')}`);
        } catch { /* ignore */ }
      }
    } catch (error) {
      warn('prompt commands unavailable', error);
    }
  }

  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    for (const key of [...mounted.keys()]) unmount(key);
    const results = await Promise.allSettled([
      Promise.resolve().then(() => promptCmds.dispose?.()),
      Promise.resolve().then(() => swarm.disposeAll?.()),
      Promise.resolve().then(() => teamwork.disposeAll?.()),
      Promise.resolve().then(() => boost.disposeAll?.()),
      Promise.resolve().then(() => orchestrator.disposeAll?.()),
      Promise.resolve().then(() => persistent.disposeAll?.()),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') warn('cleanup failed', result.reason);
    }
  };
}
