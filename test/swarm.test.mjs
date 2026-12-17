import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSwarmManager } from '../src/swarm.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-swarm-test-'));
  const cleanups = [];
  t.swarmCleanups = cleanups;
  t.after(async () => {
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch {
        // cleanup only
      }
    }
    await sleep(10);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
        return;
      } catch {
        await sleep(40);
      }
    }
  });
  return dir;
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function createHarness(t, opts = {}) {
  const dir = opts.dir;
  assert.ok(dir, 'createHarness needs dir');
  const swarmDir = opts.swarmDir || join(dir, 'swarm');
  const workRoot = opts.workRoot || join(dir, 'work');
  const agents = new Map();
  const agentsSvc = { get: (id) => agents.get(id), list: () => [...agents.values()] };
  const events = [];
  const listeners = new Map();
  const spawnCalls = [];
  const stopCalls = [];
  const wakeCalls = [];
  const steerCalls = [];
  const removeCalls = [];
  const createCalls = [];
  const mountCalls = [];
  const unmountCalls = [];
  const loggerWarns = [];
  const promptSections = new Map();
  const registeredTools = new Map();
  const mounted = new Map();
  const childRoot = new Map();
  const rootById = new Map();
  const roots = [];
  let spawnCounter = 0;

  function makeAgent(id, origin, status, root) {
    const modelState = { provider: 'deepseek', model: 'planner-1' };
    const agent = {
      id,
      status,
      session: { id, header: { origin, cwd: workRoot } },
      steered: [],
      steer(msg) {
        this.steered.push(msg);
        events.push(`steer:${id}`);
      },
      model: {
        current: () => modelState,
        select: (next) => {
          modelState.provider = next.provider;
          modelState.model = next.model;
        },
      },
    };
    agents.set(id, agent);
    if (root) childRoot.set(id, root);
    return agent;
  }

  function addRoot(id) {
    const agent = makeAgent(id, 'user', 'idle');
    roots.push(agent);
    rootById.set(id, agent);
    return agent;
  }

  const rootAgent = addRoot(opts.rootId || 'root-1');
  for (const rid of opts.extraRoots ?? []) addRoot(rid);

  const subagents = {
    rootOf(agent) {
      if (agent?.session?.header?.origin === 'subagent') return childRoot.get(agent.id) || rootAgent;
      return agent;
    },
  };

  const tools = {
    register(def) {
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
  };
  const systemPrompt = {
    section(def) {
      promptSections.set(def.name, def);
      return () => promptSections.delete(def.name);
    },
  };

  function mount(feature, specs, promptFnOrText) {
    mountCalls.push({ feature, specs });
    if (mounted.has(feature)) return;
    const disposers = [];
    for (const spec of specs ?? []) disposers.push(tools.register(spec));
    let sectionDispose = null;
    if (promptFnOrText && typeof promptFnOrText === 'function') {
      sectionDispose = systemPrompt.section({
        name: `agy-native:${feature}`,
        order: 60,
        interpolate: false,
        text: promptFnOrText,
      });
    }
    mounted.set(feature, { disposers, sectionDispose });
  }

  function unmount(feature) {
    unmountCalls.push(feature);
    const entry = mounted.get(feature);
    if (!entry) return;
    for (const dispose of entry.disposers) {
      try {
        dispose?.();
      } catch {
        // ignore
      }
    }
    try {
      entry.sectionDispose?.();
    } catch {
      // ignore
    }
    mounted.delete(feature);
  }

  const ctx = {
    workingDirectory: { current: () => workRoot, get: () => workRoot },
    homePaths: { dshHome: join(dir, 'dsh-home') },
    logger: {
      warn(message) {
        loggerWarns.push(String(message));
      },
    },
    agents: agentsSvc,
    subagents,
    tools,
    systemPrompt,
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event) ?? [];
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
      };
    },
    effect(fn) {
      return fn();
    },
  };

  const harness = {
    dir,
    swarmDir,
    workRoot,
    ctx,
    rootAgent,
    roots,
    rootById,
    agents,
    events,
    listeners,
    spawnCalls,
    stopCalls,
    wakeCalls,
    steerCalls,
    removeCalls,
    createCalls,
    mountCalls,
    unmountCalls,
    loggerWarns,
    promptSections,
    registeredTools,
    agentsSvc,
    subagents,

    defaultSpawn(spec) {
      spawnCounter += 1;
      const sid = `child-${spawnCounter}`;
      const parent = spec.parent;
      const root = parent?.session?.header?.origin === 'subagent' ? childRoot.get(parent.id) || rootAgent : parent;
      makeAgent(sid, 'subagent', 'running', root);
      return { childId: sid, id: sid };
    },
    defaultStop(_parent, sid) {
      const agent = agents.get(sid);
      if (agent) agent.status = 'idle';
      return true;
    },
    defaultWake() {
      return true;
    },
    defaultSteer(agent, text, tag, createUserMessage, options) {
      if (typeof agent?.steer !== 'function' || typeof createUserMessage !== 'function') return false;
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: options?.asUser === true
            ? { kind: 'user' }
            : { kind: 'agy-native', form: 'notice', summary: String(tag ?? '').slice(0, 120) },
        }),
      );
      return true;
    },
    async defaultCreate(name, mode) {
      const path = join(workRoot, `ws-${name}`);
      await mkdir(path, { recursive: true });
      return {
        mode,
        path,
        branch: mode === 'branch' ? `agy-${name}` : null,
        repoRoot: join(dir, 'repo'),
        baseHead: 'abc123',
        managedByHost: false,
      };
    },
    async defaultRemove(ws) {
      await rm(ws.path, { recursive: true, force: true });
      return { removed: true, kept: false, path: ws.path, ...(ws.branch ? { branchKept: true } : {}) };
    },
  };

  harness.spawnImpl = (spec) => harness.defaultSpawn(spec);
  harness.stopImpl = (parent, sid) => harness.defaultStop(parent, sid);
  harness.wakeImpl = () => harness.defaultWake();
  harness.steerImpl = (agent, text, tag, createUserMessage, options) =>
    harness.defaultSteer(agent, text, tag, createUserMessage, options);
  harness.createImpl = (name, mode) => harness.defaultCreate(name, mode);
  harness.dirtyImpl = null;
  harness.removeImpl = (ws) => harness.defaultRemove(ws);

  const overrides = {
    spawnChild: async (_ctx, spec) => {
      harness.spawnCalls.push(spec);
      return harness.spawnImpl(spec, harness.spawnCalls.length);
    },
    stopChild: (_ctx, parent, sid) => {
      harness.stopCalls.push({ parentId: parent?.id, sessionId: sid });
      harness.events.push(`stop:${sid}`);
      return harness.stopImpl(parent, sid);
    },
    wakeSubagent: async (_ctx, parent, sid, text, signal) => {
      harness.wakeCalls.push({ parentId: parent?.id, sessionId: sid, text, signal });
      return harness.wakeImpl(parent, sid, text);
    },
    steerAgent: (createUserMessage, agent, text, tag, options) => {
      harness.steerCalls.push({ agentId: agent?.id, text, tag, options });
      return harness.steerImpl(agent, text, tag, createUserMessage, options);
    },
    createWorkspace: async (_ctx, _agent, name, mode, _signal) => {
      harness.createCalls.push({ name, mode });
      return harness.createImpl(name, mode);
    },
    workspaceDirty: async (ws) => (harness.dirtyImpl ? harness.dirtyImpl(ws) : { dirty: false }),
    removeWorkspace: async (ws) => {
      harness.removeCalls.push({ path: ws.path, mode: ws.mode });
      harness.events.push(`remove:${ws.path}`);
      return harness.removeImpl(ws);
    },
  };
  if (opts.wakeMaxPerWindow !== undefined) overrides.wakeMaxPerWindow = opts.wakeMaxPerWindow;
  if (opts.wakeWindowMs !== undefined) overrides.wakeWindowMs = opts.wakeWindowMs;
  if (opts.stopSettleMs !== undefined) overrides.stopSettleMs = opts.stopSettleMs;
  if (typeof opts.setInterval === 'function') overrides.setInterval = opts.setInterval;
  if (typeof opts.clearInterval === 'function') overrides.clearInterval = opts.clearInterval;

  const manager = createSwarmManager(
    ctx,
    {
      swarmDir,
      defineTool: (definition) => definition,
      createUserMessage: (fields) => ({ role: 'user', ...fields }),
      mount,
      unmount,
    },
    overrides,
  );
  harness.manager = manager;

  harness.emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  harness.listenerCount = (event) => (listeners.get(event) ?? []).length;
  harness.tool = (name) => {
    const spec = manager.toolSpecs.find((item) => item.name === name);
    assert.ok(spec, `missing tool ${name}`);
    return spec;
  };
  harness.agent = (id) => agents.get(id);
  harness.enable = async (task = 'build parser', agent = rootAgent) => {
    const result = await manager.handleCommand({ agent, rawInput: task });
    assert.equal(result.kind, 'success', result.text);
    const wake = rootAgent.steered.at(-1);
    assert.equal(wake?.source?.kind, 'user', 'explicit /swarm must wake the coordinator as a real user instruction');
    assert.match(wake?.content?.[0]?.text ?? '', /\[agy \/swarm\] Swarm active:/u);
    return result;
  };
  harness.head = async () => {
    const text = await manager.toolSpecs.find((item) => item.name === 'swarm').execute({ action: 'status' }, { agent: rootAgent });
    return Number(/head #(\d+)/u.exec(text)[1]);
  };
  harness.status = async (agent = rootAgent) => {
    return manager.toolSpecs.find((item) => item.name === 'swarm').execute({ action: 'status' }, { agent });
  };

  if (!Array.isArray(t.swarmCleanups)) t.swarmCleanups = [];
  t.swarmCleanups.push(async () => {
    try {
      await manager.disposeAll();
    } catch {
      // cleanup only
    }
  });
  return harness;
}

