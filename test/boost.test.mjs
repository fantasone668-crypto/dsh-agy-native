import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBoostManager } from '../src/boost.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function findBoostFile(env, rootId = 'root-a') {
  const files = await readdir(env.stateBase);
  const match = files.find((f) => f.startsWith(`boost-${rootId}-`) && f.endsWith('.json'));
  assert.ok(match, `expected a boost state file for ${rootId} in ${env.stateBase}, got ${files.join(', ')}`);
  return join(env.stateBase, match);
}

async function readSaved(env, rootId = 'root-a') {
  return JSON.parse(await readFile(await findBoostFile(env, rootId), 'utf8'));
}

async function makeEnv({ withSubagents = true, timeoutMs, childStatus = 'running' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-boost-test-'));
  const stateBase = join(dir, 'state');
  const home = join(dir, 'home');
  const logs = [];
  const agentsById = new Map();
  const rootList = [];
  const spawned = [];
  const sent = [];
  const interrupted = [];
  const selected = [];
  const mountCalls = [];
  const unmountCalls = [];
  const registeredTools = new Map();

  const env = {
    dir,
    stateBase,
    home,
    logs,
    agentsById,
    rootList,
    spawned,
    sent,
    interrupted,
    selected,
    mountCalls,
    unmountCalls,
    registeredTools,
    spawnImpl: null,
    sendImpl: null,
    interruptImpl: null,
    selectImpl: null,
    mountImpl: null,
    steerImpl: null,
    childStatus,
  };

  env.addAgent = (id, header = {}) => {
    const agent = {
      id,
      session: { id, header },
      status: 'idle',
      steered: [],
      steer(message) {
        const result = env.steerImpl ? env.steerImpl(agent, message) : undefined;
        agent.steered.push(message);
        return result;
      },
    };
    agentsById.set(id, agent);
    if (header.origin !== 'subagent') rootList.push(agent);
    return agent;
  };

  env.rootA = env.addAgent('root-a');
  env.rootB = env.addAgent('root-b');
  env.subA = env.addAgent('sub-a', { origin: 'subagent', parentRootId: 'root-a' });

  env.createManager = (options = {}) => {
    const subagents = withSubagents
      ? {
          rootOf: (agent) => agentsById.get(agent?.session?.header?.parentRootId) ?? agent,
          startActivation: async (spec) => {
            spawned.push(spec);
            if (env.spawnImpl) return await env.spawnImpl(spec, spawned.length);
            const childId = `child-${spawned.length}`;
            agentsById.set(childId, {
              id: childId,
              session: { id: childId, header: { origin: 'subagent', parentRootId: spec.parent?.id } },
              status: env.childStatus,
              steered: [],
            });
            return { childId, messageId: `msg-${spawned.length}` };
          },
          sendMessage: async (parent, childId, content, sendOptions) => {
            sent.push({ parent, childId, content, options: sendOptions });
            if (env.sendImpl) return await env.sendImpl(parent, childId, content, sendOptions);
            return { messageId: `continued-${sent.length}` };
          },
          interrupt: (childId, authority) => {
            interrupted.push({ childId, authority });
            if (env.interruptImpl) env.interruptImpl(childId, authority);
          },
          selectModel: async (childId, selection, authority, signal) => {
            selected.push({ childId, selection, authority, signal });
            if (env.selectImpl) return await env.selectImpl(childId, selection, authority, signal);
            return selection;
          },
        }
      : undefined;

    const ctx = {
      homePaths: { dshHome: home },
      logger: { warn: (message) => logs.push(String(message)) },
      agents: {
        get: (id) => agentsById.get(id),
        list: () => rootList,
      },
      tools: {
        register: (spec) => {
          registeredTools.set(spec.name, spec);
          return () => registeredTools.delete(spec.name);
        },
      },
      ...(subagents ? { subagents } : {}),
    };

    const defineTool = (definition) => definition;
    const deps = {
      defineTool,
      createUserMessage: (message) => ({ ...message }),
      mount: (feature, specs, prompt) => {
        mountCalls.push({ feature, specs, prompt });
        if (env.mountImpl) env.mountImpl(feature, specs, prompt);
        for (const spec of specs) registeredTools.set(spec.name, spec);
      },
      unmount: (feature) => {
        unmountCalls.push(feature);
      },
      ...(options.useDefaultStateDir ? {} : { stateDir: options.stateDir ?? stateBase }),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(options.deps ?? {}),
    };
    return createBoostManager(ctx, deps);
  };

  env.cleanup = () => rm(dir, { recursive: true, force: true });
  return env;
}

function toolFor(manager) {
  assert.ok(manager.toolSpecs.length > 0, 'boost tool should be registered');
  return manager.toolSpecs[0];
}

test('persists enabled/routes/lastRun and reloads the same root with model applied to next spawn', async () => {
  const env = await makeEnv();
  try {
    const m1 = env.createManager();
    await m1.ready;

    const kickoff = await m1.handleCommand({ agent: env.rootA, rawInput: 'fix login race' });
    assert.equal(kickoff.kind, 'success');
    assert.match(kickoff.text, /Boost ON/);
    assert.equal(env.rootA.steered.length, 1);
    assert.match(env.rootA.steered[0].content[0].text, /fix login race/);
    assert.equal(env.mountCalls.length, 1);
    assert.equal(env.mountCalls[0].feature, 'boost');
    assert.match(m1.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);

    const model = await m1.handleCommand({ agent: env.rootA, rawInput: 'model DeepCoder anthropic/claude-test' });
    assert.equal(model.kind, 'success');
    assert.match(model.text, /DeepCoder default model set to anthropic\/claude-test/);

    const tool = toolFor(m1);
    const dispatched = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'fix login race' },
      { agent: env.rootA },
    );
    assert.match(dispatched, /^Dispatched DeepCoder as @deepcoder/);
    assert.equal(env.spawned.length, 1);
    assert.equal(env.spawned[0].provider, 'spawn');
    assert.deepEqual(env.spawned[0].agentOptions, { provider: 'anthropic', model: 'claude-test' });
    assert.ok(env.spawned[0].signal instanceof AbortSignal);
    assert.match(env.spawned[0].prompt[0].text, /You are DeepCoder/);

    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.version, 1);
    assert.equal(saved.rootId, 'root-a');
    assert.equal(saved.enabled, true);
    assert.equal(saved.models.DeepCoder, 'anthropic/claude-test');
    assert.equal(saved.models.DeepInvestigator, null);
    assert.equal(saved.lastRun.kind, 'dispatch');
    assert.equal(saved.lastRun.status, 'running');
    assert.equal(saved.lastRun.childId, 'child-1');
    assert.ok(saved.lastRun.runId);
    assert.ok(saved.lastRun.updatedAt);
    assert.ok(saved.lastRun.startedAt);
    assert.equal(saved.lastRun.error, null);
    assert.equal(saved.lastRun.brief, 'fix login race');

    const files = await readdir(env.stateBase);
    assert.ok(files.every((f) => !f.endsWith('.tmp')), 'atomic writes must not leave temp files behind');

    // Simulate a process restart: fresh manager, same stateDir/root agent.
    const m2 = env.createManager();
    await m2.ready;
    assert.equal(env.mountCalls.length, 2, 'persisted enabled state remounts the global tools/prompt');
    assert.match(m2.promptTextFor({ agent: env.rootA }), /## Boost/);
    assert.equal(m2.promptTextFor({ agent: env.rootB }), '');

    const status = await m2.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Boost ON/);
    assert.match(status.text, /DeepCoder=anthropic\/claude-test/);
    assert.match(status.text, /runId=/);
    assert.match(status.text, /status=interrupted/, 'a stale running record becomes interrupted after reload');
    assert.match(status.text, /process restarted before the run completed/);

    const second = await toolFor(m2).execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'next task after restart' },
      { agent: env.rootA },
    );
    assert.match(second, /^Dispatched DeepCoder as @deepcoder/);
    assert.equal(env.spawned.length, 2);
    assert.deepEqual(env.spawned[1].agentOptions, { provider: 'anthropic', model: 'claude-test' });

    await m2.disposeAll();
    await m1.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('default stateDir is <dshHome>/agy-native/boost', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager({ useDefaultStateDir: true });
    await m.ready;
    const res = await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    assert.equal(res.kind, 'success');
    const files = await readdir(join(env.home, 'agy-native', 'boost'));
    assert.ok(files.some((f) => f.startsWith('boost-root-a-') && f.endsWith('.json')));
    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('isolates roots, off never globally unmounts, and promptTextFor only matches the enabled root', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepInvestigator openai/gpt-5' });

    const statusB = await m.handleCommand({ agent: env.rootB, rawInput: 'status' });
    assert.match(statusB.text, /Boost OFF/);
    assert.match(statusB.text, /DeepInvestigator=inherit/);
    assert.equal(m.promptTextFor({ agent: env.rootB }), '');
    assert.match(m.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);
    assert.equal(m.promptTextFor({ agent: env.subA }), '');
    assert.equal(m.promptTextFor({}), '');

    // Single-root off must not unmount the global tools/prompt registration.
    const offB = await m.handleCommand({ agent: env.rootB, rawInput: 'off' });
    assert.equal(offB.kind, 'success');
    assert.equal(env.unmountCalls.length, 0);
    assert.match(m.promptTextFor({ agent: env.rootA }), /Boost/);

    const offA = await m.handleCommand({ agent: env.rootA, rawInput: 'off' });
    assert.equal(offA.kind, 'success');
    assert.equal(env.unmountCalls.length, 0);
    assert.equal(m.promptTextFor({ agent: env.rootA }), '');
    assert.equal((await readSaved(env, 'root-a')).enabled, false);

    const statusA = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(statusA.text, /Boost OFF/);
    assert.match(statusA.text, /DeepInvestigator=openai\/gpt-5/);
    assert.match(statusA.text, /\(no active specialists\)/);

    const files = await readdir(env.stateBase);
    const aFile = files.find((f) => f.startsWith('boost-root-a-'));
    const bFile = files.find((f) => f.startsWith('boost-root-b-'));
    assert.ok(aFile && bFile && aFile !== bFile, 'each root uses its own state file');

    await m.disposeAll();
    assert.deepEqual(env.unmountCalls, ['boost']);
    await m.disposeAll();
    assert.deepEqual(env.unmountCalls, ['boost'], 'disposeAll is idempotent');
  } finally {
    await env.cleanup();
  }
});

