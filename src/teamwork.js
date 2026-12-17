/**
 * Antigravity Teamwork (`/teamwork`) — Stigmergic Markdown blackboard pipeline.
 *
 * Matches AGY's `customizations/builtin/teamwork/`:
 * - Authoritative Markdown blackboard at workspace root:
 *     `.swarm_blackboard_<task>.md` / `.swarm_blackboard_<stage>_<task>.md` / `.pipeline_blackboard_<task>.md`
 * - Per-agent scratch metadata under `.agents/teamwork/<agent>/`
 * - Single-writer `updater` (`swarm_blackboard_updater`), read-only `follower`s
 *   writing `output_<name>.md`, optional `interviewer` unless `[skip-interview]`,
 *   and independent `verify` (`armed_critic` / `victory_auditor`) gate.
 *
 * Hardened orchestration state:
 * - Per-root state persisted asynchronously (atomic write) under the supplied
 *   `stateDir` or `<workspace>/.agents/teamwork/.state`.
 * - `/teamwork off` is per-root state only; tool registration is a one-time
 *   global mount that stays in place and rejects calls while disabled.
 * - Every mutating tool call requires the root coordinator identity.
 *
 * @module dsh-agy-native/teamwork
 */

import { access, appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  agentIdOf,
  rootIdOf,
  safeGet,
  slug,
  spawnChild,
  steerAgent,
  wakeSubagent,
  workspaceOf,
} from './host.js';

const STATE_VERSION = 1;

const ROLE_BY_ACTION = {
  interviewer: 'interviewer',
  updater: 'updater',
  add: 'follower',
  verify: 'verifier',
};

const TEAMWORK_PROTOCOL = [
  '## Teamwork Blackboard Pipeline (active)',
  '',
  'You are the **teamwork orchestrator** (root session). State lives on disk at the workspace root, NOT in chat:',
  '- `.swarm_blackboard_<task>.md` (or `.swarm_blackboard_<stage>_<task>.md`) — authoritative board',
  '- `.agents/teamwork/<agent>/` — per-agent metadata (`plan.md`, `progress.md`, `handoff.md`)',
  '',
  '### Strict Role Split',
  '1. `teamwork{action:"init", brief:"<goal>"}` — creates the board (never overwrites an existing one).',
  '2. `teamwork{action:"interviewer", brief:"<what to clarify>"}` — one interviewer instance; it writes `handoff.md` only.',
  '3. Spawn the sole active writer: `teamwork{action:"updater", brief:"<what to update on the board>"}`. Only the updater may edit the central board; followers and verifiers never edit it.',
  '4. Partition work by path-prefix `lane` and spawn followers: `teamwork{action:"add", name, lane, brief}`; each writes `output_<name>.md` at the workspace root and stays inside its lane.',
  '5. Always verify independently: `teamwork{action:"verify", brief:"<claims to verify>"}` spawns a fresh verifier instance and writes a verdict (`output_<name>.md`).',
  '6. Continue an existing member on its SAME session: `teamwork{action:"followup", name, brief:"<remaining gap>"}`; use `teamwork{action:"kill", name}` only to stop a member permanently.',
  '',
  '### Rules',
  '- `interviewer`, `updater` and `verify` require a non-empty `brief`; only `add` falls back to the team task.',
  '- Member names are unique and permanent: a killed name can never be reused. Only one active (working) updater is allowed.',
  '- `teamwork{action:"stage", name:"<stage>"}` switches to a new stage board and appends a transition note to the old board without overwriting it.',
  '- Every role must report completion: write the required report file and end the final message with `[done] status=<...> summary=<...>`; if blocked end with `[blocked] reason=<...>`.',
].join('\n');

export function boardFilename(task, stage) {
  const t = slug(task);
  return stage ? `.swarm_blackboard_${slug(stage)}_${t}.md` : `.swarm_blackboard_${t}.md`;
}

export function renderInitialBlackboard({ task, goal, workspace }) {
  return [
    `# Swarm Blackboard — ${task}`,
    '',
    '> Authoritative state. ONLY the blackboard updater writes this file.',
    '> Followers read it to orient and write their outputs to `output_<name>.md`.',
    '',
    '## Goal',
    '',
    goal,
    '',
    '## Workspace',
    '',
    `\`${workspace}\``,
    '',
    '## Swarm Trajectory',
    '',
    '```mermaid',
    'graph TD',
    `    root["${task}"]`,
    '```',
    '',
    '## Nodes',
    '',
    '| Node | Role | Status | Output |',
    '| --- | --- | --- | --- |',
    '',
    '## Milestones',
    '',
    '- [started] blackboard initialized',
    '',
  ].join('\n');
}

