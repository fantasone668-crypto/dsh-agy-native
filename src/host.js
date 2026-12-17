/**
 * Shared DSH host seams, subagent spawning (`spawn` / `fork`),
 * worktree isolation, and safe agent messaging helpers.
 *
 * @module dsh-agy-native/host
 */

import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Safely read a service or property from a Cordis context/object. */
export function safeGet(target, key) {
  if (!target) return undefined;
  if (typeof target.get === 'function') {
    try {
      const value = target.get(key);
      if (value !== undefined) return value;
    } catch {
      // fall through
    }
  }
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

/** Resolve a DSH internal module using the host loader graph first. */
export async function resolveHostModule(ctx, specifier) {
  const attempts = [];
  const root = safeGet(ctx, 'root');
  const loader = safeGet(ctx, 'loader') ?? safeGet(root, 'loader');
  if (typeof loader?.import === 'function') {
    try {
      return await loader.import(specifier);
    } catch (error) {
      attempts.push(`loader: ${String(error)}`);
    }
  }

  const baseUrl =
    safeGet(ctx, 'baseUrl') ?? safeGet(safeGet(loader, 'ctx'), 'baseUrl') ?? safeGet(root, 'baseUrl');
  if (typeof baseUrl === 'string') {
    try {
      const { createRequire } = await import('node:module');
      const { pathToFileURL } = await import('node:url');
      const resolved = createRequire(baseUrl).resolve(specifier);
      return await import(pathToFileURL(resolved).href);
    } catch (error) {
      attempts.push(`baseUrl: ${String(error)}`);
    }
  }

  const bases = [];
  try {
    if (typeof import.meta?.url === 'string') bases.push(import.meta.url);
  } catch {
    // ignore
  }
  if (typeof process?.execPath === 'string') {
    bases.push(join(process.execPath, '..', 'resources', 'app.asar', 'dsh', 'package.json'));
    bases.push(join(process.execPath, '..', 'resources', 'app.asar', 'package.json'));
  }
  for (const base of bases) {
    try {
      const { createRequire } = await import('node:module');
      const { pathToFileURL } = await import('node:url');
      const resolved = createRequire(base).resolve(specifier);
      return await import(pathToFileURL(resolved).href);
    } catch (error) {
      attempts.push(`install: ${String(error)}`);
    }
  }

  try {
    return await import(specifier);
  } catch (error) {
    attempts.push(`bare: ${String(error)}`);
  }

  throw new Error(`failed to load ${specifier}: ${attempts.join(' | ')}`);
}

export function dshHomeOf(ctx) {
  const homePaths = safeGet(ctx, 'homePaths');
  return homePaths?.dshHome ?? homePaths?.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
}

export function agentIdOf(agent) {
  return agent?.session?.id ?? agent?.id ?? '';
}

export function isRootAgent(agent) {
  return agent !== undefined && agent?.session?.header?.origin !== 'subagent';
}

export function rootAgentOf(ctx, agent) {
  const subagents = safeGet(ctx, 'subagents');
  try {
    if (typeof subagents?.rootOf === 'function') {
      const root = subagents.rootOf(agent);
      if (root) return root;
    }
  } catch {
    // fall through
  }
  return agent;
}

export function rootIdOf(ctx, agent) {
  const root = rootAgentOf(ctx, agent);
  return agentIdOf(root) || agentIdOf(agent);
}

export function workspaceOf(ctx, agent) {
  const wd = safeGet(ctx, 'workingDirectory');
  // Current DSH (0.3.x): get(session), not get(agent). Keep the legacy/mock
  // forms as fallbacks but never let a bad call hide a real session cwd.
  const probes = [
    () => wd?.get?.(agent?.session),
    () => wd?.get?.(agent),
    () => wd?.current?.(),
    () => agent?.session?.header?.cwd,
    () => agent?.cwd,
  ];
  for (const probe of probes) {
    try {
      const dir = probe();
      if (typeof dir === 'string' && dir) return dir;
    } catch {
      // try the next compatible shape
    }
  }
  return process.cwd();
}

export function slug(text, max = 40) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, max) || 'task';
}

/** Parse @name, @all, and @#channel mentions from board text. */
export function parseMentions(text) {
  const mentions = new Set();
  const channels = new Set();
  let all = false;

  const chRe = /(^|[^a-z0-9_-])@#([a-z0-9][a-z0-9_-]*)/giu;
  let m;
  while ((m = chRe.exec(text)) !== null) {
    const ch = m[2].toLowerCase();
    if (ch === 'main') all = true;
    else channels.add(ch);
  }

  const userRe = /(^|[^a-z0-9_-])@([a-z0-9][a-z0-9_-]*)/giu;
  while ((m = userRe.exec(text)) !== null) {
    const name = m[2].toLowerCase();
    if (name === 'all') all = true;
    else mentions.add(name);
  }
  return { mentions: [...mentions], channels: [...channels], all };
}