test('concurrency: new dispatch supersedes a pending run, stops live/late children, and stale results cannot overwrite', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    const gateA = deferred();
    env.spawnImpl = async (_spec, index) => {
      if (index === 1) return await gateA.promise;
      if (index === 2) {
        env.agentsById.set('child-B', {
          id: 'child-B',
          session: { id: 'child-B', header: { origin: 'subagent', parentRootId: 'root-a' } },
          status: 'running',
          steered: [],
        });
        return { childId: 'child-B', messageId: 'msg-B' };
      }
      throw new Error('unexpected spawn');
    };

    const pA = tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'task A' }, { agent: env.rootA });
    await waitUntil(() => env.spawned.length === 1);
    const savedA = await readSaved(env, 'root-a');
    assert.equal(savedA.lastRun.status, 'starting');
    const runAId = savedA.lastRun.runId;
    assert.equal(savedA.lastRun.specialist, 'DeepCoder');

    // A new task starts while A is still resolving: A's controller must be aborted.
    const textB = await tool.execute(
      { action: 'dispatch', specialist: 'DeepInvestigator', brief: 'task B' },
      { agent: env.rootA },
    );
    assert.match(textB, /^Dispatched DeepInvestigator as @deepinvestigator/);

    // A's promise settles late with a child id: that late child must be stopped, not adopted.
    gateA.resolve({ childId: 'child-A-late', messageId: 'msg-A' });
    const textA = await pA;
    assert.match(textA, /cancel|supersed/i);
    await waitUntil(() => env.interrupted.some((x) => x.childId === 'child-A-late'));

    let status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /status=running/);
    assert.match(status.text, /specialist=DeepInvestigator/);
    assert.match(status.text, /child=child-B/);
    assert.match(status.text, /@deepinvestigator \[working\] DeepInvestigator/);
    assert.doesNotMatch(status.text, /child-A-late/);

    let saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.runId !== runAId, true, 'stale runId must not remain current');
    assert.equal(saved.lastRun.childId, 'child-B');
    assert.equal(saved.lastRun.specialist, 'DeepInvestigator');

    // A subsequent new task stops the previously live child-B before spawning the new one.
    env.spawnImpl = null;
    const textC = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'task C' },
      { agent: env.rootA },
    );
    assert.match(textC, /^Dispatched DeepCoder as @deepcoder/);
    assert.ok(env.interrupted.some((x) => x.childId === 'child-B'), 'old live child must be interrupted');
    saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.childId, 'child-3');
    assert.equal(saved.lastRun.specialist, 'DeepCoder');

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('spawn failure is marked failed, persisted, returned, and visible in status', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    env.spawnImpl = async () => {
      throw new Error('spawn boom');
    };
    const failed = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'will fail' },
      { agent: env.rootA },
    );
    assert.match(failed, /^Failed to dispatch DeepCoder as @deepcoder: spawn boom/);
    assert.doesNotMatch(failed, /^Dispatched/);

    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.status, 'failed');
    assert.equal(saved.lastRun.error, 'spawn boom');
    assert.equal(saved.lastRun.message, 'spawn boom');
    assert.equal(saved.lastRun.kind, 'dispatch');
    assert.equal(saved.lastRun.specialist, 'DeepCoder');
    assert.ok(saved.lastRun.runId);
    assert.ok(saved.lastRun.finishedAt);
    assert.equal(saved.lastRun.childId, null);

    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /status=failed/);
    assert.match(status.text, /error: spawn boom/);
    assert.match(status.text, /runId=/);
    assert.match(status.text, /\(no active specialists\)/);

    // Missing child id from the host is a failure too, never a half-open instance.
    env.spawnImpl = async () => ({});
    const noId = await tool.execute(
      { action: 'dispatch', specialist: 'DeepInvestigator', brief: 'no child id' },
      { agent: env.rootA },
    );
    assert.match(noId, /^Failed to dispatch DeepInvestigator as @deepinvestigator: host startActivation returned no child session id/);
    assert.equal((await readSaved(env, 'root-a')).lastRun.status, 'failed');
    const status2 = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status2.text, /no child session id/);

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('followup send failure is marked failed and reported; success keeps the same instance', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    const dispatched = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'initial pass' },
      { agent: env.rootA },
    );
    assert.match(dispatched, /^Dispatched DeepCoder as @deepcoder/);

    const ok = await tool.execute(
      { action: 'followup', name: '@DeepCoder', brief: 'add concurrency test' },
      { agent: env.rootA },
    );
    assert.match(ok, /^Sent followup to @deepcoder \(same context preserved\)\./);
    assert.equal(env.sent.length, 1);
    assert.equal(env.sent[0].childId, 'child-1');
    assert.match(env.sent[0].content[0].text, /^\[followup\]\nadd concurrency test/);
    assert.equal(env.spawned.length, 1, 'followup must not spawn a new specialist');
    let saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.kind, 'followup');
    assert.equal(saved.lastRun.status, 'running');
    assert.equal(saved.lastRun.childId, 'child-1');

    env.sendImpl = async () => {
      throw new Error('send boom');
    };
    const failed = await tool.execute(
      { action: 'followup', name: 'deepcoder', brief: 'more gaps' },
      { agent: env.rootA },
    );
    assert.match(failed, /^Failed to send followup to @deepcoder: send boom/);
    assert.doesNotMatch(failed, /^Sent/);
    saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.kind, 'followup');
    assert.equal(saved.lastRun.status, 'failed');
    assert.equal(saved.lastRun.error, 'send boom');
    assert.ok(saved.lastRun.runId);
    assert.ok(saved.lastRun.finishedAt);
    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /status=failed/);
    assert.match(status.text, /send boom/);

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('timeouts fail promptly, clear timers, and stop a child that spawns late', async () => {
  const env = await makeEnv({ timeoutMs: 45 });
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    const never = deferred();
    env.spawnImpl = async () => await never.promise;
    const startedAt = Date.now();
    const timedOut = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'slow spawn' },
      { agent: env.rootA },
    );
    const elapsed = Date.now() - startedAt;
    assert.match(timedOut, /^Failed to dispatch DeepCoder as @deepcoder: timed out after 45ms waiting for subagent spawn/);
    assert.ok(elapsed < 1500, `timeout should return promptly, took ${elapsed}ms`);

    let saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.status, 'failed');
    assert.match(saved.lastRun.error, /timed out after 45ms/);
    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /status=failed/);
    assert.match(status.text, /timed out after 45ms/);
    assert.match(status.text, /\(no active specialists\)/);

    // The abandoned host promise resolves late: the late child must be stopped and
    // must not replace the failed record with a running one.
    never.resolve({ childId: 'child-timeout-late', messageId: 'late' });
    await waitUntil(() => env.interrupted.some((x) => x.childId === 'child-timeout-late'));
    saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.status, 'failed');
    assert.equal(saved.lastRun.childId, null);
    assert.match(saved.lastRun.message, /late child child-timeout-late cleaned up/);
    assert.match(saved.lastRun.error, /timed out after 45ms/);

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('followup timeout fails and does not hang', async () => {
  const env = await makeEnv({ timeoutMs: 45 });
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);
    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'ok' }, { agent: env.rootA });

    const neverSend = deferred();
    env.sendImpl = async () => await neverSend.promise;
    const startedAt = Date.now();
    const timedOut = await tool.execute(
      { action: 'followup', name: 'deepcoder', brief: 'slow send' },
      { agent: env.rootA },
    );
    assert.ok(Date.now() - startedAt < 1500);
    assert.match(timedOut, /^Failed to send followup to @deepcoder: timed out after 45ms waiting for subagent send/);
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.lastRun.status, 'failed');
    assert.match(saved.lastRun.error, /timed out after 45ms/);
    neverSend.resolve({ messageId: 'late-send' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await readSaved(env, 'root-a')).lastRun.status, 'failed');

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('invalid arguments return usage/error text instead of throwing', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    const tool = toolFor(m);

    const empty = await m.handleCommand({ agent: env.rootA, rawInput: '   ' });
    assert.equal(empty.kind, 'error');
    assert.match(empty.text, /^Usage: \/boost <task>/);

    const help = await m.handleCommand({ agent: env.rootA, rawInput: 'help' });
    assert.equal(help.kind, 'success');
    assert.match(help.text, /Usage: \/boost/);

    for (const rawInput of [
      'model',
      'model DeepCoder',
      'model DeepCoder p/m extra',
      'model Wizard p/m',
      'model DeepCoder not-a-route',
      'model DeepCoder /model',
      'model DeepCoder provider/',
      'model DeepCoder provider/model withspace',
    ]) {
      const res = await m.handleCommand({ agent: env.rootA, rawInput });
      assert.equal(res.kind, 'error', `expected error for "${rawInput}"`);
      assert.match(res.text, /Usage: \/boost model|Invalid route|Unknown role/);
    }
    assert.equal(m.promptTextFor({ agent: env.rootA }), '', 'invalid commands must not enable boost');

    for (const rawInput of ['status extra', 'off extra']) {
      const res = await m.handleCommand({ agent: env.rootA, rawInput });
      assert.equal(res.kind, 'error', `expected usage error for "${rawInput}"`);
      assert.match(res.text, /^Usage: \/boost (status|off)/);
    }

    const unknown = await tool.execute({ action: 'zap' }, { agent: env.rootA });
    assert.match(unknown, /^Unknown action "zap"\./);
    const noArgs = await tool.execute(undefined, { agent: env.rootA });
    assert.match(noArgs, /^Unknown action "undefined"\./);

    const noBrief = await tool.execute({ action: 'dispatch', specialist: 'DeepCoder' }, { agent: env.rootA });
    assert.match(noBrief, /^dispatch requires `brief`\./);
    const badSpecialist = await tool.execute({ action: 'dispatch', specialist: 'Wizard', brief: 'x' }, { agent: env.rootA });
    assert.match(badSpecialist, /^Invalid specialist "Wizard"/);
    const badModel = await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'x', model: 'badroute' },
      { agent: env.rootA },
    );
    assert.match(badModel, /^Invalid model route/);
    assert.equal(env.spawned.length, 0, 'validation failures must not spawn');

    const noName = await tool.execute({ action: 'followup', brief: 'x' }, { agent: env.rootA });
    assert.match(noName, /^followup requires `name`/);
    const missing = await tool.execute({ action: 'followup', name: 'deepcoder', brief: 'x' }, { agent: env.rootA });
    assert.match(missing, /^No active specialist named @deepcoder\./);
    const noFollowBrief = await tool.execute({ action: 'followup', name: 'deepcoder' }, { agent: env.rootA });
    assert.match(noFollowBrief, /^No active specialist named @deepcoder\./);
    const killNoName = await tool.execute({ action: 'kill' }, { agent: env.rootA });
    assert.match(killNoName, /^kill requires `name`/);
    const killMissing = await tool.execute({ action: 'kill', name: 'deepcoder' }, { agent: env.rootA });
    assert.match(killMissing, /^No specialist named @deepcoder\./);

    // Invalid state on disk is not an exception either; status reports OFF with a warning.
    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Boost OFF/);

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('model changes persist and are used by later dispatches; running instance is not falsely hot-switched', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    const initial = await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepCoder p1/m1' });
    assert.equal(initial.kind, 'success');
    assert.match(initial.text, /will be used by the next dispatch/);

    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'first' }, { agent: env.rootA });
    assert.equal(env.spawned.length, 1);
    assert.deepEqual(env.spawned[0].agentOptions, { provider: 'p1', model: 'm1' });

    // child-1 is running: changing the default must NOT call selectModel or claim a hot switch.
    const whileRunning = await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepCoder p2/m2' });
    assert.equal(whileRunning.kind, 'success');
    assert.match(whileRunning.text, /next dispatch/);
    assert.match(whileRunning.text, /currently running @deepcoder keeps the model it started with/);
    assert.equal(env.selected.length, 0);
    assert.equal((await readSaved(env, 'root-a')).models.DeepCoder, 'p2/m2');

    // The next dispatch (a new task) uses the new route without any restart.
    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'second' }, { agent: env.rootA });
    assert.equal(env.spawned.length, 2);
    assert.deepEqual(env.spawned[1].agentOptions, { provider: 'p2', model: 'm2' });
    assert.ok(env.interrupted.some((x) => x.childId === 'child-1'), 'old instance stopped before new dispatch');

    // Make the live instance idle: changing the model should update it via selectModel.
    env.agentsById.get('child-2').status = 'idle';
    const whileIdle = await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepCoder p3/m3' });
    assert.equal(whileIdle.kind, 'success');
    assert.match(whileIdle.text, /applied to the existing @deepcoder/);
    assert.equal(env.selected.length, 1);
    assert.equal(env.selected[0].childId, 'child-2');
    assert.deepEqual(env.selected[0].selection, { provider: 'p3', model: 'm3' });
    assert.equal(env.selected[0].authority.kind, 'ancestor');
    assert.equal(env.selected[0].authority.agent, env.rootA);

    // A per-dispatch override wins for that dispatch only and is validated.
    await tool.execute(
      { action: 'dispatch', specialist: 'DeepCoder', brief: 'override', model: 'p4/m4' },
      { agent: env.rootA },
    );
    assert.equal(env.spawned.length, 3);
    assert.deepEqual(env.spawned[2].agentOptions, { provider: 'p4', model: 'm4' });
    assert.equal((await readSaved(env, 'root-a')).models.DeepCoder, 'p3/m3');

    // If updating the idle instance fails, the command says so and the default still applies next dispatch.
    env.agentsById.get('child-3').status = 'idle';
    env.selectImpl = async () => {
      throw new Error('model apply exploded');
    };
    const failedApply = await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepCoder p5/m5' });
    assert.equal(failedApply.kind, 'success');
    assert.match(failedApply.text, /could not be updated \(model apply exploded\)/);
    assert.match(failedApply.text, /new default applies to the next dispatch/);
    assert.doesNotMatch(failedApply.text, /has also been applied/);
    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'third' }, { agent: env.rootA });
    assert.deepEqual(env.spawned[3].agentOptions, { provider: 'p5', model: 'm5' });

    // DeepInvestigator is routed independently and gets its persisted default.
    await m.handleCommand({ agent: env.rootA, rawInput: 'model DeepInvestigator openai/gpt-5' });
    await tool.execute({ action: 'dispatch', specialist: 'DeepInvestigator', brief: 'investigate' }, { agent: env.rootA });
    assert.deepEqual(env.spawned[4].agentOptions, { provider: 'openai', model: 'gpt-5' });
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.models.DeepCoder, 'p5/m5');
    assert.equal(saved.models.DeepInvestigator, 'openai/gpt-5');

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('off cancels a live run, stops the child, aborts an in-flight spawn, and reports stop failures', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const tool = toolFor(m);

    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'live run' }, { agent: env.rootA });
    assert.equal(m.promptTextFor({ agent: env.rootA }).length > 0, true);
    const off = await m.handleCommand({ agent: env.rootA, rawInput: 'off' });
    assert.equal(off.kind, 'success');
    assert.match(off.text, /^Boost OFF\./);
    assert.ok(env.interrupted.some((x) => x.childId === 'child-1'));
    assert.equal(env.unmountCalls.length, 0, 'off must not unmount globally');
    assert.equal(m.promptTextFor({ agent: env.rootA }), '');
    let saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, false);
    assert.equal(saved.lastRun.status, 'cancelled');
    assert.equal(saved.lastRun.error, 'Boost turned off');
    assert.equal(saved.lastRun.childId, 'child-1');
    assert.equal(saved.lastRun.finishedAt !== null, true);

    // In-flight spawn aborted by off: execute settles promptly and a late child is stopped.
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const gate = deferred();
    env.spawnImpl = async () => await gate.promise;
    const pending = tool.execute(
      { action: 'dispatch', specialist: 'DeepInvestigator', brief: 'pending spawn' },
      { agent: env.rootA },
    );
    await waitUntil(() => env.spawned.length === 2);
    const offDuringSpawn = await m.handleCommand({ agent: env.rootA, rawInput: 'off' });
    assert.match(offDuringSpawn.text, /^Boost OFF\./);
    const pendingText = await pending;
    assert.match(pendingText, /cancel/i);
    gate.resolve({ childId: 'child-off-late', messageId: 'late' });
    await waitUntil(() => env.interrupted.some((x) => x.childId === 'child-off-late'));
    saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, false);
    assert.equal(saved.lastRun.status, 'cancelled');
    assert.equal(saved.lastRun.specialist, 'DeepInvestigator');
    assert.equal(saved.lastRun.childId, null);

    // If host stopChild fails, off must say so instead of pretending the child stopped.
    env.spawnImpl = null;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'cannot stop' }, { agent: env.rootA });
    env.interruptImpl = () => {
      throw new Error('interrupt refused');
    };
    const offFailedStop = await m.handleCommand({ agent: env.rootA, rawInput: 'off' });
    assert.match(offFailedStop.text, /^Boost OFF\./);
    assert.match(offFailedStop.text, /Warning: stop @deepcoder failed/);
    assert.match(offFailedStop.text, /host stopChild returned false/);

    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('disposeAll aborts/stops live runs, persists the cancelled record, and unmounts once', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    await toolFor(m).execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'dispose me' }, { agent: env.rootA });
    await m.disposeAll();
    assert.ok(env.interrupted.some((x) => x.childId === 'child-1'));
    assert.deepEqual(env.unmountCalls, ['boost']);
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, true, 'dispose keeps enabled for the next process start');
    assert.equal(saved.lastRun.status, 'cancelled');
    assert.equal(saved.lastRun.error, 'Boost manager disposed');
    await m.disposeAll();
    assert.deepEqual(env.unmountCalls, ['boost'], 'disposeAll is idempotent');
  } finally {
    await env.cleanup();
  }
});