test('concurrent posts get unique seq, ordered board.jsonl, and atomic serialized saves', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('concurrent task');

  const post = h.tool('post_message');
  const total = 24;
  const results = await Promise.all(
    Array.from({ length: total }, (_, index) => post.execute({ text: `parallel message ${index}` }, { agent: h.rootAgent })),
  );
  const seqs = results.map((text) => {
    const match = /Posted #(\d+) as @coordinator\./u.exec(text);
    assert.ok(match, `unexpected post result: ${text}`);
    return Number(match[1]);
  });
  assert.equal(new Set(seqs).size, total, 'seq values must be unique');
  assert.deepEqual([...seqs].sort((a, b) => a - b), Array.from({ length: total }, (_, index) => index + 2));

  const swarmRoot = join(dir, 'swarm', 'root-1');
  const boardLines = (await readFile(join(swarmRoot, 'board.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(boardLines.length, total + 1);
  assert.deepEqual(boardLines.map((entry) => entry.seq), Array.from({ length: total + 1 }, (_, index) => index + 1));

  const saved = JSON.parse(await readFile(join(swarmRoot, 'members.json'), 'utf8'));
  assert.equal(saved.seq, total + 1);
  assert.equal(saved.enabled, true);
  const leftovers = (await (await import('node:fs/promises')).readdir(swarmRoot)).filter(
    (name) => name.includes('.tmp-') || name.endsWith('.lock'),
  );
  assert.deepEqual(leftovers, []);
});

test('read_board advances the cursor only to the max seq actually returned', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('cursor task');
  const swarmTool = h.tool('swarm');
  const post = h.tool('post_message');
  const read = h.tool('read_board');
  const membersPath = join(dir, 'swarm', 'root-1', 'members.json');

  const add = await swarmTool.execute({ action: 'add', name: 'w', brief: 'inspect cursor behavior' }, { agent: h.rootAgent });
  assert.match(add, /Added @w/);
  for (let index = 0; index < 5; index += 1) {
    assert.match(await post.execute({ text: `note ${index}` }, { agent: h.rootAgent }), /Posted #/);
  }
  const worker = h.agent('child-1');
  const head = await h.head();
  assert.equal(head, 7);

  const first = await read.execute({ since: 0, limit: 2 }, { agent: worker });
  assert.match(first, /has_more: true/u);
  assert.match(first, /next_since: 2/u);
  assert.match(first, /#1 @coordinator/u);
  assert.match(first, /#2 @coordinator/u);
  assert.doesNotMatch(first, /#3 /u);
  let saved = JSON.parse(await readFile(membersPath, 'utf8'));
  assert.equal(saved.members.w.lastReadSeq, 2);
  assert.equal(saved.members.w.last_read_seq, 2);
  assert.equal(saved.seq, head, 'cursor must not jump to the board head');

  const second = await read.execute({ since: 2, limit: 2 }, { agent: worker });
  assert.match(second, /has_more: true/u);
  assert.match(second, /next_since: 4/u);
  assert.match(second, /#3 @coordinator/u);
  assert.match(second, /#4 @coordinator/u);
  assert.doesNotMatch(second, /#5 /u);
  saved = JSON.parse(await readFile(membersPath, 'utf8'));
  assert.equal(saved.members.w.lastReadSeq, 4);

  const third = await read.execute({ since: 4, limit: 10 }, { agent: worker });
  assert.match(third, /has_more: false/u);
  assert.match(third, /next_since: 7/u);
  assert.match(third, /#7 @coordinator/u);
  saved = JSON.parse(await readFile(membersPath, 'utf8'));
  assert.equal(saved.members.w.lastReadSeq, 7);
  assert.equal(saved.members.w.unread, undefined);

  // Root's own posts mark its cursor up to #7; worker posts #8/#9 leave the
  // root cursor behind, and a partial root read may only advance it to #8.
  await post.execute({ text: 'worker update one' }, { agent: worker });
  await post.execute({ text: 'worker update two' }, { agent: worker });
  const rootPartial = await read.execute({ since: 7, limit: 1, channel: '*' }, { agent: h.rootAgent });
  assert.match(rootPartial, /#8 @w/u);
  assert.doesNotMatch(rootPartial, /#9 /u);
  assert.match(rootPartial, /has_more: true/u);
  assert.match(rootPartial, /next_since: 8/u);
  saved = JSON.parse(await readFile(membersPath, 'utf8'));
  assert.equal(saved.coordinator_last_read_seq, 8);
  assert.equal(saved.members.coordinator.last_read_seq, 8);
  assert.equal(saved.seq, 9);
});

test('corrupt board lines are skipped and recorded without touching the original file', async (t) => {
  const dir = await tempDir(t);
  const swarmRoot = join(dir, 'swarm', 'root-1');
  await mkdir(swarmRoot, { recursive: true });
  const boardPath = join(swarmRoot, 'board.jsonl');
  const membersPath = join(swarmRoot, 'members.json');
  const originalRaw = [
    '{"seq":1,"agent":"coordinator","text":"good one","channel":"main"}',
    '{"seq":2,"agent":"coordinator","text":"good two","channel":"main"}',
    'this is not json',
    '{"seq":"bad-seq","agent":"coordinator","text":"bad seq"}',
    '{"seq":3,"agent":"coordinator","text":"good three","channel":"main"}',
  ].join('\n'); // deliberately no trailing newline
  await writeFile(boardPath, originalRaw, 'utf8');
  await writeFile(
    membersPath,
    JSON.stringify({ enabled: true, monitorEnabled: false, seq: 2, title: 'corrupt board', members: {}, channels: [] }),
    'utf8',
  );

  const h = createHarness(t, { dir });
  const read = h.tool('read_board');
  const results = await read.execute({ since: 0, channel: '*' }, { agent: h.rootAgent });
  assert.match(results, /good one/u);
  assert.match(results, /good two/u);
  assert.match(results, /good three/u);
  assert.doesNotMatch(results, /bad-seq/u);
  assert.match(results, /head: 3/u);

  const status = await h.status();
  assert.match(status, /skipped 2 corrupt board line/u);
  assert.match(status, /line 3/u);
  assert.match(status, /line 4/u);
  assert.ok(h.loggerWarns.some((line) => line.includes('board.jsonl line 3 skipped')));
  assert.equal(await readFile(boardPath, 'utf8'), originalRaw, 'read/load must not rewrite or truncate the board file');

  const posted = await h.tool('post_message').execute({ text: 'after the corrupt lines' }, { agent: h.rootAgent });
  assert.match(posted, /Posted #4 as @coordinator/u);
  const afterRaw = await readFile(boardPath, 'utf8');
  assert.ok(afterRaw.startsWith(originalRaw), 'original corrupt bytes must be preserved');
  assert.ok(afterRaw.includes('\n{"seq":4,'), 'append must start on a fresh line after a torn tail');
  const loadedAgain = await read.execute({ since: 0, channel: '*' }, { agent: h.rootAgent });
  assert.match(loadedAgain, /after the corrupt lines/u);
  assert.match(loadedAgain, /good three/u);
});

test('mention routing handles underscores, active-only targets, channel members, @coordinator steer, failures and throttling', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('mention routing');
  const swarmTool = h.tool('swarm');
  const post = h.tool('post_message');

  assert.match(
    await swarmTool.execute({ action: 'channel', op: 'create', channel: 'lane', brief: 'lane channel' }, { agent: h.rootAgent }),
    /#lane created/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'alice_1', brief: 'alice work', channels: ['lane'] }, { agent: h.rootAgent }),
    /Added @alice_1/u,
  );
  assert.match(await swarmTool.execute({ action: 'add', name: 'bob', brief: 'bob work' }, { agent: h.rootAgent }), /Added @bob/u);
  assert.match(await swarmTool.execute({ action: 'add', name: 'dead', brief: 'doomed' }, { agent: h.rootAgent }), /Added @dead/u);
  const alice = h.agent('child-1');
  const bob = h.agent('child-2');
  const dead = h.agent('child-3');
  const killResult = await swarmTool.execute({ action: 'kill', name: 'dead' }, { agent: h.rootAgent });
  assert.match(killResult, /Killed @dead \(permanent; name cannot be reused\)/u);

  h.wakeCalls.length = 0;
  h.steerCalls.length = 0;
  const steersBefore = h.rootAgent.steered.length;

  // Root mentions: underscore name is parsed, killed member skipped, @coordinator self is skipped.
  const firstPost = await post.execute({ text: 'hello @alice_1 @bob @dead @coordinator' }, { agent: h.rootAgent });
  assert.match(firstPost, /Woke @alice_1, @bob/u);
  assert.ok(!firstPost.includes('@dead') || !/Woke[^\n]*@dead/u.test(firstPost));
  assert.deepEqual(h.wakeCalls.map((call) => call.sessionId), ['child-1', 'child-2']);
  assert.ok(h.wakeCalls.every((call) => call.parentId === 'root-1'));
  assert.equal(h.steerCalls.length, 0);

  // Worker -> @coordinator uses steerAgent(createUserMessage, liveRoot, text).
  h.wakeCalls.length = 0;
  const coordPost = await post.execute({ text: '@coordinator please review' }, { agent: bob });
  assert.match(coordPost, /Woke @coordinator/u);
  assert.equal(h.wakeCalls.length, 0);
  assert.equal(h.steerCalls.length, 1);
  assert.equal(h.steerCalls[0].agentId, 'root-1');
  assert.match(h.steerCalls[0].text, /\[board #\d+\] from @bob: @coordinator please review/u);
  assert.equal(h.rootAgent.steered.at(-1).source.kind, 'agy-native', 'background worker reports stay internal notices');
  assert.equal(h.rootAgent.steered.length, steersBefore + 1);

  // @all wakes every other active worker plus the coordinator, never the sender itself.
  h.wakeCalls.length = 0;
  h.steerCalls.length = 0;
  const allPost = await post.execute({ text: '@all sync up' }, { agent: bob });
  assert.match(allPost, /Woke @alice_1, @coordinator/u);
  assert.deepEqual(h.wakeCalls.map((call) => call.sessionId), ['child-1']);
  assert.equal(h.steerCalls.length, 1);

  // Channel mention only calls channel members (alice_1 subscribed, bob is not; dead is killed).
  h.wakeCalls.length = 0;
  h.steerCalls.length = 0;
  const channelPost = await post.execute({ text: '@#lane ping' }, { agent: h.rootAgent });
  assert.match(channelPost, /Woke @alice_1/u);
  assert.deepEqual(h.wakeCalls.map((call) => call.sessionId), ['child-1']);
  assert.equal(h.steerCalls.length, 0);

  // Non-members cannot post to or read #lane, and #lane posts do not appear in their default view.
  const blockedPost = await post.execute({ text: 'sneaking in', channel: 'lane' }, { agent: bob });
  assert.match(blockedPost, /@bob is not a member of #lane/u);
  const blockedRead = await h.tool('read_board').execute({ since: 0, channel: 'lane' }, { agent: bob });
  assert.match(blockedRead, /@bob is not a member of #lane/u);
  assert.match(await post.execute({ text: 'lane work', channel: 'lane' }, { agent: alice }), /Posted #\d+ as @alice_1/u);
  const bobDefault = await h.tool('read_board').execute({ since: 0, limit: 200 }, { agent: bob });
  assert.doesNotMatch(bobDefault, /lane work/u);
  assert.match(await h.tool('read_board').execute({ since: 0, channel: 'lane' }, { agent: h.rootAgent }), /lane work/u);

  // Wake failure is reported, not silently treated as success, and is recorded on the member.
  h.wakeCalls.length = 0;
  h.wakeImpl = () => false;
  const failedWake = await post.execute({ text: '@bob are you there' }, { agent: h.rootAgent });
  assert.match(failedWake, /Wake failed for @bob/u);
  assert.match(failedWake, /wakeSubagent returned false/u);
  const savedAfterFail = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.match(savedAfterFail.members.bob.lastWakeError.message, /wakeSubagent returned false/u);

  // Coordinator steer failure is also explicit and visible in status.
  h.steerImpl = () => false;
  const failedSteer = await post.execute({ text: '@coordinator ping' }, { agent: bob });
  assert.match(failedSteer, /Wake failed for @coordinator/u);
  assert.match(await h.status(), /last coordinator wake error/u);

});

test('repeated wakeups are deduplicated per message and rate-limited with an explicit report', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir, wakeMaxPerWindow: 2 });
  await h.enable('wake rate task');
  const post = h.tool('post_message');
  await h.tool('swarm').execute({ action: 'add', name: 'w', brief: 'rate limit target' }, { agent: h.rootAgent });
  h.wakeCalls.length = 0;

  // Duplicate mentions in one message produce exactly one wake.
  const duplicate = await post.execute({ text: '@w first ping @w again' }, { agent: h.rootAgent });
  assert.match(duplicate, /Woke @w/u);
  assert.equal(h.wakeCalls.length, 1);

  // Second wake fits the window.
  const second = await post.execute({ text: '@w second ping' }, { agent: h.rootAgent });
  assert.match(second, /Woke @w/u);
  assert.equal(h.wakeCalls.length, 2);

  // Third wake in the same window is skipped and reported both in the result and on the member.
  const third = await post.execute({ text: '@w third ping' }, { agent: h.rootAgent });
  assert.match(third, /Wake skipped for @w/u);
  assert.match(third, /rate limit/u);
  assert.match(third, /remains on the board/u);
  assert.equal(h.wakeCalls.length, 2, 'throttled wake must not call wakeSubagent');
  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.match(saved.members.w.lastWakeError.message, /rate limit/u);
  // The throttled message is still safely on the board.
  const board = await h.tool('read_board').execute({ since: 0, channel: '*' }, { agent: h.rootAgent });
  assert.match(board, /@w third ping/u);
});

test('members cannot manage the swarm; unknown agents are rejected', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('permission task');
  const swarmTool = h.tool('swarm');
  await swarmTool.execute({ action: 'create' }, { agent: h.rootAgent }).catch(() => {});
  await swarmTool.execute({ action: 'channel', op: 'create', channel: 'lane', brief: 'lane' }, { agent: h.rootAgent });
  await swarmTool.execute({ action: 'add', name: 'w', brief: 'worker' }, { agent: h.rootAgent });
  const worker = h.agent('child-1');
  const spawnsBefore = h.spawnCalls.length;
  const headBefore = await h.head();

  const attempts = [
    { action: 'add', name: 'helper', brief: 'escalate' },
    { action: 'kill', name: 'w' },
    { action: 'title', title: 'hijacked' },
    { action: 'channel', op: 'create', channel: 'secret' },
    { action: 'channel', op: 'subscribe', channel: 'lane', name: 'w' },
    { action: 'model', name: 'w', model: 'deepseek/executor-fast' },
    { action: 'monitor', brief: 'off' },
    { action: 'narrator', name: 'narr' },
    { action: 'cleanup' },
    { action: 'status' },
    { action: 'models' },
  ];
  for (const args of attempts) {
    const result = await swarmTool.execute(args, { agent: worker });
    assert.match(result, /Only the root coordinator/u, `member action ${args.action} must be rejected: ${result}`);
  }
  const memberCommand = await h.manager.handleCommand({ agent: worker, rawInput: 'off' });
  assert.equal(memberCommand.kind, 'error');
  assert.match(memberCommand.text, /root coordinator/u);

  assert.equal(h.spawnCalls.length, spawnsBefore, 'rejected member actions must not spawn');
  assert.equal(await h.head(), headBefore, 'rejected member actions must not change the board');
  const channelList = await swarmTool.execute({ action: 'channel', op: 'list' }, { agent: h.rootAgent });
  assert.doesNotMatch(channelList, /#secret/u);
  const status = await h.status();
  assert.match(status, /Swarm "permission task" · ON/u);

  // The swarm is still enabled for the root after the rejected member off attempt.
  assert.match(await h.tool('post_message').execute({ text: 'root still works' }, { agent: h.rootAgent }), /Posted #\d+/u);
  assert.equal(h.unmountCalls.length, 0);

  // Unknown/foreign agent cannot post as the coordinator.
  const intruder = { id: 'intruder', session: { id: 'intruder', header: { origin: 'subagent' } } };
  assert.match(
    await h.tool('post_message').execute({ text: 'I am the coordinator' }, { agent: intruder }),
    /Unknown agent/u,
  );
  assert.match(await h.tool('read_board').execute({ since: 0 }, { agent: intruder }), /Unknown agent/u);
});

test('name/message/channel validation rejects without partial state', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('validation task');
  const swarmTool = h.tool('swarm');
  const post = h.tool('post_message');
  const read = h.tool('read_board');
  const boardPath = join(dir, 'swarm', 'root-1', 'board.jsonl');

  assert.match(await swarmTool.execute({ action: 'add', name: 'alice', brief: 'work' }, { agent: h.rootAgent }), /Added @alice/u);
  const spawnsAfterAlice = h.spawnCalls.length;

  for (const name of ['all', 'coordinator', 'root', 'bad name', 'bad!', 'a'.repeat(25), '']) {
    const result = await swarmTool.execute({ action: 'add', name, brief: 'x' }, { agent: h.rootAgent });
    if (!name) assert.match(result, /requires a member `name`|Invalid name/u);
    else if (['all', 'coordinator', 'root'].includes(name)) assert.match(result, /reserved/u);
    else assert.match(result, /Invalid name|Invalid member name/u);
  }
  assert.match(await swarmTool.execute({ action: 'add', name: 'alice', brief: 'again' }, { agent: h.rootAgent }), /already exists/u);
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'c1', brief: 'x', channels: ['nope'] }, { agent: h.rootAgent }),
    /No channel #nope/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'c2', brief: 'x', workspace: 'weird' }, { agent: h.rootAgent }),
    /Invalid workspace mode/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'c3', brief: 'x', model: 'not-a-route' }, { agent: h.rootAgent }),
    /Invalid `model`/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'c4', brief: 'x', n: 99 }, { agent: h.rootAgent }),
    /Invalid n/u,
  );
  assert.match(await swarmTool.execute({ action: 'add', name: 'dup', brief: 'x', n: 2 }, { agent: h.rootAgent }), /Added @dup-1, @dup-2/u);
  const spawnsAfterDup = h.spawnCalls.length;
  // Second slice already exists -> entire add is rejected before spawning anything.
  const dupAttempt = await swarmTool.execute({ action: 'add', name: 'dup', brief: 'x', tasks: ['a', 'b'] }, { agent: h.rootAgent });
  assert.match(dupAttempt, /@dup-1 already exists/u);
  assert.equal(h.spawnCalls.length, spawnsAfterDup);

  assert.match(await swarmTool.execute({ action: 'kill', name: 'alice' }, { agent: h.rootAgent }), /Killed @alice/u);
  const spawnsAfterKill = h.spawnCalls.length;
  assert.match(await swarmTool.execute({ action: 'add', name: 'alice', brief: 'reuse' }, { agent: h.rootAgent }), /@alice was killed and cannot be reused/u);
  assert.equal(h.spawnCalls.length, spawnsAfterKill);

  assert.match(await swarmTool.execute({ action: 'explode' }, { agent: h.rootAgent }), /Unknown action/u);
  assert.match(
    await swarmTool.execute({ action: 'channel', op: 'explode', channel: 'lane' }, { agent: h.rootAgent }),
    /Unknown channel op/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'channel', op: 'create', channel: 'Bad Name' }, { agent: h.rootAgent }),
    /Invalid channel name/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'channel', op: 'subscribe', channel: 'nope', name: 'w' }, { agent: h.rootAgent }),
    /No channel #nope/u,
  );

  const headBefore = await h.head();
  const boardRawBefore = await readFile(boardPath, 'utf8');
  assert.match(await post.execute({ text: '   ' }, { agent: h.rootAgent }), /Message is empty/u);
  const longResult = await post.execute({ text: 'x'.repeat(20001) }, { agent: h.rootAgent });
  assert.match(longResult, /Message too long/u);
  assert.match(longResult, /Nothing was posted/u);
  assert.match(await post.execute({ text: 'hi', channel: 'nope' }, { agent: h.rootAgent }), /No channel #nope/u);
  assert.match(await read.execute({ since: 0, channel: 'nope' }, { agent: h.rootAgent }), /No channel #nope/u);
  assert.equal(await h.head(), headBefore);
  assert.equal(await readFile(boardPath, 'utf8'), boardRawBefore, 'invalid posts must not touch board.jsonl');
  const status = await h.status();
  assert.doesNotMatch(status, /@c1|@c2|@c3|@c4/u);
  assert.match(status, /@alice \[killed\]/u);
});

test('spawn failure rolls back members/channels and preserves only a dirty workspace', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('spawn failure task');
  const swarmTool = h.tool('swarm');
  await swarmTool.execute({ action: 'channel', op: 'create', channel: 'lane', brief: 'lane' }, { agent: h.rootAgent });
  const headBefore = await h.head();
  const boardRawBefore = await readFile(join(dir, 'swarm', 'root-1', 'board.jsonl'), 'utf8');

  h.spawnImpl = async (spec, callIndex) => {
    if (callIndex === 2) throw new Error('capacity full');
    return h.defaultSpawn(spec);
  };
  h.dirtyImpl = (ws) => {
    if (ws.path.endsWith('ws-p-2')) return { dirty: true, reason: 'uncommitted changes: M src/p2.js' };
    return { dirty: false };
  };

  const result = await swarmTool.execute(
    { action: 'add', name: 'p', tasks: ['first slice', 'second slice'], brief: 'do the work', workspace: 'branch', channels: ['lane'] },
    { agent: h.rootAgent },
  );
  assert.match(result, /Failed to spawn @p-2: capacity full/u);
  assert.match(result, /No member or channel subscription was left behind/u);
  assert.match(result, /@p-1 workspace removed/u);
  assert.match(result, /@p-2 workspace KEPT/u);
  assert.match(result, /uncommitted changes: M src\/p2\.js/u);
  assert.ok(result.includes(join(h.workRoot, 'ws-p-2')));

  // p-1 was stopped and its clean workspace removed; p-2 was never spawned, so no stop call for it.
  assert.deepEqual(h.stopCalls.map((call) => call.sessionId), ['child-1']);
  assert.deepEqual(h.removeCalls.map((call) => call.path), [join(h.workRoot, 'ws-p-1')]);
  assert.equal(await exists(join(h.workRoot, 'ws-p-1')), false);
  assert.equal(await exists(join(h.workRoot, 'ws-p-2')), true);

  const status = await h.status();
  assert.doesNotMatch(status, /@p-1|@p-2/u);
  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.members['p-1'], undefined);
  assert.equal(saved.members['p-2'], undefined);
  assert.deepEqual(saved.channels.find((item) => item.id === 'lane').subscribers, []);
  assert.equal(await h.head(), headBefore, 'no brief should be posted for a failed add');
  assert.equal(await readFile(join(dir, 'swarm', 'root-1', 'board.jsonl'), 'utf8'), boardRawBefore);

  // Narrator spawn failure leaves no ghost member either.
  h.spawnImpl = async () => {
    throw new Error('narrator unavailable');
  };
  const narratorResult = await swarmTool.execute({ action: 'narrator', name: 'narr' }, { agent: h.rootAgent });
  assert.match(narratorResult, /Failed to spawn narrator @narr: narrator unavailable/u);
  assert.doesNotMatch(await h.status(), /narr/u);
});

test('/swarm off stops children first, preserves dirty workspaces, keeps tools mounted and is root-scoped', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir, extraRoots: ['root-2'] });
  const swarmTool = h.tool('swarm');
  const post = h.tool('post_message');
  const root1 = h.rootAgent;
  const root2 = h.rootById.get('root-2');

  await h.enable('root one task', root1);
  const enableTwo = await h.manager.handleCommand({ agent: root2, rawInput: 'root two task' });
  assert.equal(enableTwo.kind, 'success', enableTwo.text);

  assert.match(
    await swarmTool.execute({ action: 'add', name: 'a', brief: 'A work', workspace: 'share' }, { agent: root1 }),
    /Added @a/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'b', brief: 'B work', workspace: 'branch' }, { agent: root1 }),
    /Added @b/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'c', brief: 'C work' }, { agent: root2 }),
    /Added @c/u,
  );
  // One listener pair per manager (not per swarm/enable/add).
  assert.equal(h.listenerCount('agent/status'), 1);
  assert.equal(h.listenerCount('subagent/end'), 1);

  const pathA = join(h.workRoot, 'ws-a');
  const pathB = join(h.workRoot, 'ws-b');
  assert.equal(await exists(pathA), true);
  assert.equal(await exists(pathB), true);
  h.dirtyImpl = (ws) => {
    if (ws.path.endsWith('ws-b')) return { dirty: true, reason: 'uncommitted changes: M src/b.js' };
    return { dirty: false };
  };
  h.events.length = 0;
  h.stopCalls.length = 0;
  h.removeCalls.length = 0;

  const off = await h.manager.handleCommand({ agent: root1, rawInput: 'off' });
  assert.equal(off.kind, 'success', off.text);
  assert.match(off.text, /Swarm OFF/u);
  assert.match(off.text, /Dirty workspace\(s\) preserved/u);
  assert.ok(off.text.includes(pathB));
  assert.match(off.text, /@a workspace removed/u);
  assert.match(off.text, /@b workspace KEPT/u);

  // All root-1 children are stopped before any workspace removal happens.
  assert.equal(h.stopCalls.length, 2);
  assert.ok(h.stopCalls.every((call) => call.parentId === 'root-1'));
  assert.equal(h.removeCalls.length, 1);
  assert.equal(h.removeCalls[0].path, pathA);
  const stopIndexes = h.events.map((event, index) => (event.startsWith('stop:') ? index : -1)).filter((index) => index >= 0);
  const removeIndexes = h.events.map((event, index) => (event.startsWith('remove:') ? index : -1)).filter((index) => index >= 0);
  assert.equal(stopIndexes.length, 2);
  assert.equal(removeIndexes.length, 1);
  assert.ok(Math.max(...stopIndexes) < Math.min(...removeIndexes), 'stopChild must run before workspace cleanup');
  assert.equal(await exists(pathA), false);
  assert.equal(await exists(pathB), true);

  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.members.a.workspaceMeta, null);
  assert.equal(saved.members.a.workspaceStatus, 'removed');
  assert.equal(saved.members.b.workspaceMeta.path, pathB);
  assert.equal(saved.members.b.workspaceStatus, 'dirty-kept');
  assert.equal(saved.members.b.workspace, pathB);
  assert.equal(saved.members.b.workspace_mode, 'branch');

  // Global tool mount is untouched; off is per-root only.
  assert.equal(h.unmountCalls.length, 0);
  assert.ok(h.registeredTools.has('swarm'));
  assert.match(await post.execute({ text: 'should be rejected' }, { agent: root1 }), /Swarm is OFF/u);
  assert.equal(h.manager.promptTextFor({ agent: root1 }), '');

  // root-2 swarm is completely unaffected and still works.
  const statusTwo = await h.status(root2);
  assert.match(statusTwo, /Swarm "root two task" · ON/u);
  assert.match(statusTwo, /@c \[waiting\]|@c \[working\]/u);
  assert.match(await post.execute({ text: 'root two still alive' }, { agent: root2 }), /Posted #\d+ as @coordinator/u);
  assert.match(h.manager.promptTextFor({ agent: root2 }), /Native Swarm Coordinator/u);
  const savedTwo = JSON.parse(await readFile(join(dir, 'swarm', 'root-2', 'members.json'), 'utf8'));
  assert.equal(savedTwo.enabled, true);
});

