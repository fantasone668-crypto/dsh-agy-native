/**
 * Antigravity Native Swarm (`/swarm`) for DSH.
 *
 * A durable, per-root multi-agent coordination kernel:
 * - append-only `board.jsonl` + atomically replaced `members.json`
 * - serialized seq allocation / appends / saves per root
 * - tolerant board loading (bad lines are skipped and reported; the original
 *   file is never rewritten)
 * - `@name` / prefix / `@all` / `@#channel` / `@coordinator` wakeups with
 *   explicit failure and rate-limit reporting
 * - root-only management; members may only post, read, and wait
 * - safe workspace lifecycle: stop children first, never `--force` remove a
 *   dirty worktree, verify removals before claiming success
 * - waiter-based `swarm_wait` with timeout/abort/off cleanup and status wakeups
 * - per-agent dynamic prompt text (`promptTextFor`) and plugin-lifetime events
 *
 * The four native tool names (`swarm`, `post_message`, `read_board`,
 * `swarm_wait`) and `/swarm` command are unchanged. Optional third-argument
 * `overrides` lets tests inject fake process/workspace seams; production uses
 * the real host implementations.
 *
 * @module dsh-agy-native/swarm
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  agentIdOf,
  createIsolatedWorkspace,
  listRoutesText,
  parseRoute,
  removeIsolatedWorkspace as hostRemoveIsolatedWorkspace,
  rootAgentOf,
  rootIdOf,
  safeGet,
  spawnChild as hostSpawnChild,
  steerAgent as hostSteerAgent,
  stopChild as hostStopChild,
  wakeSubagent as hostWakeSubagent,
} from './host.js';

const RESERVED_NAMES = new Set(['all', 'coordinator', 'root']);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/u;
const CHANNEL_RE = /^[a-z][a-z0-9-]{0,23}$/u;
const RESERVED_CHANNELS = new Set(['main', 'all', 'here', 'coordinator', 'root']);
const SAFE_DIR_RE = /^[A-Za-z0-9_-]{1,128}$/u;

const MAX_TEXT_CHARS = 20000;
const MAX_BRIEF_CHARS = 20000;
const MAX_TITLE_CHARS = 200;
const MAX_TOPIC_CHARS = 500;
const MAX_ADD_SLICES = 16;
const MAX_READ_LIMIT = 500;
const DEFAULT_READ_LIMIT = 100;
const DEFAULT_WAIT_MS = 120000;
const MIN_WAIT_MS = 10;
const MAX_WAIT_MS = 600000;
const DEFAULT_WAKE_WINDOW_MS = 10000;
const DEFAULT_WAKE_MAX = 25;
const STOP_SETTLE_MS = 250;
const LOCK_STALE_MS = 3000;
const LOCK_TIMEOUT_MS = 800;
const MONITOR_INTERVAL_MS = 60000;
const MONITOR_STALL_MS = 3 * 60 * 1000;

let atomicTmpSeq = 0;

const COORDINATOR_PROMPT = [
  '## Native Swarm Coordinator (active)',
  '',
  'You are the **swarm coordinator**. Workers run in their own conversations and coordinate',
  'through one shared message board. The user talks only to you.',
  '',
  'Your four tools: `swarm`, `post_message`, `read_board`, `swarm_wait`.',
  '',
  '### Rules',
  '- Do not do technical implementation yourself; delegate pieces that do not collide (one worker per file/area).',
  '- Keep briefs self-contained: a fresh worker sees ONLY its brief unless `fork` is passed.',
  '- Pass `workspace:"share"` or `"branch"` for parallel authors editing files; keep readers/verifiers on `"inherit"`.',
  '- Use `swarm{action:"channel", op:"create"}` for >6 workers or independent areas so `main` stays quiet.',
  '- Aim for 1 verifier per 2-4 authors; verifiers report issues to authors by `@name`, never edit author files.',
  '- Never copy-paste worker output to another worker; cite posts by `#seq` (`@verifier check #4`).',
  '- Call `swarm_wait{since:N}` instead of polling `read_board` in a loop.',
  '- When finished, post `[done] <summary>` (without `@`) so the monitor goes dormant.',
].join('\n');

const WORKER_PROMPT = [
  '## Native Swarm Worker',
  '',
  'You are a worker inside an active swarm. Read the board (`read_board`) before acting,',
  'stay strictly inside your assigned scope/lane, and coordinate with `@name` on `post_message`.',
  'Start your final completion post with `[done]` after the `@mention` (e.g. `@coordinator [done] ...`).',
  'Use `swarm_wait{since:N}` instead of polling.',
].join('\n');

const NARRATOR_SCHEMA = `Write \`view.json\` in your swarm directory with this schema:
{
  "version": 1,
  "as_of_seq": <highest processed seq>,
  "updated_at": "<ISO timestamp>",
  "goal": {"title": "<4-8 words>", "line": "<max 12 words>"},
  "headline": "<one sentence>",
  "threads": [{"id":"t-<slug>","title":"<1-4 words>","goal":"<max 10 words>","now":"<max 8 words>","workstreams":["ws-..."]}],
  "workstreams": [{"id":"ws-<slug>","title":"...","owners":["<member>"],"state":"queued|active|blocked|review|done|failed","note":"...","refs":[{"seq":12}]}],
  "attention": [{"id":"att-<slug>","kind":"decision|failure|review|stuck|quota|error|fyi","severity":"high|med|low","title":"...","why":"...","refs":[{"seq":13}]}],
  "milestones": [{"id":"m-1","text":"...","refs":[{"seq":6}]}],
  "risks": [{"id":"r-1","text":"...","refs":[{"seq":9}]}]
}`;

function errText(error) {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, Math.max(0, ms)));
}

function safeDirName(rootId) {
  const id = String(rootId ?? '');
  if (SAFE_DIR_RE.test(id) && id !== '.' && id !== '..') return id;
  const readable = id.replace(/[^A-Za-z0-9_-]+/gu, '_').slice(0, 80) || 'root';
  const hash = createHash('sha1').update(id).digest('hex').slice(0, 12);
  return `${readable}-${hash}`;
}

/** Parse `@name`, `@all`, `@#channel`, and `@coordinator` with `_`-safe names. */
function parseMentionsLoose(text) {
  const mentions = new Set();
  const channels = new Set();
  let all = false;
  const input = String(text ?? '');
  const chRe = /(^|[^a-z0-9_-])@#([a-z0-9][a-z0-9_-]*)/giu;
  let match;
  while ((match = chRe.exec(input)) !== null) {
    const channel = match[2].toLowerCase();
    if (channel === 'main') all = true;
    else channels.add(channel);
  }
  const userRe = /(^|[^a-z0-9_-])@([a-z0-9][a-z0-9_-]*)/giu;
  while ((match = userRe.exec(input)) !== null) {
    const name = match[2].toLowerCase();
    if (name === 'all') all = true;
    else mentions.add(name);
  }
  return { mentions: [...mentions], channels: [...channels], all };
}

function normalizeEntry(raw, seq) {
  return {
    ...raw,
    seq,
    agent: String(raw.agent ?? 'coordinator'),
    text: String(raw.text ?? ''),
    time: typeof raw.time === 'string' ? raw.time : '',
    mentions: Array.isArray(raw.mentions) ? raw.mentions.map(String) : [],
    mentionedChannels: Array.isArray(raw.mentionedChannels)
      ? raw.mentionedChannels.map(String)
      : Array.isArray(raw.channels)
        ? raw.channels.map(String)
        : [],
    all: Boolean(raw.all),
    channel: typeof raw.channel === 'string' && raw.channel ? raw.channel : 'main',
  };
}

function normalizeMember(rootId, name, raw) {
  const modeCandidate = raw.workspaceMeta?.mode ?? raw.workspaceMode ?? raw.workspace_mode;
  const workspaceMode = ['share', 'branch'].includes(modeCandidate) ? modeCandidate : 'inherit';
  let workspaceMeta = null;
  if (raw.workspaceMeta && typeof raw.workspaceMeta === 'object' && typeof raw.workspaceMeta.path === 'string' && raw.workspaceMeta.path) {
    workspaceMeta = { ...raw.workspaceMeta, mode: raw.workspaceMeta.mode ?? workspaceMode };
  } else if (typeof raw.workspace === 'string' && raw.workspace) {
    workspaceMeta = {
      mode: workspaceMode,
      path: raw.workspace,
      branch: raw.branch ?? null,
      repoRoot: raw.repoRoot ?? null,
    };
  }
  const killed = Boolean(raw.killed || raw.state === 'killed');
  const lastRead = Math.max(0, Math.floor(Number(raw.lastReadSeq ?? raw.last_read_seq) || 0));
  return {
    name,
    sessionId: String(raw.sessionId ?? raw.conversation_id ?? raw.conversationId ?? ''),
    parentSessionId: String(raw.parentSessionId ?? rootId),
    addedBy: String(raw.addedBy ?? 'coordinator'),
    role: raw.role === 'narrator' ? 'narrator' : 'worker',
    state: killed ? 'killed' : raw.state === 'working' ? 'working' : 'waiting',
    model: raw.model ? String(raw.model) : null,
    workspaceMode,
    workspaceMeta,
    lastReadSeq: lastRead,
    killed,
    channels: Array.isArray(raw.channels)
      ? [...new Set(raw.channels.filter((c) => typeof c === 'string' && c && c !== 'main'))]
      : [],
    activity: raw.activity ?? null,
    lastWakeError: raw.lastWakeError ?? null,
    lastStopReason: raw.lastStopReason ?? null,
    ...(raw.lastStopError ? { lastStopError: raw.lastStopError } : {}),
    ...(raw.cleanupError ? { cleanupError: raw.cleanupError } : {}),
    ...(raw.workspaceStatus ? { workspaceStatus: raw.workspaceStatus } : {}),
  };
}