test('promptTextFor is per-agent and works synchronously from persisted state before ready resolves', async () => {
  const env = await makeEnv();
  try {
    const m1 = env.createManager();
    await m1.ready;
    await m1.handleCommand({ agent: env.rootA, rawInput: 'on' });

    const prompt = m1.promptTextFor({ agent: env.rootA });
    assert.match(prompt, /## Boost — Owl Specialist Router \(active\)/);
    assert.match(prompt, /Solo/);
    assert.match(prompt, /Delegation/);
    assert.match(prompt, /DeepCoder/);
    assert.match(prompt, /DeepInvestigator/);
    assert.match(prompt, /judge and acceptance gate/);
    assert.match(prompt, /verify the specialist result independently/);
    assert.match(prompt, /followup/);
    assert.equal(m1.promptTextFor({ agent: env.rootB }), '');
    assert.equal(m1.promptTextFor({ agent: env.subA }), '', 'non-root agents must not receive boost prompt');
    assert.equal(m1.promptTextFor({}), '');

    // Synchronous peek: a brand-new manager can answer promptTextFor immediately after reload.
    const mSync = env.createManager();
    assert.match(mSync.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);
    await mSync.ready;
    assert.match(mSync.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);

    // Even while the async startup preload is still reading the file, the
    // synchronous prompt lookup must see the persisted enabled state.
    const mLoading = env.createManager();
    await Promise.resolve();
    assert.match(mLoading.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);
    await mLoading.ready;
    assert.match(mLoading.promptTextFor({ agent: env.rootA }), /Boost — Owl Specialist Router/);

    await m1.handleCommand({ agent: env.rootA, rawInput: 'off' });
    assert.equal(m1.promptTextFor({ agent: env.rootA }), '');

    await m1.disposeAll();
    await mSync.disposeAll();
    await mLoading.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('a slow kickoff steer and a concurrent off are serialized; off always wins last', async () => {
  const env = await makeEnv();
  try {
    const m = env.createManager();
    await m.ready;
    const gate = deferred();
    let steerStarted = false;
    env.steerImpl = () => {
      steerStarted = true;
      return gate.promise;
    };
    const task = m.handleCommand({ agent: env.rootA, rawInput: 'slowly routed task' });
    await waitUntil(() => steerStarted);
    const off = m.handleCommand({ agent: env.rootA, rawInput: 'off' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(env.unmountCalls.length, 0);
    gate.resolve();
    const taskRes = await task;
    const offRes = await off;
    assert.equal(taskRes.kind, 'success');
    assert.match(taskRes.text, /routed task to Owl dispatcher/);
    assert.equal(offRes.kind, 'success');
    assert.match(offRes.text, /^Boost OFF\./);
    assert.equal(m.promptTextFor({ agent: env.rootA }), '');
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, false);
    assert.equal(saved.lastRun.kind, 'kickoff');
    assert.equal(saved.lastRun.status, 'cancelled');
    assert.equal(saved.lastRun.error, 'Boost turned off');
    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('missing subagent capability fails clearly and never leaves boost half-open enabled; mount failure rolls back too', async () => {
  const env = await makeEnv({ withSubagents: false });
  try {
    const m = env.createManager();
    await m.ready;
    const on = await m.handleCommand({ agent: env.rootA, rawInput: 'on' });
    assert.equal(on.kind, 'error');
    assert.match(on.text, /cannot be enabled: subagent spawning is unavailable/);
    assert.equal(m.promptTextFor({ agent: env.rootA }), '');
    assert.equal(env.mountCalls.length, 0);
    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /Boost OFF/);

    const task = await m.handleCommand({ agent: env.rootA, rawInput: 'do a task' });
    assert.equal(task.kind, 'error');
    assert.match(task.text, /subagent spawning is unavailable/);
    assert.equal(env.rootA.steered.length, 0);
    assert.equal(m.promptTextFor({ agent: env.rootA }), '');

    const tool = toolFor(m);
    const dispatch = await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'x' }, { agent: env.rootA });
    assert.match(dispatch, /^Failed to dispatch DeepCoder as @deepcoder: subagent spawning is unavailable/);
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, false);
    assert.equal(saved.lastRun.status, 'failed');
    await m.disposeAll();
  } finally {
    await env.cleanup();
  }

  const env2 = await makeEnv();
  try {
    env2.mountImpl = () => {
      throw new Error('mount exploded');
    };
    const m = env2.createManager();
    await m.ready;
    const failed = await m.handleCommand({ agent: env2.rootA, rawInput: 'on' });
    assert.equal(failed.kind, 'error');
    assert.match(failed.text, /failed to mount the boost tool and prompt \(mount exploded\)/);
    assert.equal(m.promptTextFor({ agent: env2.rootA }), '');
    env2.mountImpl = null;
    const retry = await m.handleCommand({ agent: env2.rootA, rawInput: 'on' });
    assert.equal(retry.kind, 'success');
    assert.match(m.promptTextFor({ agent: env2.rootA }), /Boost/);
    await m.disposeAll();
  } finally {
    await env2.cleanup();
  }
});

test('steer failure is recorded and returned instead of reported as routed', async () => {
  const env = await makeEnv();
  try {
    env.steerImpl = () => {
      throw new Error('steer refused');
    };
    const m = env.createManager();
    await m.ready;
    const res = await m.handleCommand({ agent: env.rootA, rawInput: 'important task' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Boost ON, but failed to steer task into this session: steer refused/);
    const saved = await readSaved(env, 'root-a');
    assert.equal(saved.enabled, true);
    assert.equal(saved.lastRun.kind, 'kickoff');
    assert.equal(saved.lastRun.status, 'failed');
    assert.equal(saved.lastRun.error, 'steer refused');
    const status = await m.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status.text, /status=failed/);
    assert.match(status.text, /steer refused/);
    await m.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test('corrupt state load warns, falls back to clean disabled state, and can be reconfigured', async () => {
  const env = await makeEnv();
  try {
    const m1 = env.createManager();
    await m1.ready;
    await m1.handleCommand({ agent: env.rootA, rawInput: 'on' });
    const file = await findBoostFile(env, 'root-a');
    await writeFile(file, '{ definitely not json', 'utf8');

    const m2 = env.createManager();
    await m2.ready;
    assert.ok(env.logs.some((line) => /boost:.*not valid JSON.*root-a/.test(line)), `expected readable warning in logs: ${env.logs.join('\n')}`);
    assert.equal(m2.promptTextFor({ agent: env.rootA }), '');
    const status = await m2.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Boost OFF/);
    assert.match(status.text, /Warning: state file is not valid JSON/);
    const tool = toolFor(m2);
    const failed = await tool.execute({ action: 'dispatch', specialist: 'DeepCoder', brief: 'after corrupt' }, { agent: env.rootA });
    assert.match(failed, /^Dispatched DeepCoder as @deepcoder/, 'clean disabled state still permits an explicit dispatch with no stale config');

    const reOn = await m2.handleCommand({ agent: env.rootA, rawInput: 'on' });
    assert.equal(reOn.kind, 'success');
    assert.match(m2.promptTextFor({ agent: env.rootA }), /Boost/);
    const repaired = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(repaired.enabled, true);
    assert.equal(repaired.rootId, 'root-a');
    // The stale warning disappears once a clean state has been persisted.
    const statusAfter = await m2.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.doesNotMatch(statusAfter.text, /Warning:/);

    // Wrong schema/version is also reported and disabled, never thrown.
    await writeFile(file, JSON.stringify({ version: 99, rootId: 'root-a', enabled: true }), 'utf8');
    const m3 = env.createManager();
    await m3.ready;
    assert.ok(env.logs.some((line) => /unsupported version 99/.test(line)));
    const status3 = await m3.handleCommand({ agent: env.rootA, rawInput: 'status' });
    assert.match(status3.text, /Boost OFF/);
    assert.match(status3.text, /Warning: state file is unusable \(unsupported version 99\)/);
    assert.equal(m3.promptTextFor({ agent: env.rootA }), '');

    await m3.disposeAll();
    await m2.disposeAll();
    await m1.disposeAll();
  } finally {
    await env.cleanup();
  }
});