test('off/dispose report stop failures honestly and never clean a still-running member workspace', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('stop failure task');
  const swarmTool = h.tool('swarm');
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'w', brief: 'work', workspace: 'share' }, { agent: h.rootAgent }),
    /Added @w/u,
  );
  const wsPath = join(h.workRoot, 'ws-w');
  h.stopImpl = () => false;

  const off = await h.manager.handleCommand({ agent: h.rootAgent, rawInput: 'off' });
  assert.equal(off.kind, 'error');
  assert.match(off.text, /stop failed/u);
  assert.match(off.text, /Cleanup incomplete/u);
  assert.match(off.text, /workspace KEPT/u);
  assert.ok(off.text.includes(wsPath));
  assert.equal(h.removeCalls.length, 0);
  assert.equal(await exists(wsPath), true);
  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.members.w.workspaceStatus, 'cleanup-failed');
  assert.equal(saved.members.w.workspaceMeta.path, wsPath);
  assert.match(saved.members.w.cleanupError.message, /stopChild returned false/u);
});

test('persistence restores enabled/members/channels/seq/read cursors after reload without respawning', async (t) => {
  const dir = await tempDir(t);
  const h1 = createHarness(t, { dir });
  await h1.enable('restore task');
  await h1.tool('swarm').execute({ action: 'channel', op: 'create', channel: 'lane', brief: 'persisted lane' }, { agent: h1.rootAgent });
  await h1.tool('swarm').execute({ action: 'add', name: 'w_1', brief: 'persist me', channels: ['lane'] }, { agent: h1.rootAgent });
  const workerId = h1.agent('child-1').id;
  h1.wakeCalls.length = 0;
  await h1.tool('post_message').execute({ text: 'history one' }, { agent: h1.rootAgent });
  await h1.tool('post_message').execute({ text: 'history two' }, { agent: h1.rootAgent });
  const readResult = await h1.tool('read_board').execute({ since: 2, limit: 1 }, { agent: h1.agent('child-1') });
  assert.match(readResult, /next_since: 3/u);
  const headBefore = await h1.head();
  assert.equal(headBefore, 4);
  const savedBefore = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(savedBefore.members.w_1.lastReadSeq, 3);
  assert.equal(savedBefore.channels.find((chan) => chan.id === 'lane').subscribers.includes('w_1'), true);
  assert.equal(savedBefore.openRequestId, 1, 'explicit enable assigns a UI-open request id');

  // Reload: brand-new manager/agents map; the old child is offline (not registered).
  const h2 = createHarness(t, { dir });
  const ghostWorker = { id: workerId, session: { id: workerId, header: { origin: 'subagent' } } };
  // Prompt text is available immediately after reload, before any tool/command touches memory.
  assert.match(h2.manager.promptTextFor({ agent: h2.rootAgent }), /Native Swarm Coordinator/u);
  assert.match(h2.manager.promptTextFor({ agent: ghostWorker }), /Native Swarm Worker/u);
  assert.equal(h2.spawnCalls.length, 0, 'reload must not respawn restored members');

  const status = await h2.tool('read_board').execute({ status: true }, { agent: h2.rootAgent });
  assert.match(status, /Swarm "restore task" · ON · head #4/u);
  assert.match(status, /@w_1 \[waiting\] worker/u);
  assert.match(status, /unread 1/u);
  assert.equal(h2.agent(workerId), undefined, 'offline child is not in the new live agents map');
  assert.equal(h2.spawnCalls.length, 0);
  assert.equal(h2.stopCalls.length, 0);
  const list = await h2.tool('swarm').execute({ action: 'channel', op: 'list' }, { agent: h2.rootAgent });
  assert.match(list, /#lane · persisted lane/u);

  // seq continues after the restored head; read cursor stays at 1.
  const nextPost = await h2.tool('post_message').execute({ text: 'after reload' }, { agent: h2.rootAgent });
  assert.match(nextPost, /Posted #5 as @coordinator/u);
  const savedAfter = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(savedAfter.seq, 5);
  assert.equal(savedAfter.members.w_1.lastReadSeq, 3);
  assert.equal(savedAfter.members.w_1.state, 'waiting');
  assert.equal(savedAfter.members.w_1.workspaceMode, 'inherit');
  assert.equal(savedAfter.enabled, true);

  const rootPartial = await h2.tool('read_board').execute({ since: 0, limit: 2, channel: '*' }, { agent: h2.rootAgent });
  assert.match(rootPartial, /next_since: 2/u);
  assert.match(rootPartial, /has_more: true/u);

  // A live root event for the offline child is harmless and does not auto-spawn anything.
  h2.emit('agent/status', { agent: { ...ghostWorker, status: 'idle' }, status: 'idle' });
  h2.emit('subagent/end', { id: workerId, stopReason: 'completed' });
  assert.equal(h2.spawnCalls.length, 0);
  assert.match(await h2.status(), /@w_1 \[waiting\]/u);

  // A later explicit /swarm enable is a new open request (the tab may already
  // have been closed once); the persisted id must advance across reloads.
  const reopened = await h2.manager.handleCommand({ agent: h2.rootAgent, rawInput: 'on' });
  assert.equal(reopened.kind, 'success');
  const savedReopened = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(savedReopened.openRequestId, 2);
});

test('swarm_wait times out, wakes on mentions, ignores non-matching posts, wakes on status change, and aborts cleanly', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  await h.enable('wait task');
  const post = h.tool('post_message');
  const wait = h.tool('swarm_wait');
  const swarmTool = h.tool('swarm');
  await swarmTool.execute({ action: 'add', name: 'w_1', brief: 'wait worker' }, { agent: h.rootAgent });
  const worker = h.agent('child-1');
  const head0 = await h.head();

  // 1. Timeout returns and cleans its timer.
  const started = Date.now();
  const timedOut = await wait.execute({ since: head0, timeout_ms: 30 }, { agent: worker });
  const elapsed = Date.now() - started;
  assert.match(timedOut, /no matching post after #\d+ within 30ms/u);
  assert.ok(elapsed >= 20, `timeout fired too early (${elapsed}ms)`);
  assert.ok(elapsed < 1500, `timeout took too long (${elapsed}ms)`);

  // 2. A mention wakes the waiter and returns the post plus next_since.
  const head1 = await h.head();
  const pendingMention = wait.execute({ since: head1, timeout_ms: 3000 }, { agent: worker });
  await sleep(15);
  const mentionPost = await post.execute({ text: '@w_1 please check the diff' }, { agent: h.rootAgent });
  assert.match(mentionPost, /Woke @w_1/u);
  const mentionResult = await pendingMention;
  assert.match(mentionResult, /#\d+ @coordinator\n@w_1 please check the diff/u);
  assert.match(mentionResult, /next_since: \d+/u);

  // 3. mentions_only=true ignores a plain broadcast; timeout still fires.
  const head2 = await h.head();
  const pendingPlain = wait.execute({ since: head2, timeout_ms: 40 }, { agent: worker });
  await sleep(10);
  const plainPost = await post.execute({ text: 'ordinary chatter with no mention' }, { agent: h.rootAgent });
  assert.doesNotMatch(plainPost, /Woke/u);
  const plainOutcome = await pendingPlain;
  assert.match(plainOutcome, /no matching post/u);

  // 4. A member status change wakes waiters with a status summary.
  worker.status = 'running';
  const head3 = await h.head();
  const pendingStatus = wait.execute({ since: head3, mentions_only: false, timeout_ms: 3000 }, { agent: worker });
  await sleep(15);
  worker.status = 'idle';
  h.emit('agent/status', { agent: worker, status: 'idle' });
  const statusOutcome = await pendingStatus;
  assert.match(statusOutcome, /\(swarm status: @w_1 is now waiting/u);
  assert.match(statusOutcome, /head is #\d+/u);

  // 5. Abort resolves promptly and does not leak a pending waiter.
  const controller = new AbortController();
  const head4 = await h.head();
  const pendingAbort = wait.execute({ since: head4, timeout_ms: 5000 }, { agent: worker, signal: controller.signal });
  await sleep(10);
  controller.abort();
  const abortOutcome = await pendingAbort;
  assert.match(abortOutcome, /wait aborted/u);

  // 6. subagent/end also marks the member waiting and wakes a status waiter.
  worker.status = 'running';
  h.emit('agent/status', { agent: worker, status: 'running' });
  const head5 = await h.head();
  const pendingEnd = wait.execute({ since: head5, timeout_ms: 3000 }, { agent: worker });
  await sleep(15);
  worker.status = 'idle';
  h.emit('subagent/end', { id: worker.id, stopReason: 'completed' });
  const endOutcome = await pendingEnd;
  assert.match(endOutcome, /\(swarm status: @w_1 ended its run and is waiting/u);
  assert.match(await h.status(), /@w_1 \[waiting\]/u);
  await sleep(40);
  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.members.w_1.lastStopReason, 'completed');
});

test('promptTextFor is dynamic per agent (root enabled, registered worker, narrator/unknown empty)', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir });
  assert.equal(h.manager.promptTextFor({ agent: h.rootAgent }), '');
  assert.equal(h.manager.promptTextFor({}), '');
  await h.enable('prompt task');
  const swarmTool = h.tool('swarm');
  const post = h.tool('post_message');

  assert.match(h.manager.promptTextFor({ agent: h.rootAgent }), /Native Swarm Coordinator/u);
  const section = h.promptSections.get('agy-native:swarm');
  assert.ok(section, 'mount should register the prompt section');
  assert.match(section.text({ agent: h.rootAgent }), /Native Swarm Coordinator/u);

  await swarmTool.execute({ action: 'add', name: 'w_1', brief: 'worker prompt check' }, { agent: h.rootAgent });
  const worker = h.agent('child-1');
  assert.match(h.manager.promptTextFor({ agent: worker }), /Native Swarm Worker/u);
  assert.match(section.text({ agent: worker }), /Native Swarm Worker/u);
  assert.equal(h.manager.promptTextFor({ agent: { id: 'other', session: { id: 'other', header: { origin: 'user' } } } }), '');

  const narratorResult = await swarmTool.execute({ action: 'narrator', name: 'narr' }, { agent: h.rootAgent });
  assert.match(narratorResult, /Narrator @narr started/u);
  const narrator = h.agent('child-2');
  assert.equal(h.manager.promptTextFor({ agent: narrator }), '');
  const narratorPrompt = h.spawnCalls[h.spawnCalls.length - 1].text;
  assert.ok(narratorPrompt.includes(join(dir, 'swarm', 'root-1', 'view.json')));
  assert.match(narratorPrompt, /Write ONLY/u);
  assert.match(await post.execute({ text: 'hello' }, { agent: h.rootAgent }), /Posted #\d+ as @coordinator/u);

  // Member kill removes the worker prompt; root prompt persists while enabled.
  await swarmTool.execute({ action: 'kill', name: 'w_1' }, { agent: h.rootAgent });
  assert.equal(h.manager.promptTextFor({ agent: worker }), '');
  assert.match(h.manager.promptTextFor({ agent: h.rootAgent }), /Native Swarm Coordinator/u);

  await h.manager.handleCommand({ agent: h.rootAgent, rawInput: 'off' });
  assert.equal(h.manager.promptTextFor({ agent: h.rootAgent }), '');
  assert.equal(h.manager.promptTextFor({ agent: narrator }), '');
});

test('monitor timer is unref-ed and cleared on off; disposeAll stops children, cleans workspaces and disposes listeners', async (t) => {
  const dir = await tempDir(t);
  let unrefCalls = 0;
  let cleared = 0;
  let intervalCallback = null;
  let intervalMs = 0;
  const fakeSetInterval = (fn, ms) => {
    intervalCallback = fn;
    intervalMs = ms;
    return {
      unref() {
        unrefCalls += 1;
      },
    };
  };
  const fakeClearInterval = () => {
    cleared += 1;
  };
  const h = createHarness(t, { dir, setInterval: fakeSetInterval, clearInterval: fakeClearInterval });
  await h.enable('monitor task');
  assert.equal(unrefCalls, 1);
  assert.equal(intervalMs, 60000);
  assert.equal(typeof intervalCallback, 'function');

  const swarmTool = h.tool('swarm');
  await swarmTool.execute({ action: 'add', name: 'w', brief: 'workspace cleanup check', workspace: 'share' }, { agent: h.rootAgent });
  const wsPath = join(h.workRoot, 'ws-w');
  const child = h.agent('child-1');
  assert.equal(await exists(wsPath), true);
  h.stopCalls.length = 0;
  h.removeCalls.length = 0;

  await h.manager.disposeAll();
  assert.equal(h.listenerCount('agent/status'), 0);
  assert.equal(h.listenerCount('subagent/end'), 0);
  assert.equal(cleared, 1);
  assert.deepEqual(h.stopCalls.map((call) => call.sessionId), ['child-1']);
  assert.equal(h.removeCalls.length, 1);
  assert.equal(await exists(wsPath), false);
  assert.equal(child.status, 'idle');
  const saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.enabled, true, 'disposeAll is runtime teardown, not /swarm off');
  assert.equal(saved.members.w.workspaceStatus, 'removed');

  // Further emits after dispose are ignored (no listeners, no throw).
  h.emit('agent/status', { agent: child, status: 'running' });
  h.emit('subagent/end', { id: child.id });
});

test('off on an already disabled root is harmless; monitor action on/off toggles and persists', async (t) => {
  const dir = await tempDir(t);
  let cleared = 0;
  let unref = 0;
  const h = createHarness(t, {
    dir,
    setInterval: () => ({
      unref() {
        unref += 1;
      },
    }),
    clearInterval: () => {
      cleared += 1;
    },
  });
  const firstOff = await h.manager.handleCommand({ agent: h.rootAgent, rawInput: 'off' });
  assert.equal(firstOff.kind, 'success');
  assert.match(firstOff.text, /was already OFF/u);
  assert.equal(unref, 0);

  await h.enable('monitor toggle');
  assert.equal(unref, 1);
  const offMonitor = await h.tool('swarm').execute({ action: 'monitor', brief: 'off' }, { agent: h.rootAgent });
  assert.match(offMonitor, /Monitor OFF/u);
  assert.equal(cleared, 1);
  let saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.monitorEnabled, false);
  assert.match(await h.status(), /monitor: OFF/u);
  const onMonitor = await h.tool('swarm').execute({ action: 'monitor', brief: 'on' }, { agent: h.rootAgent });
  assert.match(onMonitor, /Monitor ON/u);
  saved = JSON.parse(await readFile(join(dir, 'swarm', 'root-1', 'members.json'), 'utf8'));
  assert.equal(saved.monitorEnabled, true);
  assert.match(await h.tool('swarm').execute({ action: 'monitor', brief: 'sideways' }, { agent: h.rootAgent }), /monitor expects brief/u);
});

test('disposeAll stops active children of every root before touching any workspace', async (t) => {
  const dir = await tempDir(t);
  const h = createHarness(t, { dir, extraRoots: ['root-2'] });
  const root2 = h.rootById.get('root-2');
  await h.enable('first root task', h.rootAgent);
  await h.enable('second root task', root2);
  const swarmTool = h.tool('swarm');
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'w1', brief: 'first branch worker', workspace: 'branch' }, { agent: h.rootAgent }),
    /Added @w1/u,
  );
  assert.match(
    await swarmTool.execute({ action: 'add', name: 'w2', brief: 'second branch worker', workspace: 'branch' }, { agent: root2 }),
    /Added @w2/u,
  );

  const reports = await h.manager.disposeAll();
  assert.equal(reports.length, 2);
  for (const report of reports) {
    assert.deepEqual(report.failures, []);
    assert.equal(report.workspaces.length, 1);
    assert.equal(report.workspaces[0].removed, true);
  }
  const stopIndexes = h.events.map((event, index) => (event.startsWith('stop:') ? index : -1)).filter((index) => index >= 0);
  const removeIndexes = h.events.map((event, index) => (event.startsWith('remove:') ? index : -1)).filter((index) => index >= 0);
  assert.equal(stopIndexes.length, 2);
  assert.equal(removeIndexes.length, 2);
  assert.ok(Math.max(...stopIndexes) < Math.min(...removeIndexes), `all stops must precede every workspace removal: ${h.events.join(' | ')}`);
  assert.equal(h.listenerCount('agent/status'), 0);
  assert.equal(h.listenerCount('subagent/end'), 0);
});