function readJsonFileSync(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeRemoveResult(result) {
  if (result === true) return { ok: true, removed: true };
  if (result === false) return { ok: false, removed: false, reason: 'removeWorkspace returned false' };
  if (result && typeof result === 'object') {
    const ok = result.ok === true || result.removed === true || (result.ok === undefined && result.removed === undefined && !result.error);
    const removed = result.removed === true || (ok && result.removed !== false);
    return {
      ok,
      removed,
      reason: result.reason || result.error || (ok ? '' : 'removeWorkspace reported failure'),
      branchDeleted: result.branchDeleted,
      branchKept: Boolean(result.branchKept),
      warnings: Array.isArray(result.warnings) ? result.warnings : [],
    };
  }
  // Older host helpers resolved to undefined; the caller still verifies that
  // the path is actually gone before reporting a successful removal.
  return { ok: true, removed: true, warnings: [] };
}

export function createSwarmManager(ctx, deps = {}, overrides = {}) {
  const { swarmDir, defineTool, createUserMessage, mount } = deps;
  const tools = safeGet(ctx, 'tools');
  const agentsSvc = overrides.agents ?? safeGet(ctx, 'agents');
  const logger = overrides.logger ?? safeGet(ctx, 'logger');

  const spawnFn = typeof overrides.spawnChild === 'function' ? overrides.spawnChild : hostSpawnChild;
  const stopChildFn = typeof overrides.stopChild === 'function' ? overrides.stopChild : hostStopChild;
  const wakeFn = typeof overrides.wakeSubagent === 'function' ? overrides.wakeSubagent : hostWakeSubagent;
  const steerFn = typeof overrides.steerAgent === 'function' ? overrides.steerAgent : hostSteerAgent;
  const createWorkspaceFn = typeof overrides.createWorkspace === 'function'
    ? overrides.createWorkspace
    : createIsolatedWorkspace;
  // By default the host's safe remover owns the git cleanliness/commit checks.
  // Tests may still inject a pre-check or a fake remover.
  const workspaceDirtyFn = typeof overrides.workspaceDirty === 'function' ? overrides.workspaceDirty : null;
  const removeWorkspaceFn = typeof overrides.removeWorkspace === 'function'
    ? overrides.removeWorkspace
    : hostRemoveIsolatedWorkspace;
  const nowFn = typeof overrides.now === 'function' ? overrides.now : () => Date.now();
  const setIntervalFn = typeof overrides.setInterval === 'function' ? overrides.setInterval : setInterval;
  const clearIntervalFn = typeof overrides.clearInterval === 'function' ? overrides.clearInterval : clearInterval;
  const wakeWindowMs = Number.isFinite(Number(overrides.wakeWindowMs)) && Number(overrides.wakeWindowMs) > 0
    ? Number(overrides.wakeWindowMs)
    : DEFAULT_WAKE_WINDOW_MS;
  const wakeMaxPerWindow = Number.isFinite(Number(overrides.wakeMaxPerWindow)) && Number(overrides.wakeMaxPerWindow) > 0
    ? Math.floor(Number(overrides.wakeMaxPerWindow))
    : DEFAULT_WAKE_MAX;

  /** @type {Map<string, object>} */
  const SWARMS = new Map();
  /** @type {Map<string, Promise<object>>} */
  const LOADING = new Map();
  /** @type {Map<string, { timer: any, lastHead: number, lastMoveAt: number, alerts: number, running: boolean }>} */
  const MONITORS = new Map();

  const listenerDisposers = [];
  let disposed = false;
  let disposePromise = null;
  let toolsMounted = false;

  function warn(message) {
    try {
      logger?.warn?.(`[agy-native/swarm] ${message}`);
    } catch {
      // logging must never break swarm behavior
    }
  }

  function swarmDirFor(rootId) {
    return join(swarmDir, safeDirName(rootId));
  }

  function swarmFile(swarm, name) {
    const base = resolve(swarm.dir);
    const target = resolve(base, name);
    if (dirname(target) !== base) throw new Error(`unsafe swarm path for ${name}`);
    return target;
  }

  async function pathExists(path) {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      return true;
    }
  }

  function getLiveAgent(sessionId) {
    if (!sessionId || !agentsSvc || typeof agentsSvc.get !== 'function') return undefined;
    try {
      return agentsSvc.get(sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * Remove a workspace through the safe host remover (or an injected remover).
   * When an injection supplies a pre-check it runs first; the default host
   * remover itself checks uncommitted/untracked files and created commits.
   * Removal is only reported successful after verifying that the path is gone.
   */
  async function cleanupWorkspace(ws) {
    if (!ws || !ws.path) {
      return { ok: true, removed: true, kept: false, path: '', reason: 'no workspace recorded' };
    }
    const path = String(ws.path);
    if (workspaceDirtyFn) {
      let cleanliness;
      try {
        cleanliness = await workspaceDirtyFn(ws);
      } catch (error) {
        cleanliness = { dirty: true, reason: `cleanliness check failed: ${errText(error)}` };
      }
      if (typeof cleanliness === 'boolean') {
        cleanliness = cleanliness ? { dirty: true, reason: 'workspace is dirty' } : { dirty: false };
      } else if (!cleanliness || typeof cleanliness !== 'object') {
        cleanliness = { dirty: true, reason: 'cleanliness check returned no result' };
      }
      if (cleanliness.missing) {
        return { ok: true, removed: true, kept: false, missing: true, path, reason: 'workspace path already absent' };
      }
      if (cleanliness.dirty) {
        return {
          ok: false,
          removed: false,
          kept: true,
          dirty: true,
          path,
          reason: cleanliness.reason || cleanliness.message || 'workspace has uncommitted changes',
        };
      }
    }
    let raw;
    try {
      raw = await removeWorkspaceFn(ws);
    } catch (error) {
      return { ok: false, removed: false, kept: true, path, reason: `workspace removal failed: ${errText(error)}` };
    }
    const normalized = normalizeRemoveResult(raw);
    if (!normalized.ok) {
      let keptReason = normalized.reason || 'workspace removal failed';
      if (raw && typeof raw === 'object' && raw.kept === true && raw.reason) keptReason = String(raw.reason);
      const looksDirty = Boolean(raw && raw.dirty) || /uncommitted|worker created commits/iu.test(keptReason);
      return {
        ok: false,
        removed: false,
        kept: true,
        dirty: looksDirty,
        path,
        reason: keptReason,
      };
    }
    if (await pathExists(path)) {
      return {
        ok: false,
        removed: false,
        kept: true,
        path,
        reason: 'workspace removal reported success but the path still exists',
      };
    }
    return {
      ok: true,
      removed: true,
      kept: false,
      path,
      branchDeleted: normalized.branchDeleted,
      branchKept: normalized.branchKept,
      branch: ws.branch || null,
      warnings: normalized.warnings || [],
    };
  }

  // -------------------------------------------------------------------------
  // Atomic serialized persistence
  // -------------------------------------------------------------------------

  async function acquireLock(lockPath) {
    const started = Date.now();
    for (;;) {
      try {
        const handle = await open(lockPath, 'wx');
        try {
          await handle.writeFile(`${process.pid}:${Date.now()}`, 'utf8');
        } finally {
          await handle.close().catch(() => {});
        }
        return async () => {
          await unlink(lockPath).catch(() => {});
        };
      } catch (error) {
        if (error?.code !== 'EEXIST') return async () => {};
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - started >= LOCK_TIMEOUT_MS) {
          // Best effort: fall through unlocked. tmp+rename still guarantees a
          // complete file, just not cross-process ordering.
          return async () => {};
        }
        await sleep(10 + Math.floor(Math.random() * 15));
      }
    }
  }

  async function atomicWriteFile(filePath, data) {
    await mkdir(dirname(filePath), { recursive: true });
    atomicTmpSeq += 1;
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${atomicTmpSeq}`;
    const lockPath = `${filePath}.lock`;
    try {
      await writeFile(tmpPath, data, 'utf8');
      const release = await acquireLock(lockPath);
      try {
        try {
          await rename(tmpPath, filePath);
        } catch (error) {
          if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
            await sleep(20);
            await rename(tmpPath, filePath);
          } else {
            throw error;
          }
        }
      } finally {
        await release();
      }
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  function snapshotMembers(swarm) {
    const membersObj = {};
    for (const [name, member] of swarm.members.entries()) {
      const lastRead = Math.max(0, Number(member.lastReadSeq ?? 0) || 0);
      membersObj[name] = {
        ...member,
        name,
        sessionId: member.sessionId,
        conversation_id: member.sessionId || '',
        last_read_seq: lastRead,
        lastReadSeq: lastRead,
        workspace_mode: member.workspaceMode || 'inherit',
        ...(member.workspaceMeta?.path ? { workspace: member.workspaceMeta.path } : { workspace: '' }),
      };
    }
    // The coordinator is not a member of `swarm.members`, but persisting its
    // read cursor keeps the board UI's unread count and our state complete.
    membersObj.coordinator = {
      name: 'coordinator',
      role: 'coordinator',
      sessionId: swarm.rootId,
      conversation_id: swarm.rootId,
      last_read_seq: swarm.coordinatorReadSeq,
      lastReadSeq: swarm.coordinatorReadSeq,
      killed: false,
      channels: ['*'],
    };
    return {
      version: 2,
      rootId: swarm.rootId,
      title: swarm.title,
      seq: swarm.seq,
      enabled: Boolean(swarm.enabled),
      openRequested: Boolean(swarm.openRequested),
      openRequestId: Number.isSafeInteger(swarm.openRequestId) && swarm.openRequestId > 0 ? swarm.openRequestId : 0,
      monitorEnabled: Boolean(swarm.monitorEnabled),
      coordinator_last_read_seq: swarm.coordinatorReadSeq,
      members: membersObj,
      killedNames: [...swarm.killedNames],
      channels: [...swarm.channels.values()].map((chan) => ({
        id: chan.id,
        name: chan.id,
        topic: chan.topic || '',
        created_by: chan.created_by || 'coordinator',
        archived: Boolean(chan.archived),
        subscribers: [...(chan.subscribers || [])],
      })),
      savedAt: new Date(nowFn()).toISOString(),
      coordinatorWakeError: swarm.coordinatorWakeError ? { ...swarm.coordinatorWakeError } : null,
    };
  }

  /** Serialize saves per root and atomically replace members.json. */
  function saveSwarm(swarm) {
    const run = async () => {
      await mkdir(swarm.dir, { recursive: true });
      const file = swarmFile(swarm, 'members.json');
      await atomicWriteFile(file, JSON.stringify(snapshotMembers(swarm), null, 2));
      swarm.lastSavedAt = nowFn();
    };
    const op = swarm.saveChain.then(run);
    swarm.saveChain = op.catch(() => {});
    return op;
  }

  // -------------------------------------------------------------------------
  // Load / restore (per root, tolerant of corrupt files)
  // -------------------------------------------------------------------------

  async function loadSwarm(rootId) {
    const dir = swarmDirFor(rootId);
    const swarm = {
      rootId,
      dir,
      title: '',
      seq: 0,
      board: [],
      members: new Map(),
      killedNames: new Set(),
      channels: new Map(),
      enabled: false,
      openRequested: false,
      openRequestId: 0,
      monitorEnabled: false,
      coordinatorReadSeq: 0,
      waiters: new Set(),
      boardErrors: [],
      loadWarnings: [],
      appendChain: Promise.resolve(),
      saveChain: Promise.resolve(),
      needsNewlineBeforeAppend: false,
      wakeSeen: new Map(),
      wakeRate: new Map(),
      coordinatorWakeError: null,
      rootAgentRef: null,
    };

    // --- members.json ------------------------------------------------------
    let saved = null;
    try {
      const raw = await readFile(swarmFile(swarm, 'members.json'), 'utf8');
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
        saved = parsed;
      } catch (error) {
        const backup = `${swarmFile(swarm, 'members.json')}.corrupt-${new Date(nowFn()).toISOString().replace(/[:.]/gu, '-')}`;
        try {
          await copyFile(swarmFile(swarm, 'members.json'), backup);
        } catch (copyError) {
          warn(`could not back up corrupt members.json: ${errText(copyError)}`);
        }
        const message = `members.json is corrupt (${errText(error)}); original preserved at ${backup}`;
        swarm.loadWarnings.push(message);
        warn(message);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const message = `could not read members.json: ${errText(error)}`;
        swarm.loadWarnings.push(message);
        warn(message);
      }
    }

    if (saved) {
      swarm.title = typeof saved.title === 'string' ? saved.title : '';
      const savedSeq = Number(saved.seq);
      swarm.seq = Number.isFinite(savedSeq) && savedSeq > 0 ? Math.floor(savedSeq) : 0;
      swarm.enabled = Boolean(saved.enabled);
      swarm.openRequested = Boolean(saved.openRequested);
      const savedOpenId = Number(saved.openRequestId);
      swarm.openRequestId = Number.isSafeInteger(savedOpenId) && savedOpenId > 0 ? savedOpenId : 0;
      swarm.monitorEnabled = saved.monitorEnabled === undefined ? Boolean(saved.enabled) : Boolean(saved.monitorEnabled);
      swarm.coordinatorWakeError = saved.coordinatorWakeError && typeof saved.coordinatorWakeError === 'object'
        ? { ...saved.coordinatorWakeError }
        : null;
      swarm.coordinatorReadSeq = Math.max(
        0,
        Math.floor(
          Number(
            saved.coordinator_last_read_seq
              ?? saved.members?.coordinator?.last_read_seq
              ?? saved.members?.coordinator?.lastReadSeq,
          ) || 0,
        ),
      );
      if (saved.members && typeof saved.members === 'object' && !Array.isArray(saved.members)) {
        for (const [name, rawMember] of Object.entries(saved.members)) {
          if (name === 'coordinator' || !rawMember || typeof rawMember !== 'object') continue;
          const member = normalizeMember(rootId, name, rawMember);
          swarm.members.set(name, member);
          if (member.killed) swarm.killedNames.add(name);
        }
      }
      if (Array.isArray(saved.killedNames)) {
        for (const name of saved.killedNames) if (typeof name === 'string' && name) swarm.killedNames.add(name);
      }
      if (Array.isArray(saved.channels)) {
        for (const rawChan of saved.channels) {
          if (!rawChan || typeof rawChan !== 'object') continue;
          const id = String(rawChan.id ?? rawChan.name ?? '').trim().toLowerCase();
          if (!id || id === 'main') continue;
          swarm.channels.set(id, {
            id,
            name: id,
            topic: typeof rawChan.topic === 'string' ? rawChan.topic : '',
            created_by: typeof rawChan.created_by === 'string' ? rawChan.created_by : 'coordinator',
            archived: Boolean(rawChan.archived),
            subscribers: Array.isArray(rawChan.subscribers)
              ? [...new Set(rawChan.subscribers.filter((n) => typeof n === 'string'))]
              : [],
          });
        }
      }
      // Reconcile channel subscribers with member.channels (both directions).
      for (const chan of swarm.channels.values()) {
        chan.subscribers = chan.subscribers.filter((name) => {
          const member = swarm.members.get(name);
          return Boolean(member && !member.killed);
        });
      }
      for (const member of swarm.members.values()) {
        if (member.killed) continue;
        for (const channel of member.channels) {
          const chan = swarm.channels.get(channel);
          if (chan && !chan.subscribers.includes(member.name)) chan.subscribers.push(member.name);
        }
      }
      for (const chan of swarm.channels.values()) {
        for (const name of chan.subscribers) {
          const member = swarm.members.get(name);
          if (member && !member.killed && !member.channels.includes(chan.id)) member.channels.push(chan.id);
        }
      }
    }

    // --- board.jsonl -------------------------------------------------------
    let rawBoard = null;
    try {
      rawBoard = await readFile(swarmFile(swarm, 'board.jsonl'), 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const message = `could not read board.jsonl: ${errText(error)}`;
        swarm.loadWarnings.push(message);
        warn(message);
      }
    }
    if (rawBoard !== null) {
      swarm.needsNewlineBeforeAppend = rawBoard.length > 0 && !rawBoard.endsWith('\n');
      const lines = rawBoard.split(/\r?\n/u);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('board line is not a JSON object');
          }
          const seq = Number(parsed.seq);
          if (!Number.isFinite(seq) || seq < 0) throw new Error('board line has no numeric seq');
          swarm.board.push(normalizeEntry(parsed, Math.floor(seq)));
        } catch (error) {
          const record = { line: index + 1, error: errText(error) };
          swarm.boardErrors.push(record);
          warn(`root ${rootId} board.jsonl line ${record.line} skipped: ${record.error}`);
        }
      }
      swarm.board.sort((a, b) => a.seq - b.seq);
      const maxSeq = swarm.board.reduce((max, entry) => Math.max(max, entry.seq), 0);
      if (maxSeq > swarm.seq) swarm.seq = maxSeq;
      if (swarm.boardErrors.length) {
        warn(
          `root ${rootId}: skipped ${swarm.boardErrors.length} corrupt board line(s); board.jsonl left untouched`,
        );
      }
    }

    const changed = refreshMemberStates(swarm);
    if (changed && swarm.members.size) {
      try {
        await saveSwarm(swarm);
      } catch (error) {
        warn(`could not persist recovered member states: ${errText(error)}`);
      }
    }
    if (swarm.enabled && swarm.monitorEnabled) startMonitor(swarm);
    return swarm;
  }

  async function ensureSwarm(rootId) {
    if (SWARMS.has(rootId)) return SWARMS.get(rootId);
    if (LOADING.has(rootId)) return LOADING.get(rootId);
    const promise = loadSwarm(rootId).then(
      (swarm) => {
        SWARMS.set(rootId, swarm);
        LOADING.delete(rootId);
        return swarm;
      },
      (error) => {
        LOADING.delete(rootId);
        throw error;
      },
    );
    LOADING.set(rootId, promise);
    return promise;
  }

  async function findRootIdBySessionOnDisk(sessionId) {
    if (!sessionId) return null;
    let entries;
    try {
      entries = await readdir(swarmDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let saved;
      try {
        saved = JSON.parse(await readFile(join(swarmDir, entry.name, 'members.json'), 'utf8'));
      } catch {
        continue;
      }
      if (!saved || typeof saved !== 'object' || !saved.members || typeof saved.members !== 'object') continue;
      for (const [name, member] of Object.entries(saved.members)) {
        if (name === 'coordinator' || !member || typeof member !== 'object') continue;
        const sid = member.sessionId ?? member.conversation_id ?? '';
        if (sid === sessionId) return typeof saved.rootId === 'string' && saved.rootId ? saved.rootId : entry.name;
      }
    }
    return null;
  }

  /**
   * Resolve the swarm that owns `agent`. Loaded members are recognized by
   * session id even when `subagents.rootOf` cannot resolve a restored child.
   */
  async function swarmOf(agent) {
    const id = agentIdOf(agent);
    if (!id) throw new Error('swarm requires a live agent session');
    const loadedRoot = SWARMS.get(id);
    if (loadedRoot) {
      loadedRoot.rootAgentRef = agent;
      refreshMemberStates(loadedRoot);
      return loadedRoot;
    }
    for (const swarm of SWARMS.values()) {
      const member = memberBySession(swarm, id);
      if (member) {
        refreshMemberStates(swarm);
        return swarm;
      }
    }
    let rootId = '';
    try {
      rootId = rootIdOf(ctx, agent) || '';
    } catch {
      rootId = '';
    }
    if (rootId && rootId !== id) {
      const swarm = await ensureSwarm(rootId);
      refreshMemberStates(swarm);
      return swarm;
    }
    const diskRoot = await findRootIdBySessionOnDisk(id);
    if (diskRoot && diskRoot !== id) {
      const swarm = await ensureSwarm(diskRoot);
      refreshMemberStates(swarm);
      return swarm;
    }
    const swarm = await ensureSwarm(rootId || id);
    if (swarm.rootId === id) swarm.rootAgentRef = agent;
    refreshMemberStates(swarm);
    return swarm;
  }

  // -------------------------------------------------------------------------
  // Identity, permissions, mention resolution
  // -------------------------------------------------------------------------

  function memberBySession(swarm, sessionId) {
    if (!sessionId) return null;
    for (const member of swarm.members.values()) {
      if (member.sessionId === sessionId) return member;
    }
    return null;
  }

  function lookupLoadedMember(sessionId) {
    if (!sessionId) return null;
    for (const swarm of SWARMS.values()) {
      const member = memberBySession(swarm, sessionId);
      if (member) return { swarm, member };
    }
    return null;
  }

  function actorOf(swarm, agent) {
    const id = agentIdOf(agent);
    if (!id) return null;
    if (id === swarm.rootId) return { name: 'coordinator', isRoot: true, member: null };
    const member = memberBySession(swarm, id);
    if (member) return { name: member.name, isRoot: false, member };
    return null;
  }

  function allowedChannels(swarm, actor) {
    if (!actor) return [];
    if (actor.isRoot) return ['*'];
    const member = actor.member;
    if (member.role === 'narrator' || member.role === 'monitor') return ['*'];
    return ['main', ...new Set((member.channels ?? []).filter((c) => typeof c === 'string' && c && c !== 'main'))];
  }

  function canAccessChannel(swarm, actor, channel) {
    if (channel === 'main') return true;
    const allowed = allowedChannels(swarm, actor);
    return allowed.includes('*') || allowed.includes(channel);
  }

  function getLiveRoot(swarm, fallbackAgent) {
    try {
      const live = agentsSvc?.get?.(swarm.rootId);
      if (live) return live;
    } catch {
      // ignore lookup failure and use the fallback reference
    }
    if (swarm.rootAgentRef && agentIdOf(swarm.rootAgentRef) === swarm.rootId) return swarm.rootAgentRef;
    if (fallbackAgent) {
      try {
        const root = rootAgentOf(ctx, fallbackAgent);
        if (root && agentIdOf(root) === swarm.rootId) return root;
      } catch {
        // ignore
      }
      if (agentIdOf(fallbackAgent) === swarm.rootId) return fallbackAgent;
    }
    return null;
  }

  function resolveMentionTargets(swarm, tokens) {
    const targets = new Set();
    for (const token of tokens ?? []) {
      if (token === 'coordinator' || token === 'root') {
        targets.add('coordinator');
        continue;
      }
      if (swarm.members.has(token)) targets.add(token);
      const prefix = `${token}-`;
      for (const member of swarm.members.values()) {
        if (member.name.startsWith(prefix) && /^\d+$/u.test(member.name.slice(prefix.length))) {
          targets.add(member.name);
        }
      }
    }
    return targets;
  }

  function entryMentionsName(entry, name) {
    const mentions = entry.mentions ?? [];
    if (mentions.includes(name)) return true;
    if (name === 'coordinator' && (mentions.includes('root') || mentions.includes('coordinator'))) return true;
    const match = /^(.+)-\d+$/u.exec(name);
    if (match && mentions.includes(match[1])) return true;
    return false;
  }

  function channelMentionTargets(swarm, entry) {
    const out = new Set();
    for (const channelName of entry.mentionedChannels ?? []) {
      const chan = swarm.channels.get(channelName);
      if (!chan || chan.archived) continue;
      for (const name of chan.subscribers ?? []) out.add(name);
    }
    return out;
  }

  function channelMentionHits(swarm, entry, allowed) {
    for (const channelName of entry.mentionedChannels ?? []) {
      const chan = swarm.channels.get(channelName);
      if (!chan || chan.archived) continue;
      if (allowed.includes('*') || allowed.includes(channelName)) return true;
    }
    return false;
  }

  function entryIsVisible(swarm, who, allowed, entry) {
    const channel = entry.channel || 'main';
    if (channel === 'main') return true;
    if (allowed.includes('*') || allowed.includes(channel)) return true;
    if (entry.agent === who) return true;
    if (entry.all) return true;
    if (entryMentionsName(entry, who)) return true;
    return false;
  }

  // -------------------------------------------------------------------------
  // Member state refresh / waiters
  // -------------------------------------------------------------------------

  function refreshMemberStates(swarm) {
    if (!agentsSvc || typeof agentsSvc.get !== 'function') return false;
    let changed = false;
    for (const member of swarm.members.values()) {
      if (member.killed || member.state === 'killed') {
        if (member.state !== 'killed') {
          member.state = 'killed';
          changed = true;
        }
        continue;
      }
      if (!member.sessionId) continue;
      let liveAgent;
      try {
        liveAgent = agentsSvc.get(member.sessionId);
      } catch {
        continue;
      }
      if (!liveAgent) {
        if (member.state === 'working') {
          member.state = 'waiting';
          member.activity = null;
          changed = true;
        }
      } else if (liveAgent.status === 'running') {
        if (member.state !== 'working') {
          member.state = 'working';
          changed = true;
        }
      } else if (member.state === 'working') {
        member.state = 'waiting';
        member.activity = null;
        changed = true;
      }
    }
    return changed;
  }

  function postMatchesWaiter(swarm, waiter, entry) {
    if (entry.seq <= waiter.since) return false;
    if (waiter.mentionsOnly) {
      if (entry.agent === waiter.name) return false;
      const named = entry.all
        || entryMentionsName(entry, waiter.name)
        || channelMentionHits(swarm, entry, waiter.channels);
      return Boolean(named);
    }
    return entryIsVisible(swarm, waiter.name, waiter.channels, entry);
  }

  function matchingPostsForWaiter(swarm, waiter) {
    const out = [];
    for (const entry of swarm.board) {
      if (postMatchesWaiter(swarm, waiter, entry)) out.push(entry);
    }
    return out;
  }

  function notifyPostWaiters(swarm, entry) {
    if (!swarm.waiters.size) return;
    for (const waiter of [...swarm.waiters]) {
      if (!swarm.waiters.has(waiter)) continue;
      if (postMatchesWaiter(swarm, waiter, entry)) {
        waiter.finish({ kind: 'posts', posts: matchingPostsForWaiter(swarm, waiter) });
      }
    }
  }

  /** A member state change (or off/dispose) wakes waiters with status text. */
  function notifyStatusWaiters(swarm, text) {
    if (!swarm.waiters.size) return;
    for (const waiter of [...swarm.waiters]) {
      if (!swarm.waiters.has(waiter)) continue;
      const posts = matchingPostsForWaiter(swarm, waiter);
      if (posts.length) waiter.finish({ kind: 'posts', posts });
      else waiter.finish({ kind: 'status', text });
    }
  }

  function formatPost(entry) {
    const chTag = entry.channel && entry.channel !== 'main' ? ` #${entry.channel}` : '';
    return `#${entry.seq}${chTag} @${entry.agent}\n${entry.text}`;
  }

  function formatWaitPosts(posts) {
    const maxSeq = posts.reduce((max, entry) => Math.max(max, entry.seq), 0);
    return `${posts.map(formatPost).join('\n\n')}\n\nnext_since: ${maxSeq}`;
  }

  // -------------------------------------------------------------------------
  // Board append + posting + wakeups
  // -------------------------------------------------------------------------

  /**
   * Reserve a seq and append one board entry. `seq` is allocated synchronously
   * before any await, and appends are serialized per root, so concurrent posts
   * can never duplicate seq or reorder board.jsonl.
   */
  async function post(swarm, from, text, channel = 'main', { notify = true } = {}) {
    const ch = channel || 'main';
    const parsed = parseMentionsLoose(text);
    swarm.seq += 1;
    const entry = normalizeEntry(
      {
        seq: swarm.seq,
        agent: from,
        text,
        time: new Date(nowFn()).toISOString(),
        mentions: parsed.mentions,
        mentionedChannels: parsed.channels,
        all: parsed.all,
        channel: ch,
      },
      swarm.seq,
    );
    swarm.board.push(entry);

    const line = JSON.stringify(entry);
    const writeOp = swarm.appendChain.then(async () => {
      await mkdir(swarm.dir, { recursive: true });
      const prefix = swarm.needsNewlineBeforeAppend ? '\n' : '';
      await appendFile(swarmFile(swarm, 'board.jsonl'), `${prefix}${line}\n`, 'utf8');
      swarm.needsNewlineBeforeAppend = false;
    });
    // Keep the chain alive even if this one append fails.
    swarm.appendChain = writeOp.catch(() => {});
    try {
      await writeOp;
    } catch (error) {
      const index = swarm.board.indexOf(entry);
      if (index >= 0) swarm.board.splice(index, 1);
      throw new Error(`failed to append board #${entry.seq}: ${errText(error)}`);
    }
    if (from === 'coordinator') {
      swarm.coordinatorReadSeq = Math.max(swarm.coordinatorReadSeq, entry.seq);
    }
    if (notify) notifyPostWaiters(swarm, entry);
    return entry;
  }

  function wakeGate(swarm, targetName, seq) {
    const key = `${seq}:${targetName}`;
    if (swarm.wakeSeen.has(key)) return { allowed: false, duplicate: true };
    const current = nowFn();
    swarm.wakeSeen.set(key, current);
    if (swarm.wakeSeen.size > 1000) {
      for (const [seenKey, at] of swarm.wakeSeen.entries()) {
        if (current - at > 60000 || swarm.wakeSeen.size > 1500) swarm.wakeSeen.delete(seenKey);
        if (swarm.wakeSeen.size <= 500) break;
      }
    }
    const rate = swarm.wakeRate.get(targetName) ?? { windowStart: current, count: 0 };
    if (current - rate.windowStart >= wakeWindowMs) {
      rate.windowStart = current;
      rate.count = 0;
    }
    if (rate.count >= wakeMaxPerWindow) {
      swarm.wakeRate.set(targetName, rate);
      return {
        allowed: false,
        throttled: true,
        reason: `rate limit (${wakeMaxPerWindow} wakeups per ${wakeWindowMs}ms); message #${seq} remains on the board`,
      };
    }
    rate.count += 1;
    swarm.wakeRate.set(targetName, rate);
    return { allowed: true };
  }

  /**
   * Deliver board notices to active targets. Returns explicit woken / failed /
   * throttled lists; failures are persisted on the target/member as well.
   */
  async function dispatchWakeups(swarm, from, entry, senderAgent, signal) {
    const targetNames = new Set();
    if (entry.all) {
      for (const member of swarm.members.values()) {
        if (member.killed || member.state === 'killed') continue;
        if (member.role === 'narrator') continue;
        if (member.name !== from) targetNames.add(member.name);
      }
      if (from !== 'coordinator') targetNames.add('coordinator');
    } else {
      for (const name of resolveMentionTargets(swarm, entry.mentions)) targetNames.add(name);
      for (const name of channelMentionTargets(swarm, entry)) targetNames.add(name);
    }
    targetNames.delete(from);

    const notice = `[board #${entry.seq}${entry.channel && entry.channel !== 'main' ? ` #${entry.channel}` : ''}] from @${from}: ${entry.text}`;
    const liveRoot = getLiveRoot(swarm, senderAgent);
    const woken = [];
    const failed = [];
    const throttled = [];
    const recordedAt = new Date(nowFn()).toISOString();

    for (const targetName of targetNames) {
      if (targetName === 'coordinator') {
        if (targetName === from) continue;
        const gate = wakeGate(swarm, targetName, entry.seq);
        if (!gate.allowed) {
          if (gate.throttled) {
            throttled.push({ name: targetName, reason: gate.reason });
            swarm.coordinatorWakeError = { seq: entry.seq, at: recordedAt, message: gate.reason };
          }
          continue;
        }
        let ok = false;
        let reason = '';
        if (!liveRoot) {
          reason = 'root agent is not live';
        } else {
          try {
            ok = Boolean(steerFn(createUserMessage, liveRoot, notice, `swarm #${entry.seq} -> @coordinator`));
          } catch (error) {
            reason = errText(error);
            ok = false;
          }
          if (!ok && !reason) reason = 'steerAgent returned false (root agent cannot be steered)';
        }
        if (ok) {
          swarm.coordinatorWakeError = null;
          woken.push('coordinator');
        } else {
          failed.push({ name: 'coordinator', reason });
          swarm.coordinatorWakeError = { seq: entry.seq, at: recordedAt, message: reason };
          warn(`wake failed for @coordinator (seq #${entry.seq}): ${reason}`);
        }
        continue;
      }

      const target = swarm.members.get(targetName);
      if (!target || target.killed || target.state === 'killed') continue;
      if (target.role === 'narrator') continue;
      const gate = wakeGate(swarm, target.name, entry.seq);
      if (!gate.allowed) {
        if (gate.throttled) {
          throttled.push({ name: target.name, reason: gate.reason });
          target.lastWakeError = { seq: entry.seq, at: recordedAt, message: gate.reason };
          warn(`wake throttled for @${target.name} (seq #${entry.seq}): ${gate.reason}`);
        }
        continue;
      }
      if (!target.sessionId) {
        const reason = 'member has no sessionId';
        failed.push({ name: target.name, reason });
        target.lastWakeError = { seq: entry.seq, at: recordedAt, message: reason };
        warn(`wake failed for @${target.name} (seq #${entry.seq}): ${reason}`);
        continue;
      }
      let ok = false;
      let reason = '';
      try {
        ok = Boolean(await wakeFn(ctx, liveRoot, target.sessionId, notice, signal));
      } catch (error) {
        reason = errText(error);
        ok = false;
      }
      if (!ok && !reason) reason = 'wakeSubagent returned false (delivery failed or member session unavailable)';
      if (ok) {
        target.state = 'working';
        target.activity = notice.slice(0, 80);
        target.lastWakeError = null;
        woken.push(target.name);
      } else {
        failed.push({ name: target.name, reason });
        target.lastWakeError = { seq: entry.seq, at: recordedAt, message: reason };
        warn(`wake failed for @${target.name} (seq #${entry.seq}): ${reason}`);
      }
    }
    return { woken, failed, throttled };
  }

  function formatWakeSummary(result) {
    const parts = [];
    if (result.woken.length) parts.push(`Woke ${result.woken.map((n) => `@${n}`).join(', ')}.`);
    for (const failure of result.failed) {
      parts.push(`Wake failed for @${failure.name}: ${failure.reason}.`);
    }
    for (const skipped of result.throttled) {
      parts.push(`Wake skipped for @${skipped.name}: ${skipped.reason}.`);
    }
    return parts.join(' ');
  }

  function formatSwarm(swarm) {
    refreshMemberStates(swarm);
    const rows = [...swarm.members.values()].map((member) => {
      const unread = Math.max(0, swarm.seq - (member.lastReadSeq ?? 0));
      const ch = member.channels?.length ? ` · #${member.channels.join(',#')}` : '';
      const wsBits = [];
      if (member.workspaceMode && member.workspaceMode !== 'inherit') wsBits.push(`ws=${member.workspaceMode}`);
      if (member.workspaceMeta?.path) wsBits.push(`path=${member.workspaceMeta.path}`);
      if (member.workspaceStatus) wsBits.push(`ws-status=${member.workspaceStatus}`);
      if (member.cleanupError?.message) wsBits.push(`cleanup="${member.cleanupError.message}"`);
      if (member.lastWakeError?.message) wsBits.push(`last-wake-error="${member.lastWakeError.message}"`);
      const extra = wsBits.length ? ` · ${wsBits.join(' · ')}` : '';
      return `  @${member.name} [${member.state}] ${member.role} · ${member.model ?? 'coordinator model'}${ch}${extra} · unread ${unread}`;
    });
    const lines = [
      `Swarm${swarm.title ? ` "${swarm.title}"` : ''} · ${swarm.enabled ? 'ON' : 'OFF'} · head #${swarm.seq}`,
      rows.length ? rows.join('\n') : '  (no members)',
    ];
    if (swarm.enabled) {
      lines.push(`monitor: ${swarm.monitorEnabled ? 'ON' : 'OFF'}`);
    }
    if (swarm.boardErrors.length) {
      lines.push(
        `warning: skipped ${swarm.boardErrors.length} corrupt board line(s) while loading; original board.jsonl kept (${swarm.boardErrors
          .slice(0, 5)
          .map((record) => `line ${record.line}`)
          .join(', ')}${swarm.boardErrors.length > 5 ? ', ...' : ''})`,
      );
    }
    for (const warning of swarm.loadWarnings) lines.push(`warning: ${warning}`);
    if (swarm.coordinatorWakeError?.message) {
      lines.push(`last coordinator wake error: seq #${swarm.coordinatorWakeError.seq}: ${swarm.coordinatorWakeError.message}`);
    }
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // Stop + workspace cleanup (stop everything first, then clean workspaces)
  // -------------------------------------------------------------------------

  async function attemptStop(swarm, sessionId, liveRoot) {
    if (!sessionId) return { ok: true, stillRunning: false, reason: '' };
    let ok = false;
    let reason = '';
    try {
      ok = Boolean(stopChildFn(ctx, liveRoot, sessionId));
    } catch (error) {
      reason = errText(error);
      ok = false;
    }
    if (!ok) {
      const live = getLiveAgent(sessionId);
      return {
        ok: false,
        stillRunning: Boolean(live && live.status === 'running'),
        reason: reason || 'stopChild returned false',
      };
    }
    const configured = Number(overrides.stopSettleMs);
    const settleMs = Number.isFinite(configured) ? Math.max(0, configured) : STOP_SETTLE_MS;
    const started = Date.now();
    for (;;) {
      const live = getLiveAgent(sessionId);
      if (!live || live.status !== 'running') return { ok: true, stillRunning: false, reason: '' };
      if (Date.now() - started >= settleMs) {
        return { ok: true, stillRunning: true, reason: 'stopChild was signalled but the agent is still running' };
      }
      await sleep(15);
    }
  }

  function recordCleanupFailure(member, path, message) {
    member.workspaceStatus = 'cleanup-failed';
    member.cleanupError = { at: new Date(nowFn()).toISOString(), path, message };
  }

  function recordDirtyKept(member, path, message) {
    member.workspaceStatus = 'dirty-kept';
    member.cleanupError = { at: new Date(nowFn()).toISOString(), path, message: `workspace kept (dirty): ${message}` };
  }

  function clearWorkspaceStatus(member) {
    member.workspaceStatus = 'removed';
    member.cleanupError = null;
  }

  /** Stop all active members of one swarm. No workspace is touched here. */
  async function stopMembersPhase(swarm, actorAgent) {
    refreshMemberStates(swarm);
    const liveRoot = getLiveRoot(swarm, actorAgent);
    const all = [...swarm.members.values()];
    const active = all.filter((member) => !member.killed && member.state !== 'killed');
    const stops = new Map();
    const report = {
      stops: [],
      stopped: [],
      workspaces: [],
      kept: [],
      failures: [],
    };

    for (const member of active) {
      const result = await attemptStop(swarm, member.sessionId, liveRoot);
      stops.set(member.name, result);
      if (result.ok && !result.stillRunning) {
        member.state = 'waiting';
        member.activity = null;
        member.lastStopError = null;
        report.stopped.push(member.name);
        report.stops.push({ name: member.name, ok: true });
      } else {
        const reason = result.reason || 'stopChild failed';
        member.lastStopError = { at: new Date(nowFn()).toISOString(), message: reason };
        report.stops.push({ name: member.name, ok: false, reason });
        report.failures.push({ name: member.name, phase: 'stop', reason });
      }
    }
    return { report, stops, liveRoot };
  }

  /**
   * Clean workspaces only for members confirmed stopped and not running.
   * Dirty or unverifiable workspaces are kept and reported with their paths.
   */
  async function cleanupWorkspacesPhase(swarm, stops, report) {
    const all = [...swarm.members.values()];
    for (const member of all) {
      if (!member.workspaceMeta) continue;
      const path = member.workspaceMeta.path;
      let stopResult;
      if (member.killed) {
        const live = getLiveAgent(member.sessionId);
        stopResult = { ok: true, stillRunning: Boolean(live && live.status === 'running'), reason: '' };
      } else {
        stopResult = stops.get(member.name) ?? { ok: false, stillRunning: true, reason: 'member was not stopped' };
      }
      if (!stopResult.ok || stopResult.stillRunning) {
        const reason = stopResult.reason
          || (stopResult.stillRunning ? 'subagent is still running; workspace kept' : 'subagent was not stopped; workspace kept');
        recordCleanupFailure(member, path, reason);
        report.workspaces.push({ name: member.name, path, kept: true, ok: false, reason });
        report.kept.push({ name: member.name, path, dirty: false, reason });
        report.failures.push({ name: member.name, phase: 'workspace', path, reason });
        continue;
      }
      const result = await cleanupWorkspace(member.workspaceMeta);
      report.workspaces.push({ name: member.name, ...result });
      if (result.removed) {
        member.workspaceMeta = null;
        clearWorkspaceStatus(member);
      } else if (result.dirty) {
        recordDirtyKept(member, result.path || path, result.reason);
        report.kept.push({ name: member.name, path: result.path || path, dirty: true, reason: result.reason });
      } else {
        recordCleanupFailure(member, result.path || path, `workspace cleanup failed: ${result.reason}`);
        report.kept.push({ name: member.name, path: result.path || path, dirty: false, reason: result.reason });
        report.failures.push({ name: member.name, phase: 'workspace', path: result.path || path, reason: result.reason });
      }
    }
    return report;
  }

  /** Stop every active member first, then process isolated workspaces. */
  async function stopAllAndCleanup(swarm, actorAgent) {
    const phase = await stopMembersPhase(swarm, actorAgent);
    await cleanupWorkspacesPhase(swarm, phase.stops, phase.report);
    return phase.report;
  }

  function cleanupReportLines(report) {
    const lines = [];
    for (const item of report.stops) {
      if (!item.ok) lines.push(`  - @${item.name} stop failed: ${item.reason}`);
    }
    for (const workspace of report.workspaces) {
      if (workspace.removed) {
        const warnings = workspace.warnings?.length ? ` (warnings: ${workspace.warnings.join('; ')})` : '';
        lines.push(`  - @${workspace.name} workspace removed: ${workspace.path || '(none)'}${warnings}`);
        if (workspace.branchKept && workspace.branch) {
          lines.push(`    (named branch preserved: ${workspace.branch})`);
        }
      } else {
        lines.push(
          `  - @${workspace.name} workspace KEPT: ${workspace.path || '(unknown path)'} — ${workspace.reason}${workspace.dirty ? ' (dirty)' : ''}`,
        );
      }
    }
    return lines;
  }

  // -------------------------------------------------------------------------
  // Monitor (one unref'd interval per root; cleared on off/dispose)
  // -------------------------------------------------------------------------

  function stopMonitor(rootId) {
    const entry = MONITORS.get(rootId);
    if (!entry) return;
    try {
      clearIntervalFn(entry.timer);
    } catch {
      // ignore
    }
    MONITORS.delete(rootId);
  }

  function startMonitor(swarm) {
    if (MONITORS.has(swarm.rootId)) return;
    const entry = {
      timer: null,
      lastHead: swarm.seq,
      lastMoveAt: nowFn(),
      alerts: 0,
      running: false,
    };
    const tick = async () => {
      if (entry.running || !swarm.enabled || !swarm.monitorEnabled) return;
      entry.running = true;
      try {
        refreshMemberStates(swarm);
        const live = [...swarm.members.values()].filter(
          (member) => !member.killed && member.state !== 'killed' && member.role === 'worker',
        );
        if (!live.length) return;
        if (live.some((member) => member.state === 'working')) {
          entry.alerts = 0;
          entry.lastMoveAt = nowFn();
          return;
        }
        const finished = swarm.board.some((post) => /^\s*\[done\]/iu.test(post.text ?? ''));
        if (finished) {
          entry.alerts = 0;
          return;
        }
        if (swarm.seq !== entry.lastHead) {
          entry.lastHead = swarm.seq;
          entry.lastMoveAt = nowFn();
          entry.alerts = 0;
          return;
        }
        const idleMs = nowFn() - entry.lastMoveAt;
        if (idleMs < MONITOR_STALL_MS || entry.alerts >= 3) return;
        entry.alerts += 1;
        const tail = swarm.board.slice(-3).map((post) => `#${post.seq}`).join(', ') || '(none)';
        const notice = await post(
          swarm,
          'monitor',
          `@coordinator [stall] every worker is waiting and the board has not moved for ${Math.round(idleMs / 60000)} min. Last posts: ${tail}. Assign next step by @name or post [done].`,
        );
        await dispatchWakeups(swarm, 'monitor', notice, null);
        entry.lastHead = swarm.seq;
        entry.lastMoveAt = nowFn();
        await saveSwarm(swarm);
      } catch (error) {
        warn(`monitor tick failed: ${errText(error)}`);
      } finally {
        entry.running = false;
      }
    };
    entry.timer = setIntervalFn(tick, Number(overrides.monitorIntervalMs) > 0 ? Number(overrides.monitorIntervalMs) : MONITOR_INTERVAL_MS);
    try {
      entry.timer?.unref?.();
    } catch {
      // ignore
    }
    MONITORS.set(swarm.rootId, entry);
  }

  // -------------------------------------------------------------------------
  // Plugin-lifetime lifecycle listeners (registered once; disposer collected)
  // -------------------------------------------------------------------------

  function onAgentStatus(payload) {
    try {
      const agent = payload?.agent ?? (payload && (payload.session || payload.id) ? payload : null);
      const id = agentIdOf(agent);
      const location = lookupLoadedMember(id);
      if (!location) return;
      const { swarm, member } = location;
      if (!member || member.killed || member.state === 'killed') return;
      const status = typeof payload?.status === 'string' ? payload.status : agent?.status;
      const next = status === 'running' ? 'working' : 'waiting';
      if (member.state === next) {
        if (next === 'waiting' && member.activity) member.activity = null;
        return;
      }
      member.state = next;
      if (next === 'waiting') member.activity = null;
      saveSwarm(swarm).catch((error) => warn(`failed to persist agent/status change: ${errText(error)}`));
      notifyStatusWaiters(swarm, `@${member.name} is now ${next} (head #${swarm.seq})`);
    } catch (error) {
      warn(`agent/status listener failed: ${errText(error)}`);
    }
  }

  function onSubagentEnd(info) {
    try {
      const id = info?.id ?? info?.childId ?? info?.sessionId;
      const location = lookupLoadedMember(id);
      if (!location) return;
      const { swarm, member } = location;
      if (!member || member.killed || member.state === 'killed') return;
      const changed = member.state !== 'waiting' || Boolean(member.activity);
      member.state = 'waiting';
      member.activity = null;
      if (info?.stopReason) member.lastStopReason = String(info.stopReason);
      saveSwarm(swarm).catch((error) => warn(`failed to persist subagent/end change: ${errText(error)}`));
      if (changed) notifyStatusWaiters(swarm, `@${member.name} ended its run and is waiting (head #${swarm.seq})`);
    } catch (error) {
      warn(`subagent/end listener failed: ${errText(error)}`);
    }
  }

  if (typeof ctx?.on === 'function') {
    try {
      const disposeStatus = ctx.on('agent/status', onAgentStatus);
      if (typeof disposeStatus === 'function') listenerDisposers.push(disposeStatus);
    } catch (error) {
      warn(`could not subscribe to agent/status: ${errText(error)}`);
    }
    try {
      const disposeEnd = ctx.on('subagent/end', onSubagentEnd);
      if (typeof disposeEnd === 'function') listenerDisposers.push(disposeEnd);
    } catch (error) {
      warn(`could not subscribe to subagent/end: ${errText(error)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Tool definitions
  // -------------------------------------------------------------------------

  const toolSpecs = [];
  if (tools && typeof tools.register === 'function' && typeof defineTool === 'function') {
    toolSpecs.push(
      defineTool({
        name: 'swarm',
        description:
          'Manage the native swarm (root coordinator only): status, models, add (single / n copies / tasks shards / fork / workspace inherit|share|branch / channels), model (hot-switch waiting worker), kill (permanent), title, channel, narrator, monitor, cleanup.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['status', 'models', 'add', 'model', 'kill', 'title', 'channel', 'narrator', 'monitor', 'cleanup'],
            description: 'Swarm operation.',
          },
          name: { type: 'string', description: 'Worker name (add / model / kill / channel subscribe).' },
          brief: { type: 'string', description: 'For add: full self-contained assignment. For channel create: topic. For monitor: on|off.' },
          model: { type: 'string', description: 'Optional provider/model route.' },
          n: { type: 'integer', description: 'For add: spawn N copies <name>-1..<name>-N (1..16).' },
          tasks: { type: 'array', items: { type: 'string' }, description: 'For add: per-slice task list (max 16).' },
          fork: { type: 'boolean', description: 'For add: true to fork parent conversation context instead of starting cold.' },
          workspace: { type: 'string', enum: ['inherit', 'share', 'branch'], description: 'Workspace mode for add (default inherit).' },
          title: { type: 'string', description: 'For title: swarm title.' },
          channel: { type: 'string', description: 'Channel name for channel action or initial brief post.' },
          op: { type: 'string', enum: ['create', 'subscribe', 'unsubscribe', 'list', 'archive'], description: 'Channel sub-operation.' },
          channels: { type: 'array', items: { type: 'string' }, description: 'For add: subscribed channels (main always included).' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          const input = args ?? {};
          const agent = exec?.agent;
          let swarm;
          try {
            swarm = await swarmOf(agent);
          } catch (error) {
            return `Failed to resolve swarm: ${errText(error)}`;
          }
          const actor = actorOf(swarm, agent);
          if (!actor) return 'Unknown agent: only registered swarm participants can use swarm tools.';
          if (!actor.isRoot) {
            return 'Only the root coordinator can use the `swarm` management tool. Members may only use post_message, read_board, and swarm_wait.';
          }

          const action = typeof input.action === 'string' ? input.action : '';
          const validActions = ['status', 'models', 'add', 'model', 'kill', 'title', 'channel', 'narrator', 'monitor', 'cleanup'];
          if (!validActions.includes(action)) {
            return `Unknown action "${String(input.action ?? '')}". Valid actions: ${validActions.join(', ')}.`;
          }
          if (action === 'status') return formatSwarm(swarm);
          if (action === 'models') return listRoutesText(ctx);
          if (!swarm.enabled) {
            return 'Swarm is OFF for this session. Use `/swarm on ...` in the root session to re-enable it.';
          }

          if (action === 'title') {
            const title = String(input.title ?? '').trim();
            if (title.length > MAX_TITLE_CHARS) {
              return `Title too long (${title.length} chars; max ${MAX_TITLE_CHARS}).`;
            }
            const previous = swarm.title;
            swarm.title = title;
            try {
              await saveSwarm(swarm);
            } catch (error) {
              swarm.title = previous;
              return `Failed to save swarm title: ${errText(error)}`;
            }
            return `Swarm title: "${swarm.title}"`;
          }

          if (action === 'model') {
            const rawTarget = input.name === undefined || input.name === null || String(input.name).trim() === ''
              ? 'coordinator'
              : String(input.name).trim().toLowerCase();
            if (rawTarget === 'coordinator' || rawTarget === 'root') {
              const route = parseRoute(input.model);
              const coord = getLiveRoot(swarm, agent);
              if (!route || typeof coord?.model?.select !== 'function') {
                return 'Specify `model` as provider/model to switch the coordinator model.';
              }
              try {
                coord.model.select(route);
              } catch (error) {
                return `Failed to switch coordinator model: ${errText(error)}`;
              }
              return `Coordinator model switched to ${route.provider}/${route.model}.`;
            }
            if (!NAME_RE.test(rawTarget)) {
              return `Invalid name "${String(input.name)}": lowercase a-z0-9_-, max 24 chars.`;
            }
            const target = swarm.members.get(rawTarget);
            if (!target) return `No member named @${rawTarget}.`;
            if (target.killed) return `@${rawTarget} is killed.`;
            refreshMemberStates(swarm);
            if (target.state === 'working') {
              return `@${target.name} is working; wait until it is waiting before switching its model.`;
            }
            const route = parseRoute(input.model);
            if (input.model && !route) return 'Invalid `model`; expected provider/model.';
            if (route) {
              const childAgent = getLiveAgent(target.sessionId);
              if (typeof childAgent?.model?.select === 'function') {
                try {
                  childAgent.model.select(route);
                } catch (error) {
                  return `Failed to switch @${target.name}'s model: ${errText(error)}`;
                }
              } else {
                const previousModel = target.model;
                target.model = String(input.model);
                try {
                  await saveSwarm(swarm);
                } catch (error) {
                  target.model = previousModel;
                  return `Failed to save @${target.name}'s model: ${errText(error)}`;
                }
                return `@${target.name} model recorded as ${target.model}, but the member is offline so it was not applied to a live agent.`;
              }
            }
            const previous = target.model;
            target.model = input.model ? String(input.model) : null;
            try {
              await saveSwarm(swarm);
            } catch (error) {
              target.model = previous;
              return `Failed to save @${target.name}'s model: ${errText(error)}`;
            }
            return `@${target.name} model set to ${target.model ?? 'coordinator model'}.`;
          }

          if (action === 'kill') {
            const rawTarget = typeof input.name === 'string' ? input.name.trim().toLowerCase() : '';
            if (!rawTarget) return 'kill requires a member `name`.';
            const member = swarm.members.get(rawTarget);
            if (!member) return `No member named @${rawTarget}.`;
            if (member.killed) return `@${member.name} is already killed.`;
            refreshMemberStates(swarm);
            const liveRoot = getLiveRoot(swarm, agent);
            const stopResult = await attemptStop(swarm, member.sessionId, liveRoot);
            const lines = [];
            member.killed = true;
            member.state = 'killed';
            member.activity = null;
            swarm.killedNames.add(member.name);
            for (const chan of swarm.channels.values()) {
              chan.subscribers = (chan.subscribers ?? []).filter((name) => name !== member.name);
            }
            if (stopResult.ok && !stopResult.stillRunning) {
              member.lastStopError = null;
            } else {
              const reason = stopResult.reason || 'stopChild failed';
              member.lastStopError = { at: new Date(nowFn()).toISOString(), message: reason };
              lines.push(`Warning: could not confirm @${member.name} stopped: ${reason}`);
              report.failureReason = reason;
            }
            if (member.workspaceMeta) {
              const path = member.workspaceMeta.path;
              if (!stopResult.ok || stopResult.stillRunning) {
                const reason = stopResult.reason
                  || (stopResult.stillRunning ? 'subagent is still running; workspace kept' : 'subagent was not stopped; workspace kept');
                recordCleanupFailure(member, path, reason);
                lines.push(`Workspace KEPT: ${path} — ${reason}`);
              } else {
                const result = await cleanupWorkspace(member.workspaceMeta);
                if (result.removed) {
                  member.workspaceMeta = null;
                  clearWorkspaceStatus(member);
                  const branchNote = result.branchKept && result.branch ? ` (named branch preserved: ${result.branch})` : '';
                  lines.push(`Workspace removed: ${path}${branchNote}`);
                } else if (result.dirty) {
                  recordDirtyKept(member, result.path || path, result.reason);
                  lines.push(`Workspace KEPT (dirty): ${result.path || path} — ${result.reason}`);
                } else {
                  recordCleanupFailure(member, result.path || path, `workspace cleanup failed: ${result.reason}`);
                  lines.push(`Workspace cleanup FAILED: ${result.path || path} — ${result.reason}`);
                }
              }
            }
            let saveError = '';
            try {
              await saveSwarm(swarm);
            } catch (error) {
              saveError = errText(error);
              lines.push(`State save failed: ${saveError}`);
            }
            try {
              await post(swarm, 'coordinator', `@${member.name} killed.`, 'main');
            } catch (error) {
              warn(`could not post kill notice: ${errText(error)}`);
            }
            notifyStatusWaiters(swarm, `@${member.name} was killed (head #${swarm.seq})`);
            const stopWarning = !stopResult.ok || stopResult.stillRunning ? ' (stop not confirmed)' : '';
            return [`Killed @${member.name} (permanent; name cannot be reused).${stopWarning}`, ...lines].join('\n');
          }

          if (action === 'channel') {
            const op = String(input.op ?? 'list').toLowerCase();
            const validOps = ['create', 'subscribe', 'unsubscribe', 'list', 'archive'];
            if (!validOps.includes(op)) {
              return `Unknown channel op "${String(input.op ?? '')}". Valid ops: ${validOps.join(', ')}.`;
            }
            if (op === 'list') {
              if (!swarm.channels.size) return 'No extra channels. Only #main exists.';
              return [...swarm.channels.values()]
                .map((chan) => `#${chan.id} · ${chan.topic || '(no topic)'} · ${chan.subscribers.length} member(s)${chan.archived ? ' · archived' : ''}`)
                .join('\n');
            }
            const rawChannel = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : '';
            if (!rawChannel) return `channel op "${op}" requires \`channel\`.`;
            if (op === 'create') {
              if (rawChannel === 'main') return '#main always exists.';
              if (!CHANNEL_RE.test(rawChannel)) {
                return `Invalid channel name "#${rawChannel}": lowercase a-z, digits and '-', starting with a letter, max 24 chars.`;
              }
              if (RESERVED_CHANNELS.has(rawChannel)) return `Invalid channel name "#${rawChannel}": reserved.`;
              if (swarm.channels.has(rawChannel)) return `#${rawChannel} already exists.`;
              const topic = String(input.brief ?? '').trim();
              if (topic.length > MAX_TOPIC_CHARS) {
                return `Channel topic too long (${topic.length} chars; max ${MAX_TOPIC_CHARS}).`;
              }
              const chan = {
                id: rawChannel,
                name: rawChannel,
                topic,
                subscribers: [],
                archived: false,
                created_by: 'coordinator',
              };
              swarm.channels.set(rawChannel, chan);
              try {
                await saveSwarm(swarm);
              } catch (error) {
                swarm.channels.delete(rawChannel);
                return `Failed to save #${rawChannel}: ${errText(error)}`;
              }
              return `#${rawChannel} created.`;
            }
            if (!CHANNEL_RE.test(rawChannel)) {
              return `Invalid channel name "#${rawChannel}".`;
            }
            const chan = swarm.channels.get(rawChannel);
            if (!chan) return `No channel #${rawChannel}.`;
            if (op === 'archive') {
              if (chan.archived) return `#${rawChannel} is already archived.`;
              chan.archived = true;
              try {
                await saveSwarm(swarm);
              } catch (error) {
                chan.archived = false;
                return `Failed to archive #${rawChannel}: ${errText(error)}`;
              }
              return `#${rawChannel} archived.`;
            }
            const rawTarget = typeof input.name === 'string' ? input.name.trim().toLowerCase() : '';
            if (!rawTarget) return `channel op "${op}" requires a member \`name\`.`;
            if (rawTarget === 'coordinator' || rawTarget === 'root') {
              return 'The coordinator already sees every channel; no subscription is needed.';
            }
            if (!NAME_RE.test(rawTarget)) return `Invalid name "${String(input.name)}": lowercase a-z0-9_-, max 24 chars.`;
            const member = swarm.members.get(rawTarget);
            if (!member) return `No member named @${rawTarget}.`;
            if (member.killed) return `@${rawTarget} is killed.`;
            if (op === 'subscribe') {
              if (chan.archived) return `Channel #${rawChannel} is archived.`;
              const previousChannels = [...(member.channels ?? [])];
              const previousSubs = [...chan.subscribers];
              if (!member.channels) member.channels = [];
              if (!member.channels.includes(rawChannel)) member.channels.push(rawChannel);
              if (!chan.subscribers.includes(member.name)) chan.subscribers.push(member.name);
              try {
                await saveSwarm(swarm);
              } catch (error) {
                member.channels = previousChannels;
                chan.subscribers = previousSubs;
                return `Failed to subscribe @${member.name} to #${rawChannel}: ${errText(error)}`;
              }
              return `@${member.name} subscribed to #${rawChannel}.`;
            }
            // unsubscribe
            const previousChannels = [...(member.channels ?? [])];
            const previousSubs = [...chan.subscribers];
            member.channels = (member.channels ?? []).filter((c) => c !== rawChannel);
            chan.subscribers = chan.subscribers.filter((n) => n !== member.name);
            try {
              await saveSwarm(swarm);
            } catch (error) {
              member.channels = previousChannels;
              chan.subscribers = previousSubs;
              return `Failed to unsubscribe @${member.name} from #${rawChannel}: ${errText(error)}`;
            }
            return `@${member.name} unsubscribed from #${rawChannel}.`;
          }

          if (action === 'monitor') {
            const mode = String(input.brief ?? 'on').trim().toLowerCase() || 'on';
            if (!['on', 'off'].includes(mode)) return `monitor expects brief "on" or "off" (got "${String(input.brief)}").`;
            const previous = swarm.monitorEnabled;
            if (mode === 'on') {
              swarm.monitorEnabled = true;
              startMonitor(swarm);
            } else {
              swarm.monitorEnabled = false;
              stopMonitor(swarm.rootId);
            }
            try {
              await saveSwarm(swarm);
            } catch (error) {
              swarm.monitorEnabled = previous;
              if (previous) startMonitor(swarm);
              else stopMonitor(swarm.rootId);
              return `Failed to save monitor state: ${errText(error)}`;
            }
            return mode === 'on'
              ? 'Monitor ON: checks every 60s for >=3m idle stalls.'
              : 'Monitor OFF.';
          }

          if (action === 'cleanup') {
            const report = await stopAllAndCleanup(swarm, agent);
            if (report.stopped.length) {
              notifyStatusWaiters(swarm, `Cleanup stopped: ${report.stopped.map((n) => `@${n}`).join(', ')} (head #${swarm.seq})`);
            }
            let saveError = '';
            try {
              await saveSwarm(swarm);
            } catch (error) {
              saveError = errText(error);
            }
            const lines = [];
            if (report.failures.length) {
              lines.push(`Cleanup incomplete (${report.failures.length} problem(s)):`);
            } else if (report.kept.some((item) => item.dirty)) {
              lines.push('Cleanup finished; dirty workspaces were preserved:');
            } else {
              lines.push('Cleanup complete.');
            }
            lines.push(...cleanupReportLines(report));
            if (saveError) lines.push(`State save failed: ${saveError}`);
            return lines.join('\n');
          }

          if (action === 'narrator') {
            refreshMemberStates(swarm);
            if ([...swarm.members.values()].some((member) => member.role === 'narrator' && !member.killed)) {
              return 'A narrator is already active.';
            }
            const rawName = input.name === undefined || input.name === null || String(input.name).trim() === ''
              ? 'narrator'
              : String(input.name).trim().toLowerCase();
            if (!NAME_RE.test(rawName)) {
              return `Invalid name "${String(input.name)}": lowercase a-z0-9_-, max 24 chars.`;
            }
            if (RESERVED_NAMES.has(rawName)) return `Invalid name "@${rawName}": "all", "coordinator" and "root" are reserved.`;
            if (swarm.killedNames.has(rawName)) return `@${rawName} was killed and cannot be reused.`;
            if (swarm.members.has(rawName)) return `@${rawName} already exists.`;
            if (input.model) {
              if (!parseRoute(input.model)) return 'Invalid `model`; expected provider/model.';
            }
            const viewPath = swarmFile(swarm, 'view.json');
            const nPrompt = [
              'You are the narrator for this swarm. Never call `post_message`, never edit project code.',
              `Write ONLY \`${viewPath}\` to keep the Overview current. Do not write outside your swarm directory.`,
              NARRATOR_SCHEMA,
              'Loop: `read_board{since:N, channel:"*"}` -> rewrite view.json when changed -> `swarm_wait{since:N, mentions_only:false}`.',
            ].join('\n\n');
            let activation;
            try {
              activation = await spawnFn(ctx, {
                parent: agent,
                label: 'narrator: swarm Overview writer',
                text: nPrompt,
                model: input.model,
                signal: exec?.signal,
              });
            } catch (error) {
              return `Failed to spawn narrator @${rawName}: ${errText(error)}`;
            }
            const sid = activation?.childId ?? activation?.id ?? activation?.sessionId ?? null;
            if (!sid) return `Failed to spawn narrator @${rawName}: spawn returned no child session id.`;
            const live = getLiveAgent(String(sid));
            const state = live ? (live.status === 'running' ? 'working' : 'waiting') : 'working';
            const member = {
              name: rawName,
              sessionId: String(sid),
              parentSessionId: agentIdOf(agent) || swarm.rootId,
              addedBy: 'coordinator',
              role: 'narrator',
              state,
              model: input.model ? String(input.model) : null,
              workspaceMode: 'inherit',
              workspaceMeta: null,
              lastReadSeq: swarm.seq,
              killed: false,
              channels: [],
              activity: null,
              lastWakeError: null,
            };
            swarm.members.set(rawName, member);
            try {
              await saveSwarm(swarm);
            } catch (error) {
              swarm.members.delete(rawName);
              const stopResult = await attemptStop(swarm, member.sessionId, getLiveRoot(swarm, agent));
              const stopNote = stopResult.ok && !stopResult.stillRunning ? '' : `; child stop also not confirmed: ${stopResult.reason}`;
              return `Failed to save narrator state: ${errText(error)}${stopNote}`;
            }
            return `Narrator @${rawName} started (writes view.json, never posts). View path: ${viewPath}`;
          }

          if (action === 'add') {
            // ---- validation (no state mutation before all checks pass) ----
            const rawName = typeof input.name === 'string' ? input.name.trim().toLowerCase() : '';
            if (!rawName) return 'add requires a member `name`.';
            if (!NAME_RE.test(rawName)) {
              return `Invalid name "${String(input.name)}": lowercase a-z0-9_-, must start with a-z0-9, max 24 chars.`;
            }
            if (RESERVED_NAMES.has(rawName)) {
              return `Invalid name "@${rawName}": "all", "coordinator" and "root" are reserved.`;
            }
            let slices;
            if (Array.isArray(input.tasks) && input.tasks.length) {
              if (input.tasks.length > MAX_ADD_SLICES) {
                return `Too many task slices (${input.tasks.length}; max ${MAX_ADD_SLICES}).`;
              }
              for (let index = 0; index < input.tasks.length; index += 1) {
                if (typeof input.tasks[index] !== 'string' || !input.tasks[index].trim()) {
                  return `Invalid task slice #${index + 1}: must be a non-empty string.`;
                }
              }
              slices = input.tasks.map((task) => task.trim());
            } else {
              const count = input.n === undefined ? 1 : Number(input.n);
              if (!Number.isInteger(count) || count < 1 || count > MAX_ADD_SLICES) {
                return `Invalid n "${String(input.n)}": integer 1..${MAX_ADD_SLICES} required.`;
              }
              slices = Array.from({ length: count }, () => null);
            }
            const multi = slices.length > 1;
            const memberNames = slices.map((_, index) => (multi ? `${rawName}-${index + 1}` : rawName));
            for (const memberName of memberNames) {
              if (!NAME_RE.test(memberName)) {
                return `Invalid member name "@${memberName}": lowercase a-z0-9_-, must start with a-z0-9, max 24 chars.`;
              }
              if (RESERVED_NAMES.has(memberName)) {
                return `Invalid name "@${memberName}": "all", "coordinator" and "root" are reserved.`;
              }
              if (swarm.killedNames.has(memberName)) return `@${memberName} was killed and cannot be reused.`;
              if (swarm.members.has(memberName)) return `@${memberName} already exists.`;
            }
            const baseBrief = typeof input.brief === 'string'
              ? input.brief.trim()
              : input.brief === undefined || input.brief === null
                ? ''
                : String(input.brief).trim();
            const briefs = slices.map((slice) => [baseBrief, slice ? `Assigned slice: ${slice}` : ''].filter(Boolean).join('\n\n'));
            for (let index = 0; index < briefs.length; index += 1) {
              if (!briefs[index]) return 'add requires a non-empty `brief`.';
              if (briefs[index].length > MAX_BRIEF_CHARS) {
                return `Brief for @${memberNames[index]} is too long (${briefs[index].length} chars; max ${MAX_BRIEF_CHARS}).`;
              }
            }
            const wsMode = input.workspace ?? 'inherit';
            if (!['inherit', 'share', 'branch'].includes(wsMode)) {
              return `Invalid workspace mode "${String(wsMode)}": expected inherit, share, or branch.`;
            }
            if (input.model) {
              const route = parseRoute(input.model);
              if (!route) return 'Invalid `model`; expected provider/model.';
            }
            const requestedChannels = [];
            if (input.channels !== undefined) {
              if (!Array.isArray(input.channels)) return '`channels` must be an array of channel names.';
              for (const rawChannel of input.channels) {
                if (typeof rawChannel !== 'string' || !rawChannel.trim()) {
                  return '`channels` entries must be non-empty channel names.';
                }
                const channelName = rawChannel.trim().toLowerCase();
                if (channelName === 'main') continue;
                if (!CHANNEL_RE.test(channelName)) return `Invalid channel name "#${channelName}".`;
                const chan = swarm.channels.get(channelName);
                if (!chan) return `No channel #${channelName}.`;
                if (chan.archived) return `Channel #${channelName} is archived.`;
                if (!requestedChannels.includes(channelName)) requestedChannels.push(channelName);
              }
            }
            let firstChannel = requestedChannels[0] || 'main';
            if (input.channel !== undefined && input.channel !== null && String(input.channel).trim() !== '') {
              firstChannel = String(input.channel).trim().toLowerCase();
              if (firstChannel !== 'main') {
                if (!CHANNEL_RE.test(firstChannel)) return `Invalid channel name "#${firstChannel}".`;
                const chan = swarm.channels.get(firstChannel);
                if (!chan) return `No channel #${firstChannel}.`;
                if (chan.archived) return `Channel #${firstChannel} is archived.`;
              }
            }
            if (firstChannel !== 'main' && !requestedChannels.includes(firstChannel)) requestedChannels.push(firstChannel);
            const joinedChannels = requestedChannels;

            // ---- spawn all children first; nothing is registered on failure ----
            const liveRoot = getLiveRoot(swarm, agent);
            const spawned = [];
            const rollbackReport = { stops: [], stopped: [], workspaces: [], kept: [], failures: [] };

            const rollback = async (extra) => {
              // Stop already-spawned children (in spawn order) before cleanup.
              for (const item of spawned) {
                const stopResult = await attemptStop(swarm, item.sessionId, liveRoot);
                if (!stopResult.ok || stopResult.stillRunning) {
                  const reason = stopResult.reason || 'subagent still running after stopChild';
                  rollbackReport.stops.push({ name: item.memberName, ok: false, reason });
                  rollbackReport.failures.push({ name: item.memberName, phase: 'stop', reason });
                } else {
                  rollbackReport.stops.push({ name: item.memberName, ok: true });
                }
                if (item.wsMeta) {
                  if (!stopResult.ok || stopResult.stillRunning) {
                    const reason = stopResult.reason || 'subagent is still running; workspace kept';
                    rollbackReport.workspaces.push({ name: item.memberName, path: item.wsMeta.path, kept: true, ok: false, reason });
                    rollbackReport.kept.push({ name: item.memberName, path: item.wsMeta.path, dirty: false, reason });
                    rollbackReport.failures.push({ name: item.memberName, phase: 'workspace', path: item.wsMeta.path, reason });
                  } else {
                    const result = await cleanupWorkspace(item.wsMeta);
                    rollbackReport.workspaces.push({ name: item.memberName, ...result });
                    if (!result.removed) {
                      rollbackReport.kept.push({
                        name: item.memberName,
                        path: result.path || item.wsMeta.path,
                        dirty: Boolean(result.dirty),
                        reason: result.reason,
                      });
                      if (!result.dirty) {
                        rollbackReport.failures.push({ name: item.memberName, phase: 'workspace', path: result.path || item.wsMeta.path, reason: result.reason });
                      }
                    }
                  }
                }
              }
              if (extra) rollbackReport.workspaces.push(extra);
              return rollbackReport;
            };

            for (let index = 0; index < memberNames.length; index += 1) {
              const memberName = memberNames[index];
              const brief = briefs[index];
              let wsMeta = null;
              if (wsMode !== 'inherit') {
                try {
                  wsMeta = await createWorkspaceFn(ctx, agent, memberName, wsMode, exec?.signal);
                } catch (error) {
                  const report = await rollback();
                  return [
                    `Failed to create workspace for @${memberName}: ${errText(error)}`,
                    'No member or channel subscription was left behind.',
                    ...(report.workspaces.length || report.stops.length ? ['Rollback cleanup:', ...cleanupReportLines(report)] : []),
                  ].join('\n');
                }
                if (!wsMeta || typeof wsMeta !== 'object' || !wsMeta.path) {
                  const report = await rollback();
                  return [
                    `Failed to create workspace for @${memberName}: workspace helper returned no path.`,
                    'No member or channel subscription was left behind.',
                    ...(report.workspaces.length || report.stops.length ? ['Rollback cleanup:', ...cleanupReportLines(report)] : []),
                  ].join('\n');
                }
                wsMeta = { ...wsMeta, mode: wsMeta.mode || wsMode };
              }
              const firstMessage = [
                `You are @${memberName}, a swarm worker${swarm.title ? ` in "${swarm.title}"` : ''}.`,
                'Added by @coordinator. Coordinator is @coordinator.',
                wsMeta ? `Isolated workspace (${wsMode}): ${wsMeta.path}` : '',
                '',
                'Brief:',
                brief,
                '',
                'Rules:',
                '- Use `read_board{since:N}` to read the shared board; the footer gives `next_since`.',
                '- Post findings/handoffs with `post_message`, naming only the next `@peer` or `@coordinator`.',
                '- Start your final completion post with `[done]` after the `@mention`.',
                '- Call `swarm_wait{since:N}` when waiting.',
              ].filter(Boolean).join('\n');

              let activation;
              let spawnError = null;
              try {
                activation = await spawnFn(ctx, {
                  parent: agent,
                  label: `${memberName}: ${brief.slice(0, 60)}`,
                  text: firstMessage,
                  cwd: wsMeta?.path,
                  fork: Boolean(input.fork),
                  model: input.model,
                  signal: exec?.signal,
                });
              } catch (error) {
                spawnError = `Failed to spawn @${memberName}: ${errText(error)}`;
              }
              const sid = activation?.childId ?? activation?.id ?? activation?.sessionId ?? null;
              if (!spawnError && !sid) spawnError = `Failed to spawn @${memberName}: spawn returned no child session id.`;

              if (spawnError) {
                let ownCleanup = null;
                if (wsMeta) {
                  const result = await cleanupWorkspace(wsMeta);
                  ownCleanup = { name: memberName, ...result };
                }
                const report = await rollback(ownCleanup);
                return [
                  spawnError,
                  'No member or channel subscription was left behind.',
                  ...(report.workspaces.length || report.stops.length ? ['Rollback cleanup:', ...cleanupReportLines(report)] : []),
                ].join('\n');
              }
              spawned.push({ memberName, sessionId: String(sid), wsMeta, brief });
            }

            // ---- all children exist: persist briefs, members, subscriptions ----
            const postedEntries = [];
            try {
              for (let index = 0; index < spawned.length; index += 1) {
                const entry = await post(swarm, 'coordinator', `@${spawned[index].memberName} ${spawned[index].brief}`, firstChannel, {
                  notify: false,
                });
                spawned[index].entrySeq = entry.seq;
                postedEntries.push(entry);
              }
            } catch (error) {
              const report = await rollback();
              return [
                `Failed to record worker brief on the board: ${errText(error)}`,
                'No member or channel subscription was left behind.',
                ...(report.workspaces.length || report.stops.length ? ['Rollback cleanup:', ...cleanupReportLines(report)] : []),
              ].join('\n');
            }

            for (const item of spawned) {
              const live = getLiveAgent(item.sessionId);
              const state = live ? (live.status === 'running' ? 'working' : 'waiting') : 'working';
              const member = {
                name: item.memberName,
                sessionId: item.sessionId,
                parentSessionId: agentIdOf(agent) || swarm.rootId,
                addedBy: 'coordinator',
                role: 'worker',
                state,
                model: input.model ? String(input.model) : null,
                workspaceMode: wsMode,
                workspaceMeta: item.wsMeta,
                lastReadSeq: item.entrySeq,
                killed: false,
                channels: [...joinedChannels],
                activity: null,
                lastWakeError: null,
              };
              swarm.members.set(member.name, member);
              for (const channelName of joinedChannels) {
                const chan = swarm.channels.get(channelName);
                if (chan && !chan.subscribers.includes(member.name)) chan.subscribers.push(member.name);
              }
            }

            try {
              await saveSwarm(swarm);
            } catch (error) {
              for (const item of spawned) {
                swarm.members.delete(item.memberName);
                for (const chan of swarm.channels.values()) {
                  chan.subscribers = chan.subscribers.filter((name) => name !== item.memberName);
                }
              }
              const report = await rollback();
              return [
                `Failed to save swarm state after spawning workers: ${errText(error)}`,
                'No member or channel subscription was left behind.',
                ...(report.workspaces.length || report.stops.length ? ['Rollback cleanup:', ...cleanupReportLines(report)] : []),
              ].join('\n');
            }

            for (const entry of postedEntries) notifyPostWaiters(swarm, entry);
            return `Added ${spawned.map((item) => `@${item.memberName}`).join(', ')}.\n\n${formatSwarm(swarm)}`;
          }

          return `Unknown action "${action}".`;
        },
      }),
    );

    toolSpecs.push(
      defineTool({
        name: 'post_message',
        description: 'Post to the swarm board. `@name`, `@all`, `@#channel`, or `@coordinator` wakes matching active recipients.',
        parameters: {
          text: { type: 'string', required: true, description: 'Message content (non-empty, max 20000 chars).' },
          channel: { type: 'string', description: 'Optional channel (defaults to main).' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          const input = args ?? {};
          let swarm;
          try {
            swarm = await swarmOf(exec?.agent);
          } catch (error) {
            return `Failed to resolve swarm: ${errText(error)}`;
          }
          const actor = actorOf(swarm, exec?.agent);
          if (!actor) return 'Unknown agent: only registered swarm participants can post.';
          if (!swarm.enabled) return 'Swarm is OFF for this session. Use `/swarm on` in the root session to re-enable it.';
          if (!actor.isRoot) {
            if (actor.member.killed) return `@${actor.member.name} is killed and cannot post.`;
            if (actor.member.role === 'narrator') return 'Narrator members observe only and cannot post to the board.';
          }
          const text = typeof input.text === 'string' ? input.text.trim() : String(input.text ?? '').trim();
          if (!text) return 'Message is empty; nothing was posted.';
          if (text.length > MAX_TEXT_CHARS) {
            return `Message too long (${text.length} chars; max ${MAX_TEXT_CHARS}). Nothing was posted.`;
          }
          const channelName = input.channel === undefined || input.channel === null || String(input.channel).trim() === ''
            ? 'main'
            : String(input.channel).trim().toLowerCase();
          if (channelName !== 'main') {
            if (!CHANNEL_RE.test(channelName)) return `Invalid channel name "#${String(input.channel)}".`;
            const chan = swarm.channels.get(channelName);
            if (!chan) return `No channel #${channelName}.`;
            if (chan.archived) return `Channel #${channelName} is archived.`;
            if (!canAccessChannel(swarm, actor, channelName)) {
              return `@${actor.name} is not a member of #${channelName}. Nothing was posted.`;
            }
          }

          let entry;
          try {
            entry = await post(swarm, actor.name, text, channelName);
          } catch (error) {
            return `Post failed: ${errText(error)}`;
          }
          if (!actor.isRoot) actor.member.lastReadSeq = Math.max(actor.member.lastReadSeq ?? 0, entry.seq);
          else swarm.coordinatorReadSeq = Math.max(swarm.coordinatorReadSeq, entry.seq);

          let wakeResult = { woken: [], failed: [], throttled: [] };
          if (swarm.enabled) {
            wakeResult = await dispatchWakeups(swarm, actor.name, entry, exec?.agent, exec?.signal);
          }
          let saveError = '';
          try {
            await saveSwarm(swarm);
          } catch (error) {
            saveError = errText(error);
          }
          const parts = [`Posted #${entry.seq} as @${actor.name}.`];
          const wakeText = formatWakeSummary(wakeResult);
          if (wakeText) parts.push(wakeText);
          if (saveError) parts.push(`State save failed: ${saveError}`);
          return parts.join(' ');
        },
      }),
    );

    toolSpecs.push(
      defineTool({
        name: 'read_board',
        description: 'Read swarm board posts after `since` (supports `limit`), or pass `status: true` for roster state. Returns has_more/next_since.',
        parameters: {
          since: { type: 'integer', description: 'Return posts with seq > since (default 0).' },
          limit: { type: 'integer', description: 'Max posts (default 100, max 500).' },
          channel: { type: 'string', description: 'Specific channel or "*" for all channels visible to you.' },
          status: { type: 'boolean', description: 'If true, return roster status summary.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          const input = args ?? {};
          let swarm;
          try {
            swarm = await swarmOf(exec?.agent);
          } catch (error) {
            return `Failed to resolve swarm: ${errText(error)}`;
          }
          const actor = actorOf(swarm, exec?.agent);
          if (!actor) return 'Unknown agent: only registered swarm participants can read the board.';
          if (input.status) return formatSwarm(swarm);

          const sinceRaw = Number(input.since);
          const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
          const limitRaw = Number(input.limit);
          const limit = Number.isFinite(limitRaw) && limitRaw > 0
            ? Math.min(Math.max(Math.floor(limitRaw), 1), MAX_READ_LIMIT)
            : DEFAULT_READ_LIMIT;
          const mine = allowedChannels(swarm, actor);
          const reqChannelRaw = input.channel === undefined || input.channel === null ? '' : String(input.channel).trim().toLowerCase();
          let reqChannel = reqChannelRaw || null;
          if (reqChannel && reqChannel !== '*') {
            if (reqChannel !== 'main') {
              if (!CHANNEL_RE.test(reqChannel)) return `Invalid channel name "#${String(input.channel)}".`;
              if (!swarm.channels.has(reqChannel)) return `No channel #${reqChannel}.`;
              if (!mine.includes('*') && !mine.includes(reqChannel)) {
                return `@${actor.name} is not a member of #${reqChannel}.`;
              }
            }
          }

          const filtered = swarm.board.filter((entry) => {
            if (entry.seq <= since) return false;
            const entryChannel = entry.channel || 'main';
            if (!reqChannel) return entryIsVisible(swarm, actor.name, mine, entry);
            if (reqChannel === '*') return entryIsVisible(swarm, actor.name, mine, entry);
            if (reqChannel === 'main') return entryChannel === 'main';
            if (entryChannel !== reqChannel) return false;
            // An explicit channel the caller belongs to (or a wildcard role)
            // shows the whole channel; otherwise only posts that call on them.
            return mine.includes('*') || mine.includes(reqChannel) || entryIsVisible(swarm, actor.name, mine, entry);
          });
          const slice = filtered.slice(0, limit);
          const hasMore = filtered.length > slice.length;
          const nextSince = slice.length ? slice.reduce((max, entry) => Math.max(max, entry.seq), 0) : since;

          let cursorError = '';
          if (nextSince > since) {
            if (actor.isRoot) {
              if (nextSince > swarm.coordinatorReadSeq) {
                swarm.coordinatorReadSeq = nextSince;
                try {
                  await saveSwarm(swarm);
                } catch (error) {
                  cursorError = errText(error);
                }
              }
            } else if (actor.member) {
              if (nextSince > (actor.member.lastReadSeq ?? 0)) {
                actor.member.lastReadSeq = nextSince;
                try {
                  await saveSwarm(swarm);
                } catch (error) {
                  cursorError = errText(error);
                }
              }
            }
          }

          const footer = [
            `has_more: ${hasMore}`,
            `next_since: ${nextSince}`,
            `returned: ${slice.length}`,
            `head: ${swarm.seq}`,
            ...(cursorError ? [`cursor save failed: ${cursorError}`] : []),
          ].join('\n');
          if (!slice.length) {
            return `(no posts after #${since}; head is #${swarm.seq})\n${footer}`;
          }
          return `${slice.map(formatPost).join('\n\n')}\n\n${footer}`;
        },
      }),
    );

    toolSpecs.push(
      defineTool({
        name: 'swarm_wait',
        description: 'Wait at zero token cost until a matching post arrives after `since`, or a member status changes, or timeout.',
        parameters: {
          since: { type: 'integer', required: true, description: 'Highest seq already seen.' },
          mentions_only: { type: 'boolean', description: 'Default true: wake only for @you, @all, or @#your-channel.' },
          timeout_ms: { type: 'integer', description: 'Timeout in ms (default 120000, min 10, max 600000).' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          const input = args ?? {};
          let swarm;
          try {
            swarm = await swarmOf(exec?.agent);
          } catch (error) {
            return `Failed to resolve swarm: ${errText(error)}`;
          }
          const actor = actorOf(swarm, exec?.agent);
          if (!actor) return 'Unknown agent: only registered swarm participants can wait on the board.';
          if (!swarm.enabled) return 'Swarm is OFF for this session. Use `/swarm on` in the root session to re-enable it.';
          if (!actor.isRoot && actor.member.killed) return `@${actor.member.name} is killed and cannot wait on the board.`;
          refreshMemberStates(swarm);

          const sinceRaw = Number(input.since);
          const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
          const mentionsOnly = input.mentions_only !== false;
          const timeoutRaw = Number(input.timeout_ms);
          const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0
            ? Math.min(Math.max(Math.floor(timeoutRaw), MIN_WAIT_MS), MAX_WAIT_MS)
            : DEFAULT_WAIT_MS;

          const waiter = {
            name: actor.name,
            since,
            mentionsOnly,
            channels: allowedChannels(swarm, actor),
            finish: null,
          };
          const ready = matchingPostsForWaiter(swarm, waiter);
          if (ready.length) return formatWaitPosts(ready);

          const outcome = await new Promise((resolveWait) => {
            let settled = false;
            let timer = null;
            let abortHandler = null;
            const finish = (value) => {
              if (settled) return;
              settled = true;
              if (timer !== null) clearTimeout(timer);
              swarm.waiters.delete(waiter);
              if (abortHandler && exec?.signal?.removeEventListener) {
                try {
                  exec.signal.removeEventListener('abort', abortHandler);
                } catch {
                  // ignore
                }
              }
              resolveWait(value);
            };
            waiter.finish = finish;
            timer = setTimeout(() => finish({ kind: 'timeout' }), timeout);
            abortHandler = () => finish({ kind: 'aborted' });
            if (exec?.signal) {
              if (exec.signal.aborted) {
                finish({ kind: 'aborted' });
                return;
              }
              try {
                exec.signal.addEventListener('abort', abortHandler, { once: true });
              } catch {
                // ignore unsupported signal
              }
            }
            swarm.waiters.add(waiter);
          });

          if (outcome.kind === 'posts') return formatWaitPosts(outcome.posts);
          if (outcome.kind === 'status') return `(swarm status: ${outcome.text}; head is #${swarm.seq})`;
          if (outcome.kind === 'aborted') return `(wait aborted after #${since}; head is #${swarm.seq})`;
          return `(no matching post after #${since} within ${timeout}ms; head is #${swarm.seq})`;
        },
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Dynamic prompt text (root & enabled => coordinator; registered worker)
  // -------------------------------------------------------------------------

  function promptForMember(saved, id) {
    if (!saved || !saved.enabled) return '';
    if (typeof saved.rootId === 'string' && saved.rootId === id) return COORDINATOR_PROMPT;
    const members = saved.members && typeof saved.members === 'object' ? saved.members : {};
    for (const [name, member] of Object.entries(members)) {
      if (name === 'coordinator' || !member || typeof member !== 'object') continue;
      const sid = member.sessionId ?? member.conversation_id ?? '';
      if (sid !== id) continue;
      if (member.killed || member.state === 'killed') return '';
      if (member.role === 'narrator') return '';
      return WORKER_PROMPT;
    }
    return '';
  }

  function promptTextFor(context) {
    if (disposed) return '';
    const agent = context?.agent ?? (context && (context.session || context.id) ? context : null);
    const id = agentIdOf(agent);
    if (!id) return '';

    const loadedRoot = SWARMS.get(id);
    if (loadedRoot) {
      return loadedRoot.enabled ? COORDINATOR_PROMPT : '';
    }
    for (const swarm of SWARMS.values()) {
      const member = memberBySession(swarm, id);
      if (member) {
        if (!swarm.enabled || member.killed || member.role !== 'worker') return '';
        return WORKER_PROMPT;
      }
    }

    // Not loaded in memory yet (e.g. first turn after a plugin reload): read
    // members.json synchronously without mutating state.
    let rootId = '';
    try {
      rootId = rootIdOf(ctx, agent) || '';
    } catch {
      rootId = '';
    }
    if (rootId) {
      const saved = readJsonFileSync(join(swarmDirFor(rootId), 'members.json'));
      if (saved) {
        const text = promptForMember(saved, id);
        if (text) return text;
        if (saved.rootId === id || rootId === id) {
          if (saved.enabled && rootId === id) return COORDINATOR_PROMPT;
          if (!saved.enabled || saved.rootId === id) return '';
        }
      }
    }
    // Fallback scan for restored children whose rootOf no longer resolves.
    let entries = [];
    try {
      entries = readdirSync(swarmDir, { withFileTypes: true });
    } catch {
      return '';
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const saved = readJsonFileSync(join(swarmDir, entry.name, 'members.json'));
      if (!saved || !saved.enabled) continue;
      if (typeof saved.rootId === 'string' && saved.rootId === id) return COORDINATOR_PROMPT;
      const text = promptForMember(saved, id);
      if (text) return text;
    }
    return '';
  }

  // -------------------------------------------------------------------------
  // /swarm command
  // -------------------------------------------------------------------------

  async function handleCommand(payload = {}) {
    const { agent, rawInput } = payload;
    let swarm;
    try {
      swarm = await swarmOf(agent);
    } catch (error) {
      return { kind: 'error', text: `Failed to resolve swarm: ${errText(error)}` };
    }
    const actor = actorOf(swarm, agent);
    if (!actor || !actor.isRoot) {
      return { kind: 'error', text: '/swarm can only be controlled from the root coordinator session.' };
    }

    const raw = String(rawInput ?? '').trim();
    const [head, ...rest] = raw.split(/\s+/u).filter(Boolean);
    const sub = (head ?? '').toLowerCase();

    if (sub === 'off') {
      const wasEnabled = swarm.enabled;
      swarm.enabled = false;
      swarm.monitorEnabled = false;
      stopMonitor(swarm.rootId);
      let report;
      try {
        report = await stopAllAndCleanup(swarm, agent);
      } catch (error) {
        report = { stops: [], stopped: [], workspaces: [], kept: [], failures: [{ name: '*', phase: 'stop', reason: errText(error) }] };
      }
      notifyStatusWaiters(swarm, 'Swarm turned OFF; wait cancelled.');
      let saveError = '';
      try {
        await saveSwarm(swarm);
      } catch (error) {
        saveError = errText(error);
      }
      const lines = [
        `Swarm OFF for this session. Board history kept on disk${wasEnabled ? '' : ' (was already OFF)'}. Tools stay registered globally but are disabled for this root.`,
      ];
      if (report.stopped.length) lines.push(`Stopped: ${report.stopped.map((n) => `@${n}`).join(', ')}`);
      if (report.workspaces.length) lines.push('Workspace cleanup:');
      lines.push(...cleanupReportLines(report));
      if (report.failures.length) {
        lines.push(`Cleanup incomplete (${report.failures.length} problem(s)) — see details above.`);
      } else if (report.kept.some((item) => item.dirty)) {
        const keptPaths = report.kept.filter((item) => item.dirty).map((item) => `${item.path}`).join(', ');
        lines.push(`Dirty workspace(s) preserved: ${keptPaths}`);
      }
      if (saveError) lines.push(`State save failed: ${saveError}`);
      return { kind: report.failures.length || saveError ? 'error' : 'success', text: lines.join('\n') };
    }

    if (sub === 'status') {
      return { kind: 'success', text: formatSwarm(swarm) };
    }

    if (sub === 'board') {
      const limit = Math.max(1, Math.min(Number(rest[0]) || 20, 100));
      const posts = swarm.board.slice(-limit);
      return {
        kind: 'success',
        text: posts.length
          ? posts.map((post) => `#${post.seq} @${post.agent}: ${post.text.slice(0, 160)}`).join('\n')
          : '(empty board)',
      };
    }

    const explicitTask = sub === 'on' ? rest.join(' ').trim() : raw;
    if (explicitTask.length > MAX_TEXT_CHARS) {
      return { kind: 'error', text: `Task too long (${explicitTask.length} chars; max ${MAX_TEXT_CHARS}). Swarm not enabled.` };
    }
    const previous = {
      enabled: swarm.enabled,
      openRequested: swarm.openRequested,
      openRequestId: swarm.openRequestId,
      monitorEnabled: swarm.monitorEnabled,
      title: swarm.title,
    };
    if (!toolsMounted) {
      try {
        mount?.('swarm', toolSpecs, promptTextFor);
        toolsMounted = true;
      } catch (error) {
        return { kind: 'error', text: `Failed to mount swarm tools: ${errText(error)}` };
      }
    }
    swarm.enabled = true;
    swarm.openRequested = true;
    // Every explicit /swarm enable is a new UI-open request. A persistent
    // boolean alone could only auto-open the tab once in the lifetime of a
    // session; an increasing id lets the client claim each new request once.
    swarm.openRequestId = (Number.isSafeInteger(previous.openRequestId) && previous.openRequestId > 0 ? previous.openRequestId : 0) + 1;
    swarm.monitorEnabled = true;
    startMonitor(swarm);

    if (!explicitTask) {
      try {
        await saveSwarm(swarm);
      } catch (error) {
        swarm.enabled = previous.enabled;
        swarm.openRequested = previous.openRequested;
        swarm.openRequestId = previous.openRequestId;
        swarm.monitorEnabled = previous.monitorEnabled;
        if (!previous.enabled) stopMonitor(swarm.rootId);
        return { kind: 'error', text: `Swarm ON failed: state save failed: ${errText(error)}` };
      }
      return {
        kind: 'success',
        text: 'Swarm ON — 原生蜂群已开启，右侧栏 Swarm 面板已唤醒（下一条直接发任务即由 Coordinator 拆单派工；查状态用 /swarm status，关闭用 /swarm off）。',
      };
    }

    const task = explicitTask;
    swarm.title = task.length > MAX_TITLE_CHARS ? task.slice(0, MAX_TITLE_CHARS) : task;
    try {
      if (swarm.board.length === 0) {
        await post(
          swarm,
          'coordinator',
          `[kickoff] ${task}\n\nWaiting for coordinator to split work into non-colliding pieces and add workers.`,
          'main',
          { notify: false },
        );
      }
      await saveSwarm(swarm);
    } catch (error) {
      swarm.enabled = previous.enabled;
      swarm.openRequested = previous.openRequested;
      swarm.openRequestId = previous.openRequestId;
      swarm.monitorEnabled = previous.monitorEnabled;
      swarm.title = previous.title;
      if (!previous.enabled) stopMonitor(swarm.rootId);
      return { kind: 'error', text: `Swarm ON failed: ${errText(error)}` };
    }

    const liveRoot = getLiveRoot(swarm, agent) ?? agent;
    const steerText = [
      `[agy /swarm] Swarm active: ${task}`,
      '',
      'You are the coordinator:',
      '1. Set title if needed: `swarm{action:"title", title:"..."}`.',
      '2. Split into non-colliding pieces and spawn workers with `swarm{action:"add", name:"...", brief:"..."}` (use `workspace:"share"` for parallel editors).',
      `3. Write \`${swarmFile(swarm, 'plan.json')}\` (\`{"goal":{"title":"...","line":"..."},"tasks":{"worker":"..."},"threads":[{"id":"t-1","title":"...","goal":"...","tasks":["worker"]}]}\`) so the AGY Swarm Overview & Honeycomb Hive map group your workers cleanly.`,
      '4. Wait via `swarm_wait{since:N}` instead of polling.',
    ].join('\n');
    let woken = false;
    let wakeError = '';
    try {
      woken = Boolean(steerFn(createUserMessage, liveRoot, steerText, '/swarm', { asUser: true }));
    } catch (error) {
      wakeError = errText(error);
      woken = false;
    }
    if (!woken) {
      const reason = wakeError || 'steerAgent returned false (root agent cannot be steered)';
      swarm.coordinatorWakeError = { seq: swarm.seq, at: new Date(nowFn()).toISOString(), message: reason };
      try {
        await saveSwarm(swarm);
      } catch {
        // best effort
      }
      return {
        kind: 'error',
        text: `Swarm ON — "${task}" (state saved), but waking the coordinator failed: ${reason}. Tools: swarm, post_message, read_board, swarm_wait.`,
      };
    }
    return { kind: 'success', text: `Swarm ON — "${task}". Tools: swarm, post_message, read_board, swarm_wait.` };
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  async function disposeAll() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      disposed = true;
      for (const dispose of listenerDisposers.splice(0)) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      for (const rootId of [...MONITORS.keys()]) stopMonitor(rootId);
      const reports = [];
      const active = [...SWARMS.values()];
      for (const swarm of active) {
        notifyStatusWaiters(swarm, 'Swarm manager is disposing; wait cancelled.');
      }
      // Global phase 1: stop every active subagent of every root before any
      // isolated workspace is touched.
      const phases = new Map();
      for (const swarm of active) {
        try {
          phases.set(swarm, await stopMembersPhase(swarm, swarm.rootAgentRef));
        } catch (error) {
          phases.set(swarm, {
            error: errText(error),
            stops: new Map(),
            report: { stops: [], stopped: [], workspaces: [], kept: [], failures: [{ name: '*', phase: 'stop', reason: errText(error) }] },
          });
        }
      }
      // Global phase 2: only now process isolated workspaces.
      for (const swarm of active) {
        const phase = phases.get(swarm);
        const report = phase.report;
        if (!phase.error) {
          try {
            await cleanupWorkspacesPhase(swarm, phase.stops, report);
          } catch (error) {
            report.failures.push({ name: '*', phase: 'workspace', reason: errText(error) });
            for (const member of swarm.members.values()) {
              if (member.workspaceMeta?.path) {
                report.kept.push({ name: member.name, path: member.workspaceMeta.path, dirty: false, reason: 'cleanup phase failed; workspace kept' });
              }
            }
          }
        } else {
          // Stop state is unknown: keep every workspace and report it.
          for (const member of swarm.members.values()) {
            if (!member.workspaceMeta?.path) continue;
            report.kept.push({ name: member.name, path: member.workspaceMeta.path, dirty: false, reason: 'stop phase failed; workspace kept' });
          }
        }
        try {
          await saveSwarm(swarm);
        } catch (error) {
          report.failures.push({ name: '*', phase: 'save', reason: `state save failed: ${errText(error)}` });
        }
        reports.push({ rootId: swarm.rootId, ...report });
      }
      return reports;
    })();
    return disposePromise;
  }

  // Recover enabled swarms before the first prompt is assembled. Tools stay
  // lazy when no root has an enabled swarm; one global mount covers all roots
  // because every tool resolves its caller's root at execution time.
  async function recoverEnabled() {
    let entries;
    try {
      entries = await readdir(swarmDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(`could not scan swarm state during recovery: ${errText(error)}`);
      return [];
    }
    const restored = [];
    for (const entry of entries) {
      if (disposed) break;
      if (!entry.isDirectory()) continue;
      let saved;
      try {
        saved = JSON.parse(await readFile(join(swarmDir, entry.name, 'members.json'), 'utf8'));
      } catch (error) {
        if (error?.code !== 'ENOENT') warn(`could not read state for ${entry.name}: ${errText(error)}`);
        continue;
      }
      if (!saved || saved.enabled !== true) continue;
      const rootId = typeof saved.rootId === 'string' ? saved.rootId.trim() : '';
      if (!rootId || safeDirName(rootId) !== entry.name) {
        warn(`stale or mismatched swarm state directory skipped: ${entry.name}`);
        continue;
      }
      try {
        const swarm = await ensureSwarm(rootId);
        if (swarm.enabled) restored.push(rootId);
      } catch (error) {
        warn(`could not restore swarm ${rootId}: ${errText(error)}`);
      }
    }
    if (disposed) return restored;
    if (restored.length && !toolsMounted) {
      try {
        mount?.('swarm', toolSpecs, promptTextFor);
        toolsMounted = true;
      } catch (error) {
        warn(`could not mount restored swarm tools: ${errText(error)}`);
      }
    }
    return restored;
  }

  const ready = recoverEnabled().catch((error) => {
    warn(`swarm recovery failed: ${errText(error)}`);
    return [];
  });

  return {
    toolSpecs,
    handleCommand,
    promptTextFor,
    disposeAll,
    ready,
  };
}