function renderStageBlackboard({ task, goal, workspace, stage, previousBoard }) {
  const base = renderInitialBlackboard({ task, goal, workspace });
  return `${base}\n> Stage \`${stage}\`${previousBoard ? ` continued from \`${previousBoard}\`` : ''}.\n`;
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function createTeamworkManager(ctx, deps = {}) {
  const { defineTool, createUserMessage, mount, stateDir } = deps;
  // `unmount` is intentionally never used here: tool registration is global and
  // idempotent, while off is per-root state. Kept in the signature for compat.
  const spawn = typeof deps.spawnChild === 'function' ? deps.spawnChild : spawnChild;
  const wake = typeof deps.wakeSubagent === 'function' ? deps.wakeSubagent : wakeSubagent;

  const tools = safeGet(ctx, 'tools');
  const agentsSvc = safeGet(ctx, 'agents');

  /** @type {Map<string, object>} */
  const TEAMS = new Map();
  /** @type {Map<string, Promise<object>>} */
  const LOADING = new Map();
  let mountedOnce = false;
  let tmpCounter = 0;

  // ------------------------------------------------------------------ state

  function freshTeam(rootId, workspace, stateFile) {
    const now = new Date().toISOString();
    return {
      rootId,
      stateFile,
      enabled: false,
      task: '',
      stage: '',
      goal: '',
      workspace,
      doneCommand: '',
      skipInterview: false,
      members: new Map(),
      killedNames: new Set(),
      board: { file: '', history: [] },
      createdAt: now,
      updatedAt: now,
      loadError: null,
      persistChain: Promise.resolve(),
    };
  }

  function hydrateTeam(saved, rootId, workspace, stateFile) {
    const team = freshTeam(rootId, workspace, stateFile);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return team;
    if (saved.rootId && saved.rootId !== rootId) return team;
    team.enabled = Boolean(saved.enabled);
    if (typeof saved.task === 'string') team.task = saved.task;
    if (typeof saved.stage === 'string') team.stage = saved.stage;
    if (typeof saved.goal === 'string') team.goal = saved.goal;
    if (typeof saved.workspace === 'string' && saved.workspace) team.workspace = saved.workspace;
    if (typeof saved.doneCommand === 'string') team.doneCommand = saved.doneCommand;
    team.skipInterview = Boolean(saved.skipInterview);
    if (typeof saved.createdAt === 'string') team.createdAt = saved.createdAt;
    if (typeof saved.updatedAt === 'string') team.updatedAt = saved.updatedAt;
    if (saved.members && typeof saved.members === 'object') {
      for (const [name, raw] of Object.entries(saved.members)) {
        if (!raw || typeof raw !== 'object') continue;
        const member = { ...raw, name };
        member.killed = Boolean(raw.killed) || raw.state === 'killed';
        if (!member.role) member.role = 'follower';
        if (!member.state) member.state = member.killed ? 'killed' : 'waiting';
        if (member.killed) member.state = 'killed';
        team.members.set(name, member);
        if (member.killed) team.killedNames.add(name);
      }
    }
    if (Array.isArray(saved.killedNames)) {
      for (const name of saved.killedNames) if (typeof name === 'string' && name) team.killedNames.add(name);
    }
    if (saved.board && typeof saved.board === 'object') {
      team.board = {
        file: typeof saved.board.file === 'string' ? saved.board.file : '',
        history: Array.isArray(saved.board.history) ? saved.board.history.filter((h) => h && typeof h === 'object') : [],
      };
    }
    return team;
  }

  function serializeTeam(team) {
    team.updatedAt = new Date().toISOString();
    return JSON.stringify(
      {
        version: STATE_VERSION,
        rootId: team.rootId,
        enabled: Boolean(team.enabled),
        task: team.task,
        stage: team.stage,
        goal: team.goal,
        workspace: team.workspace,
        doneCommand: team.doneCommand,
        skipInterview: Boolean(team.skipInterview),
        createdAt: team.createdAt,
        updatedAt: team.updatedAt,
        board: {
          file: team.board?.file ?? '',
          history: Array.isArray(team.board?.history) ? team.board.history : [],
        },
        members: Object.fromEntries(team.members),
        killedNames: [...team.killedNames],
      },
      null,
      2,
    );
  }

  function safeComponent(value) {
    return (
      String(value ?? '')
        .replace(/[^A-Za-z0-9._-]/gu, '_')
        .replace(/^\.+/u, '_')
        .slice(0, 48) || 'root'
    );
  }

  function stateFileFor(rootId, workspace) {
    const base = stateDir ? resolve(String(stateDir)) : join(workspace, '.agents', 'teamwork', '.state');
    const hash = createHash('sha1').update(String(rootId ?? '')).digest('hex').slice(0, 10);
    return join(base, `team-${safeComponent(rootId)}-${hash}.json`);
  }

  async function atomicWrite(file, data) {
    await mkdir(dirname(file), { recursive: true });
    tmpCounter += 1;
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${tmpCounter}.tmp`;
    try {
      await writeFile(tmp, data, { encoding: 'utf8' });
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** Queue one atomic snapshot write. Never rejects; reports {ok,error}. */
  function persist(team) {
    const data = serializeTeam(team);
    const run = team.persistChain
      .then(() => atomicWrite(team.stateFile, data))
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error: String(error?.message ?? error) }),
      );
    team.persistChain = run.then(() => {});
    return run;
  }

  function saveWarning(result) {
    return result.ok ? '' : `\n[state save failed: ${result.error}]`;
  }

  async function teamOf(agent) {
    const rootId = rootIdOf(ctx, agent);
    const existing = TEAMS.get(rootId);
    if (existing) return existing;
    const inflight = LOADING.get(rootId);
    if (inflight) return inflight;
    const workspace = resolve(workspaceOf(ctx, agent));
    const stateFile = stateFileFor(rootId, workspace);
    const loading = (async () => {
      let team = freshTeam(rootId, workspace, stateFile);
      try {
        const raw = await readFile(stateFile, 'utf8');
        team = hydrateTeam(JSON.parse(raw), rootId, workspace, stateFile);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          const message = String(error?.message ?? error);
          team.loadError = message;
          try {
            ctx.logger?.warn?.(`[agy-native] teamwork state load failed for ${rootId}: ${message}`);
          } catch {
            /* logger must never break loading */
          }
        }
      }
      TEAMS.set(rootId, team);
      return team;
    })();
    LOADING.set(rootId, loading);
    try {
      return await loading;
    } finally {
      LOADING.delete(rootId);
    }
  }

  // ------------------------------------------------------------- identities

  function isRootCaller(agent) {
    if (!agent) return false;
    if (agent?.session?.header?.origin === 'subagent') return false;
    const id = agentIdOf(agent);
    return Boolean(id) && id === rootIdOf(ctx, agent);
  }

  function refreshStates(team) {
    if (!agentsSvc || typeof agentsSvc.get !== 'function') return false;
    let changed = false;
    for (const member of team.members.values()) {
      if (member.killed || member.state === 'killed') {
        if (member.state !== 'killed') {
          member.state = 'killed';
          changed = true;
        }
        continue;
      }
      if (!member.sessionId) continue;
      let live;
      try {
        live = agentsSvc.get(member.sessionId);
      } catch {
        continue; // keep last known state when lookup throws
      }
      const next = live?.status === 'running' ? 'working' : 'waiting';
      if (member.state !== next) {
        member.state = next;
        changed = true;
      }
    }
    return changed;
  }

  function findMember(team, rawName) {
    const raw = String(rawName ?? '').trim();
    if (!raw) return null;
    if (team.members.has(raw)) return team.members.get(raw);
    const key = slug(raw.replace(/^@/u, ''), 24);
    return team.members.get(key) ?? null;
  }

  function allocateName(team, role, rawName) {
    const explicit = rawName !== undefined && rawName !== null && String(rawName).trim() !== '';
    const baseRaw = explicit ? String(rawName).trim() : role === 'follower' ? 'follower' : role;
    const base = slug(baseRaw, 24);
    if (!base) return { ok: false, error: 'Invalid member name.' };
    const isFree = (name) => !team.members.has(name) && !team.killedNames.has(name);
    const takenMessage = (name) => {
      const existing = team.members.get(name);
      if (team.killedNames.has(name) || existing?.killed || existing?.state === 'killed') {
        return `@${name} was killed and its name cannot be reused.`;
      }
      return `@${name} already exists; choose a different name.`;
    };
    if (explicit) {
      if (!isFree(base)) return { ok: false, error: takenMessage(base) };
      return { ok: true, name: base };
    }
    if (isFree(base)) return { ok: true, name: base };
    for (let i = 2; i <= 999; i += 1) {
      const candidate = `${base}-${i}`;
      if (isFree(candidate)) return { ok: true, name: candidate };
    }
    return { ok: false, error: `No free member name available for ${base}.` };
  }

  function normalizeLane(rawLane, workspace) {
    if (rawLane === undefined || rawLane === null) return { ok: true, lane: null };
    let lane = String(rawLane).trim();
    if (!lane) return { ok: false, error: 'lane must be a non-empty workspace-relative path prefix.' };
    lane = lane.replace(/\\/gu, '/');
    if (lane.startsWith('/') || lane.startsWith('~') || /^[A-Za-z]:/u.test(lane)) {
      return { ok: false, error: 'lane must be workspace-relative; absolute paths are not allowed.' };
    }
    const rawParts = lane.split('/');
    if (rawParts.some((part) => part === '..')) {
      return { ok: false, error: 'lane must not contain ".." path segments.' };
    }
    const parts = rawParts.filter((part) => part !== '' && part !== '.');
    if (!parts.length) return { ok: false, error: 'lane must name a path prefix inside the workspace.' };
    lane = parts.join('/');
    const abs = resolve(workspace, lane);
    if (!isInside(workspace, abs) || abs === workspace) {
      return { ok: false, error: 'lane escapes the workspace.' };
    }
    return { ok: true, lane };
  }

  // --------------------------------------------------------------- boards

  function boardPaths(team, workspace) {
    const rel = team.board?.file || boardFilename(team.task, team.stage);
    const abs = resolve(workspace, rel);
    if (!isInside(workspace, abs) || abs === workspace) throw new Error(`unsafe blackboard path: ${rel}`);
    return { rel, abs };
  }

  async function initBoard(team, agent, args) {
    const workspace = resolve(team.workspace || workspaceOf(ctx, agent));
    team.workspace = workspace;
    if (!team.task) {
      team.task = String(args.name || args.brief || 'task').trim().slice(0, 60) || 'task';
    }
    if (args.brief !== undefined && String(args.brief).trim()) team.goal = String(args.brief).trim();
    if (!team.goal) team.goal = team.task;
    const rel = boardFilename(team.task, team.stage);
    const abs = resolve(workspace, rel);
    if (!isInside(workspace, abs) || abs === workspace) {
      return { ok: false, error: `unsafe blackboard path: ${abs}` };
    }
    try {
      await mkdir(workspace, { recursive: true });
      await mkdir(join(workspace, '.agents', 'teamwork', 'orchestrator'), { recursive: true });
      await writeFile(abs, renderInitialBlackboard({ task: team.task, goal: team.goal, workspace }), {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        if (!team.board?.file) team.board = { ...(team.board ?? {}), file: rel, history: [...(team.board?.history ?? [])] };
        return { ok: true, existed: true, abs, rel };
      }
      return { ok: false, error: `Failed to create blackboard ${abs}: ${String(error?.message ?? error)}` };
    }
    team.board = {
      file: rel,
      history: [...(team.board?.history ?? []), { event: 'init', file: rel, stage: team.stage, at: new Date().toISOString() }],
    };
    return { ok: true, existed: false, abs, rel };
  }

  async function applyStage(team, workspace, rawStage) {
    const newStage = String(rawStage ?? '').trim();
    if (!newStage) return { ok: false, error: 'stage requires a non-empty name.' };
    if (!team.task) return { ok: false, error: 'No active teamwork task yet; run `teamwork{action:"init"}` first.' };
    const oldStage = team.stage || '';
    const oldRel = team.board?.file || boardFilename(team.task, oldStage);
    const oldAbs = resolve(workspace, oldRel);
    if (!isInside(workspace, oldAbs) || oldAbs === workspace) {
      return { ok: false, error: `unsafe blackboard path: ${oldRel}` };
    }
    const newRel = boardFilename(team.task, newStage);
    const newAbs = resolve(workspace, newRel);
    if (!isInside(workspace, newAbs) || newAbs === workspace) {
      return { ok: false, error: `unsafe stage name: ${newStage}` };
    }
    if (newStage === oldStage) {
      return { ok: true, changed: false, note: `Stage already "${newStage}". Blackboard: ${newAbs}`, boardAbs: newAbs };
    }
    const now = new Date().toISOString();
    let oldExists = false;
    try {
      await access(oldAbs);
      oldExists = true;
    } catch {
      oldExists = false;
    }
    const hadBoard = oldExists || Boolean(team.board?.file);
    let created = false;
    let existed = false;
    let notedOnPrevious = false;
    if (hadBoard) {
      if (newAbs !== oldAbs) {
        try {
          await mkdir(dirname(newAbs), { recursive: true });
          await writeFile(
            newAbs,
            renderStageBlackboard({
              task: team.task,
              goal: team.goal || team.task,
              workspace,
              stage: newStage,
              previousBoard: oldRel,
            }),
            { encoding: 'utf8', flag: 'wx' },
          );
          created = true;
        } catch (error) {
          if (error?.code === 'EEXIST') {
            existed = true;
          } else {
            return { ok: false, error: `Failed to create stage blackboard ${newAbs}: ${String(error?.message ?? error)}` };
          }
        }
      }
      if (oldExists && newAbs !== oldAbs) {
        const transition = [
          '',
          '## Stage Transition',
          '',
          `- [stage] ${oldStage || '(initial)'} → ${newStage} at ${now}`,
          `- Continued on \`${newRel}\` (previous board kept intact)`,
          '',
        ].join('\n');
        try {
          await appendFile(oldAbs, transition, 'utf8');
          notedOnPrevious = true;
        } catch (error) {
          return { ok: false, error: `Failed to append stage transition to ${oldAbs}: ${String(error?.message ?? error)}` };
        }
      }
      team.board = {
        file: newRel,
        history: [
          ...(team.board?.history ?? []),
          { event: 'stage', from: oldStage, to: newStage, fromFile: oldRel, toFile: newRel, created, existed, notedOnPrevious, at: now },
        ],
      };
    }
    team.stage = newStage;
    let note = `Stage set to "${newStage}". Blackboard: ${newAbs}`;
    if (created) note += ' (new board created; previous board annotated)';
    else if (existed) note += ' (existing stage board reused; not overwritten)';
    else if (!hadBoard) note += ' (no board exists yet; `init` will create it)';
    return { ok: true, changed: true, note, boardAbs: newAbs, oldAbs, created, existed, notedOnPrevious };
  }

  function formatStatus(team, workspace) {
    const lines = [`Teamwork ${team.enabled ? 'ON' : 'OFF'}${team.task ? ` — "${team.task}"` : ''}`];
    if (team.task) {
      let board = boardFilename(team.task, team.stage);
      try {
        board = boardPaths(team, workspace).abs;
      } catch {
        board = resolve(workspace, boardFilename(team.task, team.stage));
      }
      lines.push(`Blackboard: ${board}`);
    } else {
      lines.push('Blackboard: (none yet)');
    }
    lines.push(`Stage: ${team.stage || '(initial)'} · Workspace: ${workspace}`);
    if (team.doneCommand) lines.push(`Done command: ${team.doneCommand}`);
    const all = [...team.members.values()];
    const live = all.filter((m) => !m.killed && m.state !== 'killed');
    lines.push(`Members: ${live.length} live / ${all.length} total`);
    for (const m of all) {
      lines.push(
        `  @${m.name} [${m.role}/${m.killed || m.state === 'killed' ? 'killed' : m.state}]${m.lane ? ` lane=${m.lane}` : ''}${m.sessionId ? ` session=${String(m.sessionId).slice(0, 8)}` : ''}`,
      );
    }
    if (team.loadError) lines.push(`State load warning: ${team.loadError}`);
    return lines.join('\n');
  }

  // --------------------------------------------------------------- prompts

  function buildPrompt({ team, workspace, role, memberName, brief, lane, boardAbs, metaDir, outputAbs }) {
    const done = team.doneCommand || 'project tests/checks';
    const completion = [
      '## Completion protocol (mandatory)',
      `- End your final message with \`[done] status=<...> summary=<...>\`; if you cannot finish, end with \`[blocked] reason=<...>\`.`,
      '- Never claim done without pasted command output and exact `path:line` evidence.',
    ];
    if (role === 'interviewer') {
      return [
        `You are the Teamwork interviewer for task: ${team.task}`,
        `Workspace: ${workspace}`,
        `Blackboard (read-only): ${boardAbs}`,
        `Metadata dir: ${metaDir}`,
        '',
        'Assignment (brief):',
        brief,
        '',
        '## Rules',
        '- Ask concise clarifying questions ONLY where ambiguity blocks execution; do not edit source code or the central blackboard.',
        `- Write the agreed requirements to \`${join(metaDir, 'handoff.md')}\`: Status, Goal, Decisions, Open questions, Acceptance criteria.`,
        '- Stop once requirements are unambiguous or you have reported what still needs a human decision.',
        '',
        ...completion,
        `- Required report file: \`${join(metaDir, 'handoff.md')}\`.`,
      ].join('\n');
    }
    if (role === 'updater') {
      return [
        'You are the Teamwork blackboard_updater — the SOLE writer of the central board.',
        `Workspace: ${workspace}`,
        `Blackboard (you own this file): ${boardAbs}`,
        `Task: ${team.task}`,
        `Metadata dir: ${metaDir}`,
        '',
        'Assignment (brief):',
        brief,
        '',
        '## Rules',
        '- You may ONLY edit the central blackboard file; never modify source code or any other file.',
        '- Read the board first, then update `## Nodes`, update Mermaid `graph TD` in `## Swarm Trajectory` (8-char node ids with parent edges), and append to `## Milestones` (started/blocked/done/approved).',
        '- Record real evidence for each milestone (path:line or pasted command output); do not invent progress.',
        '',
        ...completion,
        '- Completion report: append a `[done] ...` milestone to the blackboard; blocked → append `[blocked] ...`.',
      ].join('\n');
    }
    if (role === 'verifier') {
      return [
        `You are an independent Teamwork verifier for @${memberName}. Treat every claim as unproven until verified.`,
        `Workspace: ${workspace}`,
        `Blackboard (READ-ONLY): ${boardAbs}`,
        `Metadata dir: ${metaDir}`,
        `Output file (write your verdict here): ${outputAbs}`,
        '',
        'Assignment (brief):',
        brief,
        '',
        '## Rules',
        '- Do NOT edit source code or the central blackboard; this is an independent acceptance pass on a fresh instance.',
        '- Open every cited file at its exact line number.',
        `- Re-run verification (${done}) and paste the real output.`,
        '- Reject skipped tests, weakened assertions, missing `path:line`, or unverified claims.',
        `- Write your verdict to \`${outputAbs}\`: Status, Verdict (APPROVED or BLOCKED), Evidence (path:line + command output), Summary.`,
        '- End your report with APPROVED or BLOCKED.',
        '',
        ...completion,
      ].join('\n');
    }
    return [
      `You are a Teamwork follower @${memberName}.`,
      `Workspace: ${workspace}`,
      `Blackboard (READ-ONLY): ${boardAbs}`,
      `Metadata dir: ${metaDir}`,
      `Output file (write your findings here): ${outputAbs}`,
      `Lane: ${lane ? lane : 'UNASSIGNED (do not modify project files; investigate and report only)'}`,
      '',
      'Assignment (brief):',
      brief,
      '',
      '## Rules',
      lane
        ? `- Edit ONLY inside the workspace-relative lane \`${lane}\`. Do not touch any other path, and NEVER edit the central blackboard.`
        : '- No lane was assigned: do NOT modify project files or the central blackboard; only investigate and report.',
      `- Write your findings summary to \`${outputAbs}\` with sections: Status, Lane, Evidence (exact path:line and pasted command output), Summary.`,
      `- Done means: ${done} — with real command output pasted. Do not weaken tests or skip checks.`,
      '- Report results to your parent; do not spawn other agents.',
      '',
      ...completion,
    ].join('\n');
  }

  // ---------------------------------------------------------------- stop

  async function stopMember(agent, childId) {
    if (typeof deps.stopChild === 'function') return deps.stopChild(ctx, agent, childId);
    const host = await import('./host.js');
    if (typeof host.stopChild !== 'function') {
      throw new Error('host.stopChild is not available in this build');
    }
    return host.stopChild(ctx, agent, childId);
  }

  // --------------------------------------------------------------- tool

  const toolSpecs = [];
  if (tools && typeof tools.register === 'function' && typeof defineTool === 'function') {
    toolSpecs.push(
      defineTool({
        name: 'teamwork',
        description:
          'Manage blackboard pipeline: init, interviewer, updater (sole active writer), add (follower with lane), verify (independent fresh verifier), followup (same session), stage, kill, status.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['status', 'init', 'stage', 'interviewer', 'updater', 'add', 'verify', 'followup', 'kill'],
            description: 'Teamwork operation.',
          },
          name: { type: 'string', description: 'Member name (add/updater/verify/followup/kill) or stage name (stage).' },
          brief: { type: 'string', description: 'Goal/assignment (required for interviewer/updater/verify/followup; optional fallback to the team task only for add).' },
          lane: { type: 'string', description: 'Workspace-relative path prefix allowed for follower edits (no absolute paths, no "..").' },
          model: { type: 'string', description: 'Optional provider/model.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args, exec) {
          const a = args ?? {};
          const agent = exec?.agent;
          if (!agent) return 'teamwork: missing calling agent.';
          if (!isRootCaller(agent)) {
            return 'teamwork: only the root coordinator session may use this tool; subagents cannot change teamwork state.';
          }
          const team = await teamOf(agent);
          if (!team.enabled) return 'Teamwork is off. Run `/teamwork <task>` first.';
          refreshStates(team);
          const workspace = resolve(team.workspace || workspaceOf(ctx, agent));
          const act = String(a.action ?? '').trim().toLowerCase();

          if (act === 'status') {
            const pr = await persist(team);
            return formatStatus(team, workspace) + saveWarning(pr);
          }

          if (act === 'stage') {
            const res = await applyStage(team, workspace, a.name ?? a.brief);
            if (!res.ok) return res.error;
            const pr = await persist(team);
            return res.note + saveWarning(pr);
          }

          if (act === 'init') {
            const res = await initBoard(team, agent, a);
            if (!res.ok) return res.error;
            const pr = await persist(team);
            const text = res.existed
              ? `Blackboard already exists: ${res.abs} (not overwritten).`
              : `Blackboard created: ${res.abs}`;
            return text + saveWarning(pr);
          }

          if (act === 'kill') {
            const rawName = String(a.name ?? '').trim();
            if (!rawName) return 'kill requires `name`.';
            const member = findMember(team, rawName);
            if (!member) return `No member named @${rawName}.`;
            if (member.killed || member.state === 'killed') return `@${member.name} is already killed.`;
            if (member.sessionId) {
              let stopped;
              try {
                stopped = await stopMember(agent, member.sessionId);
              } catch (error) {
                return `Failed to stop @${member.name}: ${String(error?.message ?? error)}. Member left active.`;
              }
              if (stopped === false) {
                return `Failed to stop @${member.name}: stopChild reported failure. Member left active.`;
              }
            }
            member.killed = true;
            member.state = 'killed';
            member.stoppedAt = new Date().toISOString();
            team.killedNames.add(member.name);
            const pr = await persist(team);
            return `Killed @${member.name} (${member.role}). Name cannot be reused.` + saveWarning(pr);
          }

          if (act === 'followup') {
            const rawName = String(a.name ?? '').trim();
            if (!rawName) return 'followup requires `name` of an existing member.';
            const member = findMember(team, rawName);
            if (!member) return `No member named @${rawName}.`;
            if (member.killed || member.state === 'killed') return `@${member.name} is killed; spawn a new member instead.`;
            const brief = typeof a.brief === 'string' ? a.brief.trim() : '';
            if (!brief) return 'followup requires a non-empty `brief` describing what remains.';
            if (!member.sessionId) return `@${member.name} has no recorded session to wake.`;
            let ok = false;
            try {
              ok = await wake(ctx, agent, member.sessionId, `[followup from @coordinator]\n${brief}`, exec?.signal);
            } catch (error) {
              return `Failed to wake @${member.name}: ${String(error?.message ?? error)}. State unchanged.`;
            }
            if (!ok) {
              return `Failed to wake @${member.name} on its existing session (${String(member.sessionId).slice(0, 8)}); state unchanged.`;
            }
            member.state = 'working';
            member.lastBrief = brief;
            member.followups = (Number(member.followups) || 0) + 1;
            member.updatedAt = new Date().toISOString();
            const pr = await persist(team);
            return `Followed up @${member.name} on the same session ${String(member.sessionId).slice(0, 8)} (context preserved).` + saveWarning(pr);
          }

          const role = ROLE_BY_ACTION[act];
          if (!role) {
            return `Unknown or unsupported action "${a.action}". Supported: status, init, stage, interviewer, updater, add, verify, followup, kill.`;
          }

          let brief = typeof a.brief === 'string' ? a.brief.trim() : '';
          if (act === 'add') {
            if (!brief) brief = String(team.task ?? '').trim();
            if (!brief) return 'add requires a non-empty `brief` (or an active team task to fall back to).';
          } else if (!brief) {
            return `${act} requires a non-empty \`brief\`.`;
          }
          if (!team.task) return 'No active teamwork task yet; run `teamwork{action:"init"}` first.';

          if (role === 'updater') {
            refreshStates(team);
            const active = [...team.members.values()].find(
              (m) => m.role === 'updater' && !m.killed && m.state === 'working',
            );
            if (active) {
              return `An updater is already active (@${active.name}). Only one writer is permitted at a time; wait for completion, follow up on it, or kill it first.`;
            }
          }

          const allocated = allocateName(team, role, a.name);
          if (!allocated.ok) return allocated.error;
          const memberName = allocated.name;

          let lane = null;
          if (role === 'follower') {
            const normalized = normalizeLane(a.lane, workspace);
            if (!normalized.ok) return normalized.error;
            lane = normalized.lane;
          }

          let boardAbs;
          try {
            boardAbs = boardPaths(team, workspace).abs;
          } catch (error) {
            return String(error?.message ?? error);
          }
          const metaDir = join(workspace, '.agents', 'teamwork', memberName);
          const outputAbs = join(workspace, `output_${memberName}.md`);
          const prompt = buildPrompt({ team, workspace, role, memberName, brief, lane, boardAbs, metaDir, outputAbs });

          let activation;
          try {
            activation = await spawn(ctx, {
              parent: agent,
              label: `teamwork/${role}: ${brief.slice(0, 50)}`,
              text: prompt,
              model: a.model,
              signal: exec?.signal,
            });
          } catch (error) {
            return `Failed to spawn @${memberName} (${role}): ${String(error?.message ?? error)}. No member was registered.`;
          }
          const sid = activation?.childId ?? activation?.id ?? null;
          if (!sid) {
            return `Failed to spawn @${memberName} (${role}): provider returned no child session id. No member was registered.`;
          }

          const now = new Date().toISOString();
          const member = {
            name: memberName,
            role,
            sessionId: sid,
            state: 'working',
            lane,
            model: a.model ?? null,
            parentSessionId: agentIdOf(agent),
            addedBy: agentIdOf(agent),
            createdAt: now,
            updatedAt: now,
            killed: false,
            followups: 0,
            lastBrief: brief,
          };
          team.members.set(memberName, member);
          try {
            await mkdir(metaDir, { recursive: true });
          } catch {
            /* metadata dir is a convenience; the worker can create it */
          }
          const pr = await persist(team);
          return (
            `Spawned @${memberName} (${role}, session=${String(sid).slice(0, 8)}).` +
            (lane ? ` lane=${lane}` : '') +
            saveWarning(pr)
          );
        },
      }),
    );
  }

  // ------------------------------------------------------------- prompt

  function promptTextFor(context) {
    const agent = context?.agent;
    if (!agent || !isRootCaller(agent)) return '';
    const team = TEAMS.get(rootIdOf(ctx, agent));
    return team?.enabled ? TEAMWORK_PROTOCOL : '';
  }

  // ------------------------------------------------------------ mount

  function ensureMounted() {
    if (mountedOnce) return;
    if (typeof mount !== 'function') return;
    mountedOnce = true;
    try {
      mount('teamwork', toolSpecs, promptTextFor);
    } catch (error) {
      mountedOnce = false;
      throw error;
    }
  }

  // ---------------------------------------------------------- commands

  async function handleCommand({ agent, rawInput } = {}) {
    if (!isRootCaller(agent)) {
      return { kind: 'error', text: '/teamwork can only be controlled from the root session.' };
    }
    const team = await teamOf(agent);
    let raw = String(rawInput ?? '').trim();
    const skipInterview = /^\[skip-interview\]\s*/iu.test(raw);
    if (skipInterview) raw = raw.replace(/^\[skip-interview\]\s*/iu, '').trim();

    const tokens = raw.split(/\s+/u).filter(Boolean);
    const sub = (tokens[0] ?? '').toLowerCase();
    const rest = tokens.slice(1).join(' ').trim();
    const workspace = resolve(team.workspace || workspaceOf(ctx, agent));

    if (sub === 'off') {
      team.enabled = false;
      team.updatedAt = new Date().toISOString();
      const pr = await persist(team);
      if (!pr.ok) return { kind: 'error', text: `Teamwork OFF — but state save failed: ${pr.error}` };
      return { kind: 'success', text: 'Teamwork OFF. State kept; tools stay registered globally but are disabled for this session.' };
    }

    if (sub === 'stage') {
      const res = await applyStage(team, workspace, rest);
      if (!res.ok) return { kind: 'error', text: res.error };
      const pr = await persist(team);
      if (!pr.ok) return { kind: 'error', text: `${res.note}\n[state save failed: ${pr.error}]` };
      return { kind: 'success', text: res.note };
    }

    if (sub === 'done-command') {
      team.doneCommand = rest;
      team.updatedAt = new Date().toISOString();
      const pr = await persist(team);
      const text = rest ? `Done command: ${rest}` : 'Done command cleared.';
      return pr.ok ? { kind: 'success', text } : { kind: 'error', text: `${text}\n[state save failed: ${pr.error}]` };
    }

    if (sub === 'status') {
      refreshStates(team);
      const pr = await persist(team);
      return {
        kind: 'success',
        text: formatStatus(team, workspace) + saveWarning(pr),
      };
    }

    // `/teamwork`, `/teamwork on`, `/teamwork <task>`, `/teamwork [skip-interview] <task>`
    const task = sub === 'on' ? rest : raw;
    const wasEnabled = team.enabled;
    if (!wasEnabled) {
      team.task = '';
      team.stage = '';
      team.goal = '';
      team.board = { file: '', history: [] };
    }
    team.enabled = true;
    team.skipInterview = skipInterview;
    team.workspace = resolve(workspaceOf(ctx, agent));
    try {
      ensureMounted();
    } catch (error) {
      team.enabled = false;
      return { kind: 'error', text: `Failed to mount teamwork tools: ${String(error?.message ?? error)}` };
    }

    if (!task) {
      const pr = await persist(team);
      if (!pr.ok) return { kind: 'error', text: `Teamwork ON — state save failed: ${pr.error}` };
      return {
        kind: 'success',
        text: `Teamwork ON${skipInterview ? ' (skip-interview)' : ''} — 黑板流水线已开启；直接发任务并调用 \`teamwork{action:"init", brief:"..."}\` 建黑板派工（查状态用 /teamwork status，关闭用 /teamwork off）。`,
      };
    }

    if (team.task !== task) {
      team.task = task;
      team.stage = '';
      team.goal = '';
      team.board = { file: '', history: [] };
    }
    const pr = await persist(team);
    if (!pr.ok) {
      return { kind: 'error', text: `Teamwork ON — "${task}" but state save failed: ${pr.error}` };
    }
    const steered = steerAgent(
      createUserMessage,
      agent,
      [
        `[agy /teamwork${skipInterview ? ' skip-interview' : ''}] ${task}`,
        '',
        'Hand this over to the teamwork blackboard pipeline — do not solve it inline:',
        '1. `teamwork{action:"init", brief:"..."}`',
        skipInterview
          ? '2. Skip interview and start `teamwork{action:"updater", brief:"..."}`.'
          : '2. Run `teamwork{action:"interviewer", brief:"..."}` if anything is ambiguous, and start `teamwork{action:"updater", brief:"..."}`.',
        '3. Partition lanes and spawn `teamwork{action:"add", name, lane, brief}` followers, then `teamwork{action:"verify", brief:"..."}` before finishing.',
        '4. Continue any member on the same session with `teamwork{action:"followup", name, brief}`.',
      ].join('\n'),
      '/teamwork',
      { asUser: true },
    );
    if (!steered) {
      return {
        kind: 'error',
        text: `Teamwork ON — "${task}", but the kickoff message could not be steered into this session. Call \`teamwork{action:"init", brief:"..."}\` manually.`,
      };
    }
    return { kind: 'success', text: `Teamwork ON — "${task}". Board: ${boardFilename(task, '')}` };
  }

  // ------------------------------------------------------------ lifecycle

  let readyResolve;
  const ready = new Promise((resolveReady) => {
    readyResolve = resolveReady;
  });
  (async () => {
    try {
      const list = typeof agentsSvc?.list === 'function' ? await agentsSvc.list() : [];
      for (const candidate of Array.isArray(list) ? list : []) {
        if (!isRootCaller(candidate)) continue;
        let team;
        try {
          team = await teamOf(candidate);
        } catch {
          continue;
        }
        if (team.enabled) {
          try {
            ensureMounted();
          } catch {
            /* mounting retried on next explicit enable */
          }
        }
      }
    } catch {
      /* best-effort restart prefetch */
    } finally {
      readyResolve?.();
    }
  })();

  async function disposeAll() {
    await ready.catch(() => {});
    await Promise.all(
      [...TEAMS.values()].map((team) => team.persistChain.catch(() => {})),
    );
  }

  return { toolSpecs, handleCommand, promptTextFor, disposeAll, ready, TEAMWORK_PROTOCOL };
}