/**
 * Parse `provider/model` or `provider:model` route strings into an object.
 * Returns null when empty or malformed.
 */
export function parseRoute(spec) {
  if (!spec) return null;
  if (typeof spec === 'object' && spec.provider && spec.model) {
    return {
      provider: String(spec.provider),
      model: String(spec.model),
      ...(spec.reasoningEffort ? { reasoningEffort: String(spec.reasoningEffort) } : {}),
    };
  }
  const raw = String(spec).trim();
  if (!raw) return null;
  const slash = raw.indexOf('/');
  const colon = raw.indexOf(':');
  const sep = slash > 0 ? slash : colon;
  if (sep <= 0 || sep >= raw.length - 1) return null;
  return {
    provider: raw.slice(0, sep).trim(),
    model: raw.slice(sep + 1).trim(),
  };
}

export async function listRoutesText(ctx) {
  const llm = safeGet(ctx, 'llm');
  if (typeof llm?.listProviders !== 'function') return 'Model listing is unavailable.';
  const out = [];
  let providers;
  try {
    providers = await llm.listProviders();
  } catch (error) {
    return `Model listing failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  // 0.3.x returns the provider list (and possibly a thenable). Accept both the
  // old array shape and wrapped catalogue shapes without depending on one build.
  if (!Array.isArray(providers)) providers = providers?.providers ?? providers?.items ?? [];
  for (const raw of providers) {
    const provider = typeof raw === 'string' ? { id: raw } : raw;
    if (!provider?.id) continue;
    let models = [];
    try {
      models = (await llm.listModels?.(provider.id)) ?? [];
    } catch {
      models = [];
    }
    if (!Array.isArray(models)) models = models?.models ?? models?.items ?? [];
    const labels = models.map((m) => `${provider.id}/${typeof m === 'string' ? m : (m.id ?? m.name ?? '?')}`);
    out.push(`${provider.id}: ${labels.join(', ') || '(none)'}`);
  }
  return out.join('\n') || '(no providers)';
}

/** A safe runtime child name; the host accepts 1–32 lowercase chars after a letter. */
export function childNameOf(text, suffix = '') {
  let name = String(text ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(name)) name = `a-${name}`;
  name = name.slice(0, Math.max(1, 32 - suffix.length)).replace(/-+$/g, '');
  return `${name || 'a'}${suffix}`.slice(0, 32);
}

/**
 * Steer a message into a live Agent.
 *
 * Internal automation (worker reports, review reminders) uses an
 * `agy-native` notice. Messages caused by an explicit user slash command
 * must pass `{ asUser: true }`: DSH models reliably act on a real user
 * instruction, while a notice can be mistaken for background context.
 */
export function steerAgent(createUserMessage, agent, text, tag = 'agy-native', options = {}) {
  if (typeof agent?.steer !== 'function' || typeof createUserMessage !== 'function') return false;
  try {
    agent.steer(
      createUserMessage({
        content: [{ type: 'text', text }],
        source: options?.asUser === true
          ? { kind: 'user' }
          : { kind: 'agy-native', form: 'notice', summary: tag.slice(0, 120) },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn a continuable child agent using `spawn` or `fork` provider.
 * When `fork` is true, tries `provider: 'fork'` and falls back to `'spawn'`
 * if the fork provider is not installed in the active profile.
 */
export async function spawnChild(ctx, spec) {
  const subagents = safeGet(ctx, 'subagents');
  if (!subagents || typeof subagents.startActivation !== 'function') {
    throw new Error('ctx.subagents is unavailable in this profile');
  }
  if (!spec?.parent) throw new Error('spawnChild requires the live parent agent');
  if (!spec?.text || !String(spec.text).trim()) throw new Error('spawnChild requires a non-empty task');
  const maxDepth = typeof subagents.resolveMaxDepth === 'function'
    ? subagents.resolveMaxDepth(undefined)
    : undefined;
  const route = parseRoute(spec.model);
  const signal = spec.signal ?? new AbortController().signal;
  const activationSpec = {
    provider: spec.fork ? 'fork' : 'spawn',
    label: spec.label || spec.name || 'agy worker',
    ...(spec.runtimeName ? { name: childNameOf(spec.runtimeName) } : {}),
    prompt: [{ type: 'text', text: spec.text }],
    parent: spec.parent,
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    ...(route ? { agentOptions: route } : spec.agentOptions ? { agentOptions: spec.agentOptions } : {}),
    signal,
    delivery: 'parent',
  };

  const providers = spec.fork ? ['fork', 'spawn'] : ['spawn'];
  let lastError;
  for (const provider of providers) {
    try {
      return await subagents.startActivation({ ...activationSpec, provider });
    } catch (error) {
      lastError = error;
      if (!spec.fork || provider === 'spawn') throw error;
      // Only a genuinely absent fork provider justifies the spawn fallback.
      // Capacity / authorization failures must not be retried as a second spawn.
      const text = String(error?.message ?? error);
      if (!/provider|fork|not installed|unknown/i.test(text)) throw error;
    }
  }
  throw lastError;
}

/**
 * Send a continuation message to a subagent using its exact direct parent agent.
 */
export async function wakeSubagent(ctx, parentAgent, childSessionId, text, signal) {
  const subagents = safeGet(ctx, 'subagents');
  if (!subagents || typeof subagents.sendMessage !== 'function' || !parentAgent || !childSessionId) {
    return false;
  }
  try {
    const safeSignal = signal ?? new AbortController().signal;
    await subagents.sendMessage(parentAgent, childSessionId, [{ type: 'text', text }], { signal: safeSignal });
    return true;
  } catch {
    return false;
  }
}

/** Stop further work for one child using the root's live ancestry authority. */
export function stopChild(ctx, parentAgent, childSessionId) {
  const subagents = safeGet(ctx, 'subagents');
  if (!subagents || typeof subagents.interrupt !== 'function' || !parentAgent || !childSessionId) return false;
  try {
    const liveRoot = safeGet(ctx, 'agents')?.get?.(agentIdOf(parentAgent)) ?? parentAgent;
    subagents.interrupt(childSessionId, { kind: 'ancestor', agent: liveRoot });
    return true;
  } catch {
    return false;
  }
}

/** Record a new model route for a continuable child (does not replace its conversation). */
export async function selectChildModel(ctx, parentAgent, childSessionId, selection, signal) {
  const subagents = safeGet(ctx, 'subagents');
  if (!subagents || typeof subagents.selectModel !== 'function' || !parentAgent || !childSessionId) {
    throw new Error('subagent model selection is unavailable');
  }
  return subagents.selectModel(
    childSessionId,
    selection,
    { kind: 'ancestor', agent: parentAgent },
    signal ?? new AbortController().signal,
  );
}

/**
 * Create an isolated git worktree under `<repoRoot>/.agents/worktrees/<name>`
 * when `workspace` is `"share"` or `"branch"`.
 */
export async function createIsolatedWorkspace(ctx, parentAgent, name, mode, signal) {
  if (!mode || mode === 'inherit') return null;
  const safeName = `agy-${slug(name, 24)}-${Date.now().toString(36)}`;
  const cwd = workspaceOf(ctx, parentAgent);
  const { stdout: topRaw } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd });
  const repoRoot = topRaw.trim();
  const baseRoot = resolve(repoRoot, '.agents', 'worktrees');
  const targetPath = resolve(baseRoot, safeName);
  const rel = relative(baseRoot, targetPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`unsafe worktree path: ${targetPath}`);
  }
  await mkdir(baseRoot, { recursive: true });
  const { stdout: headRaw } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
  const baseHead = headRaw.trim();
  if (mode === 'branch') {
    await execFileAsync('git', ['worktree', 'add', '-b', safeName, targetPath, 'HEAD'], { cwd: repoRoot });
    return { mode, path: targetPath, branch: safeName, repoRoot, baseHead, managedByHost: false };
  }
  await execFileAsync('git', ['worktree', 'add', '--detach', targetPath, 'HEAD'], { cwd: repoRoot });
  return { mode, path: targetPath, branch: null, repoRoot, baseHead, managedByHost: false };
}

/**
 * Remove an isolated worktree only when it is safe: no uncommitted or
 * untracked changes and no commits created on top of its starting HEAD.
 * Returns a structured outcome; callers must not report a kept workspace as
 * cleaned up. Named branches are intentionally preserved (their commits may
 * be the only copy of the worker's result).
 */
export async function removeIsolatedWorkspace(ws, { force = false } = {}) {
  if (!ws?.path || !ws?.repoRoot) return { removed: false, kept: false, reason: 'not-managed' };
  let dirty = '';
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: ws.path });
    dirty = stdout.trim();
  } catch (error) {
    return { removed: false, kept: true, reason: `cannot inspect worktree: ${String(error?.message ?? error)}`, path: ws.path };
  }
  if (dirty && !force) {
    return { removed: false, kept: true, reason: 'uncommitted changes', path: ws.path };
  }
  if (ws.baseHead) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--count', `${ws.baseHead}..HEAD`], { cwd: ws.path });
      if (Number.parseInt(stdout.trim(), 10) > 0 && !force) {
        return { removed: false, kept: true, reason: 'worker created commits', path: ws.path };
      }
    } catch (error) {
      return { removed: false, kept: true, reason: `cannot inspect commits: ${String(error?.message ?? error)}`, path: ws.path };
    }
  }
  try {
    await execFileAsync('git', ['worktree', 'remove', ws.path], { cwd: ws.repoRoot });
  } catch (error) {
    // Never fall back to rm -rf here: a failed worktree removal may hide
    // uncommitted/untracked work that the user still needs.
    return { removed: false, kept: true, reason: `git worktree remove failed: ${String(error?.message ?? error)}`, path: ws.path };
  }
  return { removed: true, kept: false, branchKept: Boolean(ws.branch), path: ws.path };
}
