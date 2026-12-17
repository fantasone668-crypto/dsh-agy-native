/**
 * Cross-module integration suite for the installed DSH 0.3.x host contract.
 *
 * The plugin bundle is loaded through its real `apply(ctx)` entry point while
 * only the host services are mocked. Tool definitions are validated against the
 * flat parameter-map shape that DSH 0.3.0 `defineTool` expects; the legacy
 * global 0.2.x package (which used JSON-Schema parameters) is intentionally not
 * imported here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { readBoardSnapshot } from '../src/board-route.js';
import { parseMentions } from '../src/host.js';

/** Mirror DSH 0.3.0 defineTool: flat `{ paramName: { type, required?, ... } }`. */
function validateToolDefinition(def) {
  if (!def || typeof def !== 'object') throw new Error('defineTool: definition must be an object');
  if (typeof def.name !== 'string' || !def.name.trim()) throw new Error('defineTool: name is required');
  if (typeof def.description !== 'string' || !def.description.trim()) {
    throw new Error(`defineTool(${def.name}): description is required`);
  }
  if (typeof def.execute !== 'function') throw new Error(`defineTool(${def.name}): execute must be a function`);
  const params = def.parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error(`defineTool(${def.name}): parameters must be a flat object`);
  }
  if (typeof params.type === 'string' || Array.isArray(params.required)) {
    throw new Error(`defineTool(${def.name}): JSON-Schema-style parameters are not accepted; use a flat map`);
  }
  for (const [key, schema] of Object.entries(params)) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || typeof schema.type !== 'string') {
      throw new Error(`defineTool(${def.name}): parameter "${key}" must be a value schema with a string type`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(params, 'action') && params.action.required !== true) {
    throw new Error(`defineTool(${def.name}): action must be declared required: true`);
  }
  if (def.output && def.output.schema && typeof def.output.render !== 'function') {
    throw new Error(`defineTool(${def.name}): output.render must be a function`);
  }
  return { ...def };
}

function createMockHarness(workspaceDir, homeDir) {
  const registeredCommands = new Map();
  const registeredTools = new Map();
  const promptSections = new Map();
  const listeners = new Map();
  const guards = [];
  const spawned = [];
  const sentMessages = [];
  const interrupted = [];
  const selectedModels = [];
  const agentsMap = new Map();
  const effectDisposers = [];
  let messageSequence = 0;

  const defineTool = (def) => validateToolDefinition(def);
  const createUserMessage = (message) => ({ id: `msg-${++messageSequence}`, role: 'user', ...message });

  function makeAgent(id, origin = 'user', initialModel = { provider: 'deepseek', model: 'planner-1' }) {
    let model = initialModel;
    const steered = [];
    const agent = {
      id,
      status: 'idle',
      session: { id, header: { origin, cwd: workspaceDir } },
      steered,
      steer: (message) => steered.push(message),
      model: {
        current: () => model,
        select: (next) => { model = next; },
      },
    };
    agentsMap.set(id, agent);
    return agent;
  }

  const rootAgent = makeAgent('root-sess-1', 'user');

  async function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      await fn(...args);
    }
  }

  const tools = {
    register: (def) => {
      validateToolDefinition(def);
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
    guard: (fn) => {
      guards.push(fn);
      return () => {
        const index = guards.indexOf(fn);
        if (index >= 0) guards.splice(index, 1);
      };
    },
  };

  const ctx = {
    // index.js resolves its host modules through ctx.loader first; hand it the
    // same 0.3.x-shaped stubs instead of any globally installed 0.2.x package.
    loader: {
      import: async (spec) => {
        if (spec === '@deepseek-ai/dsh-tools') return { defineTool };
        if (spec === '@deepseek-ai/dsh-llm') return { createUserMessage };
        throw new Error(`unexpected host module requested: ${spec}`);
      },
    },
    homePaths: { dshHome: homeDir },
    // DSH 0.3.x resolves workingDirectory.get(session); keep legacy shapes too.
    workingDirectory: {
      current: () => workspaceDir,
      get: (target) => target?.header?.cwd ?? target?._cwd ?? target?.session?.header?.cwd ?? workspaceDir,
    },
    logger: { warn: () => {}, info: () => {} },
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') effectDisposers.push(dispose);
      return dispose;
    },
    on: (event, fn) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event) ?? [];
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
      };
    },
    commands: {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    tools,
    systemPrompt: {
      section: (def) => {
        promptSections.set(def.name, def);
        return () => promptSections.delete(def.name);
      },
    },
    agents: {
      get: (id) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    subagents: {
      rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? rootAgent : agent),
      resolveMaxDepth: () => 3,
      startActivation: async (spec) => {
        const cid = `child-${spawned.length + 1}`;
        spawned.push({ cid, ...spec });
        const childAgent = makeAgent(cid, 'subagent');
        childAgent.status = 'running';
        return { childId: cid, id: cid };
      },
      sendMessage: async (sender, targetId, content) => {
        sentMessages.push({ senderId: sender?.id, targetId, content });
        return true;
      },
      interrupt: (childId, options) => {
        interrupted.push({ childId, options });
        const childAgent = agentsMap.get(childId);
        if (childAgent) childAgent.status = 'idle';
        return true;
      },
      selectModel: async (childId, selection) => {
        selectedModels.push({ childId, selection });
        return true;
      },
    },
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [{ id: 'planner-1' }, { id: 'executor-fast' }],
    },
  };

  /** Run the host's tools/post-execute hook chain around a base decision. */
  async function postExecute(exec, result, base = { kind: 'accept' }) {
    const hooks = listeners.get('tools/post-execute') ?? [];
    let next = async () => base;
    for (const hook of [...hooks].reverse()) {
      const downstream = next;
      next = () => hook(exec, result, downstream);
    }
    return next();
  }

  return {
    ctx,
    rootAgent,
    makeAgent,
    agentsMap,
    registeredCommands,
    registeredTools,
    promptSections,
    listeners,
    guards,
    spawned,
    sentMessages,
    interrupted,
    selectedModels,
    effectDisposers,
    emit,
    postExecute,
  };
}

function textOfNotice(notice) {
  if (typeof notice === 'string') return notice;
  return (notice?.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/** Text of a recorded subagent activation (`spawnChild` passes prompt blocks). */
function promptTextOf(spawn) {
  return (spawn?.prompt ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}

test('parseMentions extracts @name, @all, and @#channel', () => {
  const parsed = parseMentions('Hello @Parser, @#backend please check with @all and @#main.');
  assert.deepEqual(parsed.mentions.sort(), ['parser']);
  assert.deepEqual(parsed.channels, ['backend']);
  assert.equal(parsed.all, true);
});

test('dsh-agy-native full lifecycle across swarm, teamwork, boost, orchestrator, and commands', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-native-test-'));
  const wsDir = join(tmp, 'workspace');
  const homeDir = join(tmp, 'dsh-home');
  await mkdir(wsDir, { recursive: true });
  const h = createMockHarness(wsDir, homeDir);

  const dispose = await apply(h.ctx);
  let disposed = false;
  try {
    // ── 0. Lazy boot: commands only, zero tools or prompt sections ─────────
    assert.equal(h.registeredTools.size, 0);
    assert.equal(h.promptSections.size, 0);
    for (const cmd of [
      'swarm', 'teamwork', 'boost', 'orchestrator', 'persistent',
      'grill-me', 'btw', 'plan-agy', 'verify', 'tdd', 'code-review',
      'learn', 'run-workflow',
    ]) {
      assert.ok(h.registeredCommands.has(cmd), `missing command /${cmd}`);
    }
    assert.equal(h.registeredCommands.has('plan'), false);

    // ── 1. /swarm lifecycle ───────────────────────────────────────────────
    const swarmRes = await h.registeredCommands.get('swarm').handler({ agent: h.rootAgent, rawInput: 'build parser' });
    assert.equal(swarmRes.kind, 'success', swarmRes.text);
    assert.match(swarmRes.text, /Swarm ON — "build parser"/);
    for (const toolName of ['swarm', 'post_message', 'read_board', 'swarm_wait']) {
      assert.ok(h.registeredTools.has(toolName), `missing swarm tool ${toolName}`);
    }
    assert.ok(h.rootAgent.steered.length >= 1);
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/swarm\] Swarm active: build parser/);

    const swarmSec = h.promptSections.get('agy-native:swarm');
    assert.ok(swarmSec, 'swarm prompt section not mounted');
    assert.match(swarmSec.text({ agent: h.rootAgent }), /Native Swarm Coordinator/);

    const swarmTool = h.registeredTools.get('swarm');
    const postTool = h.registeredTools.get('post_message');
    const readTool = h.registeredTools.get('read_board');
    const waitTool = h.registeredTools.get('swarm_wait');

    const chanRes = await swarmTool.execute(
      { action: 'channel', op: 'create', channel: 'lexer', brief: 'tokenizer lane' },
      { agent: h.rootAgent },
    );
    assert.match(chanRes, /#lexer/);

    const addRes = await swarmTool.execute(
      { action: 'add', name: 'p', tasks: ['task A', 'task B'], channels: ['lexer'], fork: true },
      { agent: h.rootAgent },
    );
    assert.match(addRes, /Added @p-1, @p-2\./);
    assert.equal(h.spawned.length, 2);
    assert.equal(h.spawned[0].provider, 'fork');
    assert.match(promptTextOf(h.spawned[0]), /task A/);
    assert.match(promptTextOf(h.spawned[1]), /task B/);

    const worker1 = h.agentsMap.get(h.spawned[0].cid);
    const worker2 = h.agentsMap.get(h.spawned[1].cid);
    assert.ok(worker1 && worker2);
    assert.match(swarmSec.text({ agent: worker1 }), /Native Swarm Worker/);

    // Hot model switch is refused while the worker is running, allowed when waiting.
    const blockedSwitch = await swarmTool.execute(
      { action: 'model', name: 'p-1', model: 'deepseek/executor-fast' },
      { agent: h.rootAgent },
    );
    assert.match(blockedSwitch, /is working/);
    worker1.status = 'idle';
    await h.emit('agent/status', { agent: worker1, status: 'idle' });
    const okSwitch = await swarmTool.execute(
      { action: 'model', name: 'p-1', model: 'deepseek/executor-fast' },
      { agent: h.rootAgent },
    );
    assert.match(okSwitch, /@p-1 model set to deepseek\/executor-fast/);
    assert.equal(worker1.model.current().model, 'executor-fast');

    // @all wakes every active member; @coordinator wakes the root via steer.
    const allPost = await postTool.execute({ text: '@all sync interfaces' }, { agent: h.rootAgent });
    assert.match(allPost, /Posted #\d+ as @coordinator/);
    assert.match(allPost, /Woke @p-1, @p-2\./);

    const steersBefore = h.rootAgent.steered.length;
    const coordPost = await postTool.execute({ text: '@coordinator [done] lexer complete' }, { agent: worker1 });
    assert.match(coordPost, /Woke @coordinator\./);
    assert.equal(h.rootAgent.steered.length, steersBefore + 1);
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[board #\d+\] from @p-1: @coordinator \[done\] lexer complete/);

    const boardText = await readTool.execute({ since: 0, channel: '*' }, { agent: h.rootAgent });
    assert.match(boardText, /@coordinator \[done\] lexer complete/);
    const nextSinceMatch = boardText.match(/next_since: (\d+)/);
    assert.ok(nextSinceMatch, 'read_board must report next_since');
    const head = Number(nextSinceMatch[1]);

    // Event-driven swarm_wait resolves when a matching @mention arrives.
    const waitPromise = waitTool.execute({ since: head, timeout_ms: 5000 }, { agent: worker1 });
    await new Promise((resolve) => setImmediate(resolve));
    await postTool.execute({ text: '@p-1 check final diff' }, { agent: h.rootAgent });
    const wokenText = await waitPromise;
    assert.match(wokenText, /@p-1 check final diff/);

    // Board HTTP snapshot reads the same on-disk state.
    const snap = await readBoardSnapshot(join(homeDir, 'swarm', h.rootAgent.id), h.rootAgent.id);
    assert.equal(snap.swarm, true);
    assert.equal(snap.enabled, true);
    assert.ok(snap.edges.some((edge) => edge.from === 'p-1' && edge.to === 'coordinator'));

    // Kill stops the child and permanently retires the name.
    const killRes = await swarmTool.execute({ action: 'kill', name: 'p-2' }, { agent: h.rootAgent });
    assert.match(killRes, /Killed @p-2 \(permanent; name cannot be reused\)/);
    assert.ok(h.interrupted.some((item) => item.childId === h.spawned[1].cid));
    const reuse = await swarmTool.execute({ action: 'add', name: 'p-2', brief: 'reuse test' }, { agent: h.rootAgent });
    assert.match(reuse, /was killed and cannot be reused/);

    // /swarm off keeps the tools registered globally but disables them for this root.
    const swarmOff = await h.registeredCommands.get('swarm').handler({ agent: h.rootAgent, rawInput: 'off' });
    assert.equal(swarmOff.kind, 'success');
    assert.match(swarmOff.text, /Swarm OFF for this session/);
    assert.equal(h.registeredTools.has('swarm'), true);
    assert.equal(swarmSec.text({ agent: h.rootAgent }), '');
    const offPost = await postTool.execute({ text: '@all anyone?' }, { agent: h.rootAgent });
    assert.match(offPost, /Swarm is OFF for this session/);
    const offAdd = await swarmTool.execute({ action: 'add', name: 'q', brief: 'x' }, { agent: h.rootAgent });
    assert.match(offAdd, /Swarm is OFF for this session/);

    // ── 2. /teamwork lifecycle ────────────────────────────────────────────
    const twRes = await h.registeredCommands.get('teamwork').handler({
      agent: h.rootAgent,
      rawInput: '[skip-interview] refactor auth',
    });
    assert.equal(twRes.kind, 'success');
    assert.match(twRes.text, /Teamwork ON — "refactor auth"/);
    assert.match(twRes.text, /\.swarm_blackboard_refactor_auth\.md/);
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/teamwork skip-interview\] refactor auth/);

    const twTool = h.registeredTools.get('teamwork');
    assert.ok(twTool, 'teamwork tool not mounted');
    const twSec = h.promptSections.get('agy-native:teamwork');
    assert.ok(twSec, 'teamwork prompt section not mounted');
    assert.match(twSec.text({ agent: h.rootAgent }), /Teamwork Blackboard Pipeline/);
    assert.equal(twSec.text({ agent: worker1 }), '');

    const childTw = await twTool.execute({ action: 'status' }, { agent: worker1 });
    assert.match(childTw, /only the root coordinator session may use this tool/);

    const initOut = await twTool.execute({ action: 'init', brief: 'Refactor auth safely' }, { agent: h.rootAgent });
    assert.match(initOut, /Blackboard created: .*\.swarm_blackboard_refactor_auth\.md/);
    const boardFile = join(wsDir, '.swarm_blackboard_refactor_auth.md');
    const bbRaw = await readFile(boardFile, 'utf8');
    assert.match(bbRaw, /# Swarm Blackboard — refactor auth/);
    assert.match(bbRaw, /graph TD/);
    const initAgain = await twTool.execute({ action: 'init', brief: 'Should not overwrite' }, { agent: h.rootAgent });
    assert.match(initAgain, /Blackboard already exists: .*not overwritten/);

    const updaterNoBrief = await twTool.execute({ action: 'updater' }, { agent: h.rootAgent });
    assert.match(updaterNoBrief, /updater requires a non-empty `brief`\./);
    const verifyNoBrief = await twTool.execute({ action: 'verify' }, { agent: h.rootAgent });
    assert.match(verifyNoBrief, /verify requires a non-empty `brief`\./);

    const up1 = await twTool.execute({ action: 'updater', brief: 'update board nodes' }, { agent: h.rootAgent });
    assert.match(up1, /Spawned @updater \(updater, session=/);
    const up2 = await twTool.execute({ action: 'updater', brief: 'second writer' }, { agent: h.rootAgent });
    assert.match(up2, /Only one writer is permitted/);
    assert.match(up2, /@updater/);

    const spawnsBeforeBadLane = h.spawned.length;
    const badAbsLane = await twTool.execute({ action: 'add', name: 'escape1', lane: '/etc', brief: 'x' }, { agent: h.rootAgent });
    assert.match(badAbsLane, /lane must be workspace-relative/);
    const badDotLane = await twTool.execute({ action: 'add', name: 'escape2', lane: '../outside', brief: 'x' }, { agent: h.rootAgent });
    assert.match(badDotLane, /must not contain "\.\." path segments/);
    assert.equal(h.spawned.length, spawnsBeforeBadLane, 'rejected lane must not spawn a child');

    const addWorker = await twTool.execute(
      { action: 'add', name: 'auth_worker', lane: 'src/auth/**', brief: 'fix token' },
      { agent: h.rootAgent },
    );
    assert.match(addWorker, /Spawned @auth_worker \(follower, session=child-\d+\)\. lane=src\/auth\/\*\*/);
    const twWorkerSpawn = h.spawned.at(-1);
    assert.equal(h.spawned.length, spawnsBeforeBadLane + 1);

    const verifyOut = await twTool.execute({ action: 'verify', brief: 'audit auth changes' }, { agent: h.rootAgent });
    assert.match(verifyOut, /Spawned @verifier \(verifier, session=/);

    const followupOut = await twTool.execute(
      { action: 'followup', name: 'auth_worker', brief: 'cover refresh path' },
      { agent: h.rootAgent },
    );
    assert.match(followupOut, /Followed up @auth_worker on the same session/);
    assert.match(followupOut, /context preserved/);
    assert.equal(h.sentMessages.at(-1).targetId, twWorkerSpawn.cid);
    assert.match(h.sentMessages.at(-1).content[0].text, /cover refresh path/);

    const killVerifier = await twTool.execute({ action: 'kill', name: 'verifier' }, { agent: h.rootAgent });
    assert.match(killVerifier, /Killed @verifier \(verifier\)\. Name cannot be reused\./);
    const reuseVerifier = await twTool.execute({ action: 'add', name: 'verifier', brief: 'again' }, { agent: h.rootAgent });
    assert.match(reuseVerifier, /was killed and its name cannot be reused/);

    const twOff = await h.registeredCommands.get('teamwork').handler({ agent: h.rootAgent, rawInput: 'off' });
    assert.equal(twOff.kind, 'success');
    assert.match(twOff.text, /Teamwork OFF\. State kept/);
    assert.equal(h.registeredTools.has('teamwork'), true);
    assert.equal(twSec.text({ agent: h.rootAgent }), '');
    const offTwTool = await twTool.execute({ action: 'status' }, { agent: h.rootAgent });
    assert.match(offTwTool, /Teamwork is off\. Run `\/teamwork <task>` first\./);

    // State isolation: a second root keeps its own team while root 1 is OFF.
    const root2 = h.makeAgent('root-sess-2', 'user');
    const tw2 = await h.registeredCommands.get('teamwork').handler({ agent: root2, rawInput: 'isolated work' });
    assert.equal(tw2.kind, 'success');
    assert.equal(twSec.text({ agent: root2 }), twSec.text({ agent: root2 }));
    assert.match(twSec.text({ agent: root2 }), /Teamwork Blackboard Pipeline/);
    assert.equal(twSec.text({ agent: h.rootAgent }), '');
    const twStatus2 = await twTool.execute({ action: 'status' }, { agent: root2 });
    assert.match(twStatus2, /isolated work/);
    assert.equal((await h.registeredCommands.get('teamwork').handler({ agent: root2, rawInput: 'off' })).kind, 'success');

    // Bare `/teamwork` re-enables root 1 and a fresh init names the board from brief.
    const bareTw = await h.registeredCommands.get('teamwork').handler({ agent: h.rootAgent, rawInput: '' });
    assert.equal(bareTw.kind, 'success');
    assert.match(bareTw.text, /Teamwork ON/);
    const bareInit = await twTool.execute({ action: 'init', brief: 'Build cache layer' }, { agent: h.rootAgent });
    assert.match(bareInit, /\.swarm_blackboard_build_cache_layer\.md/);

    // ── 3. /boost lifecycle ───────────────────────────────────────────────
    const boostCmd = () => h.registeredCommands.get('boost');
    const boostEmpty = await boostCmd().handler({ agent: h.rootAgent, rawInput: '' });
    assert.equal(boostEmpty.kind, 'error');
    assert.match(boostEmpty.text, /^Usage: \/boost <task>/);
    const boostHelp = await boostCmd().handler({ agent: h.rootAgent, rawInput: 'help' });
    assert.equal(boostHelp.kind, 'success');
    assert.match(boostHelp.text, /Usage: \/boost <task>/);
    assert.equal(h.registeredTools.has('boost'), false, 'empty/help must not auto-enable boost');

    const boostRes = await boostCmd().handler({ agent: h.rootAgent, rawInput: 'fix login race' });
    assert.equal(boostRes.kind, 'success');
    assert.match(boostRes.text, /Boost ON/);
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/boost\][\s\S]*fix login race/);
    const boostTool = h.registeredTools.get('boost');
    assert.ok(boostTool, 'boost tool not mounted');
    const boostSec = h.promptSections.get('agy-native:boost');
    assert.ok(boostSec, 'boost prompt section not mounted');
    assert.match(boostSec.text({ agent: h.rootAgent }), /DeepCoder/);
    assert.match(boostSec.text({ agent: h.rootAgent }), /DeepInvestigator/);
    assert.equal(boostSec.text({ agent: root2 }), '', 'boost prompt must stay off for another root');

    const disp = await boostTool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'fix login race' },
      { agent: h.rootAgent },
    );
    assert.match(disp, /Dispatched DeepCoder as @deepcoder/);
    const firstBoostSpawn = h.spawned.at(-1);
    assert.equal(h.spawned.length, spawnsBeforeBadLane + 3);
    assert.equal(firstBoostSpawn.provider, 'spawn');
    assert.match(firstBoostSpawn.label, /DeepCoder: fix login race/);
    assert.match(promptTextOf(firstBoostSpawn), /Task: fix login race/);
    assert.equal(firstBoostSpawn.agentOptions, undefined, 'no default model configured yet');

    const fup = await boostTool.execute({ action: 'followup', name: 'deepcoder', brief: 'add concurrency test' }, { agent: h.rootAgent });
    assert.match(fup, /Sent followup to @deepcoder \(same context preserved\)/);
    assert.equal(h.sentMessages.at(-1).targetId, firstBoostSpawn.cid);
    assert.match(h.sentMessages.at(-1).content[0].text, /add concurrency test/);

    const boostStatus = await boostCmd().handler({ agent: h.rootAgent, rawInput: 'status' });
    assert.equal(boostStatus.kind, 'success');
    assert.match(boostStatus.text, /^Boost ON \(DeepCoder=inherit, DeepInvestigator=inherit\)/);

    const modelSet = await boostCmd().handler({ agent: h.rootAgent, rawInput: 'model DeepCoder deepseek/executor-fast' });
    assert.equal(modelSet.kind, 'success');
    assert.match(modelSet.text, /DeepCoder default model set to deepseek\/executor-fast/);
    assert.match(modelSet.text, /currently running @deepcoder keeps the model it started with/);
    assert.equal(h.selectedModels.length, 0, 'a running specialist is not hot-switched by the default-model command');

    const disp2 = await boostTool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'second pass' }, { agent: h.rootAgent });
    assert.match(disp2, /Dispatched DeepCoder as @deepcoder/);
    const secondBoostSpawn = h.spawned.at(-1);
    assert.notEqual(secondBoostSpawn.cid, firstBoostSpawn.cid);
    assert.deepEqual(secondBoostSpawn.agentOptions, { provider: 'deepseek', model: 'executor-fast' });

    const fup2 = await boostTool.execute({ action: 'followup', name: 'deepcoder', brief: 'check flaky retry' }, { agent: h.rootAgent });
    assert.match(fup2, /same context preserved/);
    assert.equal(h.sentMessages.at(-1).targetId, secondBoostSpawn.cid);

    const boostOff = await boostCmd().handler({ agent: h.rootAgent, rawInput: 'off' });
    assert.equal(boostOff.kind, 'success');
    assert.match(boostOff.text, /Boost OFF/);
    assert.equal(boostSec.text({ agent: h.rootAgent }), '');
    assert.equal(h.registeredTools.has('boost'), true);

    // ── 4. /orchestrator lifecycle ────────────────────────────────────────
    const orchCmd = () => h.registeredCommands.get('orchestrator');
    const orchRes = await orchCmd().handler({
      agent: h.rootAgent,
      rawInput: 'on deepseek/planner-1 deepseek/executor-fast',
    });
    assert.equal(orchRes.kind, 'success');
    assert.match(orchRes.text, /Orchestrator ON · Planner=deepseek\/planner-1 · Executor=deepseek\/executor-fast/);
    assert.match(orchRes.text, /autoReview=true/);

    const handoffTool = h.registeredTools.get('orchestrator_handoff_to_executor');
    const replanTool = h.registeredTools.get('orchestrator_request_replan');
    assert.ok(handoffTool && replanTool, 'orchestrator tools not mounted');
    const orchSec = h.promptSections.get('agy-native:orchestrator');
    assert.ok(orchSec, 'orchestrator prompt section not mounted');
    assert.match(orchSec.text({ agent: h.rootAgent }), /<orchestrator_mode phase="planning" planner="deepseek\/planner-1" executor="deepseek\/executor-fast">/);
    assert.match(orchSec.text({ agent: h.rootAgent }), /planning model/);
    assert.equal(orchSec.text({ agent: worker1 }), '');

    const blockedWrite = h.guards.map((g) => g({ agent: h.rootAgent, name: 'write_file' })).find(Boolean);
    assert.match(blockedWrite, /Plan mode is on \(planning\), and write_file changes the workspace/);
    const allowedPtc = h.guards.map((g) => g({ agent: h.rootAgent, name: 'run_code' })).find(Boolean);
    assert.equal(allowedPtc, undefined);
    const blockedReplan = h.guards.map((g) => g({ agent: h.rootAgent, name: 'orchestrator_request_replan' })).find(Boolean);
    assert.match(blockedReplan, /only available in the executing phase/);

    const handoff = await handoffTool.execute({ plan: '1. edit src/auth.ts\n2. run npm test' }, { agent: h.rootAgent });
    assert.match(handoff, /\[plan mode off\] Switched to Executor \(deepseek\/executor-fast\)/);
    assert.equal(h.rootAgent.model.current().model, 'executor-fast');
    assert.equal(h.guards.map((g) => g({ agent: h.rootAgent, name: 'write_file' })).find(Boolean), undefined);
    assert.match(orchSec.text({ agent: h.rootAgent }), /phase="executing"/);
    assert.match(orchSec.text({ agent: h.rootAgent }), /execution model/);
    const blockedHandoff = h.guards.map((g) => g({ agent: h.rootAgent, name: 'orchestrator_handoff_to_executor' })).find(Boolean);
    assert.match(blockedHandoff, /only available in planning\/reviewing phase/);

    const replan = await replanTool.execute({ reason: 'Missing token helper in src/auth.ts' }, { agent: h.rootAgent });
    assert.match(replan, /\[plan mode on\] Switched back to Planner \(deepseek\/planner-1\)/);
    assert.match(replan, /Missing token helper in src\/auth\.ts/);
    assert.equal(h.rootAgent.model.current().model, 'planner-1');
    assert.match(orchSec.text({ agent: h.rootAgent }), /phase="planning"/);

    // Handoff → one write → turn-stopping switches to reviewing (planner model).
    const handoff2 = await handoffTool.execute({ plan: 'edit src/auth.ts' }, { agent: h.rootAgent });
    assert.match(handoff2, /Switched to Executor/);
    assert.equal(h.rootAgent.model.current().model, 'executor-fast');
    const writeDecision = await h.postExecute(
      { agent: h.rootAgent, name: 'write_file', args: { Path: 'src/auth.ts' } },
      { isError: false },
    );
    assert.equal(writeDecision.kind, 'accept');
    const steersBeforeReview = h.rootAgent.steered.length;
    await h.emit('agent/turn-stopping', { agent: h.rootAgent });
    assert.equal(h.rootAgent.model.current().model, 'planner-1');
    assert.equal(h.rootAgent.steered.length, steersBeforeReview + 1);
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[orchestrator review\] Execution finished \(deepseek\/executor-fast\)/);
    assert.match(orchSec.text({ agent: h.rootAgent }), /phase="reviewing"/);
    assert.match(orchSec.text({ agent: h.rootAgent }), /planning model/);

    // A second turn-stopping in reviewing falls back to planning.
    await h.emit('agent/turn-stopping', { agent: h.rootAgent });
    assert.match(orchSec.text({ agent: h.rootAgent }), /phase="planning"/);

    // Three consecutive failures in executing hand back to Planner via post-execute friction.
    const handoff3 = await handoffTool.execute({ plan: 'run failing check' }, { agent: h.rootAgent });
    assert.match(handoff3, /Switched to Executor/);
    let lastDecision;
    for (let i = 0; i < 3; i += 1) {
      lastDecision = await h.postExecute({ agent: h.rootAgent, name: 'run_command', args: {} }, { isError: true });
    }
    assert.equal(lastDecision.kind, 'accept');
    const notices = (lastDecision.additionalContexts ?? []).map(textOfNotice);
    assert.ok(notices.some((text) => /consecutive failures/.test(text)), 'friction notice missing');
    assert.ok(notices.some((text) => /3 consecutive failures in executing phase/.test(text)));
    assert.equal(h.rootAgent.model.current().model, 'planner-1');
    assert.match(orchSec.text({ agent: h.rootAgent }), /phase="planning"/);

    const orchStatus = await orchCmd().handler({ agent: h.rootAgent, rawInput: 'status' });
    assert.match(orchStatus.text, /^Orchestrator ON · phase=planning/);
    assert.match(orchStatus.text, /Planner: deepseek\/planner-1 \| Executor: deepseek\/executor-fast/);

    const orchOff = await orchCmd().handler({ agent: h.rootAgent, rawInput: 'off' });
    assert.equal(orchOff.kind, 'success');
    assert.match(orchOff.text, /Orchestrator OFF\. Restored deepseek\/planner-1\./);
    assert.equal(orchSec.text({ agent: h.rootAgent }), '');
    assert.equal(h.guards.map((g) => g({ agent: h.rootAgent, name: 'write_file' })).find(Boolean), undefined);
    assert.equal(h.registeredTools.has('orchestrator_handoff_to_executor'), true);

    // ── 5. /persistent lifecycle (protocol-level long-task mode) ───────────
    const persistentCmd = () => h.registeredCommands.get('persistent');
    assert.equal(h.registeredTools.has('persistent_sleep'), false, 'persistent tools must stay lazy before enable');
    const persistentOn = await persistentCmd().handler({ agent: h.rootAgent, rawInput: 'finish the migration' });
    assert.equal(persistentOn.kind, 'success', persistentOn.text);
    for (const toolName of ['persistent_sleep', 'persistent_checkpoint', 'persistent_finish']) {
      assert.ok(h.registeredTools.has(toolName), `missing persistent tool ${toolName}`);
    }
    const persistentSec = h.promptSections.get('agy-native:persistent');
    assert.ok(persistentSec, 'persistent prompt section not mounted');
    assert.match(persistentSec.text({ agent: h.rootAgent }), /<agy_persistent_mode status="running"/);
    const deliveredPersistent = h.rootAgent.steered.at(-1);
    assert.equal(deliveredPersistent?.source?.kind, 'user', 'persistent task must be submitted as a real user message');
    assert.match(textOfNotice(deliveredPersistent), /finish the migration/);

    const checkpointText = await h.registeredTools.get('persistent_checkpoint').execute(
      { next_step: 'verify migrated files', note: 'halfway' },
      { agent: h.rootAgent, signal: new AbortController().signal },
    );
    assert.match(checkpointText, /Checkpoint saved/);
    const persistentStatus = await persistentCmd().handler({ agent: h.rootAgent, rawInput: 'status' });
    assert.equal(persistentStatus.kind, 'success');
    assert.match(persistentStatus.text, /status=running/);
    assert.match(persistentStatus.text, /last next_step: verify migrated files/);

    const finishText = await h.registeredTools.get('persistent_finish').execute(
      { summary: 'migration finished' },
      { agent: h.rootAgent, signal: new AbortController().signal },
    );
    assert.match(finishText, /status=completed/);
    assert.match(persistentSec.text({ agent: h.rootAgent }), /status="completed"/);
    const persistentOff = await persistentCmd().handler({ agent: h.rootAgent, rawInput: 'off' });
    assert.equal(persistentOff.kind, 'success');
    assert.equal(persistentSec.text({ agent: h.rootAgent }), '');
    assert.equal(h.registeredTools.has('persistent_sleep'), true, 'off must not unmount global persistent tools');

    // ── 6. Prompt commands (fixed templates, required-arg validation) ─────
    const cmd = (name, rawInput, agent = h.rootAgent) => h.registeredCommands.get(name).handler({ agent, rawInput });
    assert.equal((await cmd('grill-me', 'auth flow')).kind, 'success');
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /Interview me about auth flow/);
    assert.equal((await cmd('btw', '')).kind, 'success');
    assert.equal((await cmd('plan-agy', 'add cache layer')).kind, 'success');
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/plan-agy\] User wants to implement: add cache layer/);
    assert.equal((await cmd('verify', '')).kind, 'success');
    assert.equal((await cmd('tdd', '')).kind, 'error');
    assert.match((await cmd('tdd', '')).text, /requires/);
    assert.equal((await cmd('tdd', 'retry backoff')).kind, 'success');
    assert.equal((await cmd('code-review', 'src/auth')).kind, 'success');

    // ── 7. /learn and /run-workflow: mount on use, roll back when steer fails ──
    assert.equal((await cmd('learn', 'help')).kind, 'success');
    assert.match((await cmd('learn', 'help')).text, /LEARN HELP/);
    assert.equal(h.registeredTools.has('learn'), false, 'help must not mount the learn tool');
    const learnOn = await cmd('learn', 'prefer tabs');
    assert.equal(learnOn.kind, 'success');
    assert.equal(learnOn.text, 'Learn active.');
    assert.ok(h.registeredTools.has('learn'), 'learn tool not mounted');
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/learn\]/);

    assert.equal((await cmd('run-workflow', 'help')).kind, 'success');
    assert.match((await cmd('run-workflow', 'help')).text, /WORKFLOW HELP/);
    assert.equal(h.registeredTools.has('run_workflow'), false, 'help must not mount the workflow tool');
    const wfOn = await cmd('run-workflow', 'split and verify each module');
    assert.equal(wfOn.kind, 'success');
    assert.equal(wfOn.text, 'Workflow active.');
    assert.ok(h.registeredTools.has('run_workflow'), 'run_workflow tool not mounted');
    assert.match(textOfNotice(h.rootAgent.steered.at(-1)), /\[agy \/run-workflow\][\s\S]*split and verify each module/);

    // An agent that cannot accept steered messages must not leave a half-enabled tool behind.
    const muteAgent = { id: 'mute-sess', status: 'idle', session: { id: 'mute-sess', header: { origin: 'user', cwd: wsDir } } };
    const learnFail = await cmd('learn', 'remember this', muteAgent);
    assert.equal(learnFail.kind, 'error');
    assert.match(learnFail.text, /tool mount rolled back/);
    assert.equal(h.registeredTools.has('learn'), false, 'learn tool must be unmounted after a failed steer');
    const wfFail = await cmd('run-workflow', 'do slices', muteAgent);
    assert.equal(wfFail.kind, 'error');
    assert.match(wfFail.text, /tool mount rolled back/);
    assert.equal(h.registeredTools.has('run_workflow'), false, 'run_workflow tool must be unmounted after a failed steer');

    // ── 8. Teardown: plugin disposal removes tools, prompt sections, commands ──
    await dispose();
    disposed = true;
    for (const disposeEffect of h.effectDisposers.splice(0)) {
      try { disposeEffect(); } catch { /* idempotent host effect cleanup */ }
    }
    assert.equal(h.registeredTools.size, 0, 'tools left registered after dispose');
    assert.equal(h.promptSections.size, 0, 'prompt sections left mounted after dispose');
    assert.equal(h.guards.length, 0, 'tool guards left registered after dispose');
    assert.equal(h.registeredCommands.size, 0, 'commands left registered after dispose');
    await dispose(); // idempotent
  } finally {
    if (!disposed) await dispose();
    await rm(tmp, { recursive: true, force: true });
  }
});
