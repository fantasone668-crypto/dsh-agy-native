import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestratorManager } from '../src/orchestrator.js';

function makeAgent(id, { origin = 'user', root = null, model = { provider: 'deepseek', model: 'planner-1' } } = {}) {
  let current = { ...model };
  const steered = [];
  const selects = [];
  const agent = {
    id,
    status: 'idle',
    session: { id, header: { origin } },
    steered,
    selects,
    _root: root,
    model: {
      current: () => ({ ...current }),
      select: (route) => {
        selects.push({ ...route });
        current = { ...route };
      },
    },
    steer: (message) => {
      steered.push(message);
    },
    forceModel: (route) => {
      current = { ...route };
    },
  };
  return agent;
}

function createHarness() {
  const tmp = mkdtemp(join(tmpdir(), 'agy-orchestrator-test-'));
  return tmp.then((dir) => {
    const stateDir = join(dir, 'state');
    const agents = new Map();
    const listeners = new Map();
    const guards = [];
    const mounts = [];
    let messageSeq = 0;

    const ctx = {
      logger: { warn: () => {}, info: () => {} },
      tools: {
        register: () => () => {},
        guard: (fn) => {
          guards.push(fn);
          return () => {
            const index = guards.indexOf(fn);
            if (index >= 0) guards.splice(index, 1);
          };
        },
      },
      agents: {
        get: (id) => agents.get(id),
        list: () => [...agents.values()],
      },
      subagents: {
        rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? agent._root : agent),
      },
      on: (event, fn) => {
        const entry = { fn, active: true };
        const list = listeners.get(event) ?? [];
        list.push(entry);
        listeners.set(event, list);
        return () => {
          entry.active = false;
        };
      },
    };

    const deps = {
      defineTool: (definition) => definition,
      createUserMessage: (message) => ({ id: `msg-${++messageSeq}`, role: 'user', ...message }),
      mount: (feature, specs, promptFn) => {
        mounts.push({ feature, specs, promptFn });
      },
      stateDir,
    };

    const active = (event) => (listeners.get(event) ?? []).filter((entry) => entry.active).map((entry) => entry.fn);

    const h = {
      tmp: dir,
      stateDir,
      ctx,
      deps,
      agents,
      guards,
      mounts,
      addRoot(id, options = {}) {
        const agent = makeAgent(id, options);
        agents.set(id, agent);
        return agent;
      },
      addSub(id, root, options = {}) {
        const agent = makeAgent(id, { origin: 'subagent', root, ...options });
        agents.set(id, agent);
        return agent;
      },
      newManager: () => createOrchestratorManager(ctx, deps),
      async fireEvent(event, payload) {
        for (const fn of active(event)) await fn(payload);
      },
      async firePreStep(payload, decision = { kind: 'accept' }) {
        const fns = active('agent/pre-step');
        const run = (index) => async () =>
          index >= fns.length ? decision : fns[index](payload, run(index + 1));
        return fns.length ? fns[0](payload, run(1)) : decision;
      },
      async firePostExecute(exec, result, decision = { kind: 'accept' }) {
        const fns = active('tools/post-execute');
        const run = (index) => async () =>
          index >= fns.length ? decision : fns[index](exec, result, run(index + 1));
        return fns.length ? fns[0](exec, result, run(1)) : decision;
      },
      async cleanup() {
        await rm(dir, { recursive: true, force: true });
      },
    };
    return h;
  });
}

function toolOf(manager, name) {
  const spec = manager.toolSpecs.find((item) => item.name === name);
  assert.ok(spec, `missing tool ${name}`);
  return spec;
}

test('on 校验：显式 planner/executor 生效，非法路由/同模型/缺失模型拒绝', async () => {
  const h = await createHarness();
  const root = h.addRoot('root-a');
  const m = h.newManager();
  try {
    // identical models are rejected
    let res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/same deepseek/same' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /cannot be identical/);
    let s = await m.ensureState(root);
    assert.equal(s.active, false);
    assert.equal(root.model.current().model, 'planner-1');

    res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Planner=deepseek\/planner-1/);
    assert.match(res.text, /Executor=deepseek\/executor-fast/);
    s = await m.ensureState(root);
    assert.equal(s.active, true);
    assert.equal(s.phase, 'planning');
    assert.deepEqual(s.planner, { provider: 'deepseek', model: 'planner-1' });
    assert.deepEqual(s.executor, { provider: 'deepseek', model: 'executor-fast' });
    assert.equal(root.model.current().model, 'planner-1');
    assert.equal(h.mounts.length, 1);
    assert.match(m.promptTextFor({ agent: root }), /phase="planning"/);

    // invalid routes and too many arguments do not disable an active session
    res = await m.handleCommand({ agent: root, rawInput: 'on not-a-route' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Invalid route/);
    res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast deepseek/third' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Usage/);
    assert.equal(s.active, true);
    assert.equal(s.executor.model, 'executor-fast');

    // config validation
    let cfg = await m.handleCommand({ agent: root, rawInput: 'config friction 0' });
    assert.equal(cfg.kind, 'success');
    assert.match(cfg.text, /frictionThreshold=1/);
    cfg = await m.handleCommand({ agent: root, rawInput: 'config friction nope' });
    assert.equal(cfg.kind, 'error');
    cfg = await m.handleCommand({ agent: root, rawInput: 'config auto-review maybe' });
    assert.equal(cfg.kind, 'error');
    assert.equal(s.autoReview, true);

    // one route equal to the current model is rejected as identical
    const rootC = h.addRoot('root-c', { model: { provider: 'deepseek', model: 'solo' } });
    res = await m.handleCommand({ agent: rootC, rawInput: 'on deepseek/solo' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /cannot be identical/);
    assert.equal((await m.ensureState(rootC)).active, false);

    // no executor and no fallback provider available
    const rootB = h.addRoot('root-b', { model: { provider: 'deepseek', model: 'solo-b' } });
    res = await m.handleCommand({ agent: rootB, rawInput: 'on' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /needs both a Planner and an Executor/);
    assert.equal((await m.ensureState(rootB)).active, false);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('guard 决策、handoff/replan 切模型与 phase、pre-step 安全网', async () => {
  const h = await createHarness();
  const root = h.addRoot('root-a');
  const sub = h.addSub('sub-1', root);
  const idleRoot = h.addRoot('root-idle');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    const guard = h.guards[0];
    assert.equal(typeof guard, 'function');

    // planning phase decisions
    assert.match(guard({ agent: root, name: 'write_file' }), /Plan mode is on \(planning\)/);
    assert.match(guard({ agent: root, name: 'apply_patch' }), /Plan mode is on \(planning\)/);
    assert.match(guard({ agent: root, name: 'orchestrator_request_replan' }), /only available in the executing phase/);
    assert.equal(guard({ agent: root, name: 'run_code' }), undefined);
    assert.equal(guard({ agent: root, name: 'orchestrator_handoff_to_executor' }), undefined);
    assert.equal(guard({ agent: root, name: 'read' }), undefined);
    assert.equal(guard({ agent: sub, name: 'write_file' }), undefined);
    assert.equal(guard({ agent: idleRoot, name: 'write_file' }), undefined);

    const handoff = toolOf(m, 'orchestrator_handoff_to_executor');
    const replan = toolOf(m, 'orchestrator_request_replan');
    const s = await m.ensureState(root);

    await assert.rejects(() => handoff.execute({ plan: '   ' }, { agent: root }), /plan must be non-empty/);
    await assert.rejects(() => handoff.execute({ plan: 'x' }, { agent: sub }), /only available to the root agent/);
    assert.equal(s.phase, 'planning');
    assert.equal(root.model.current().model, 'planner-1');

    const out = await handoff.execute(
      { plan: '1. edit src/a.ts\n2. npm test', replan_triggers: ['test fails twice', 7, ''] },
      { agent: root },
    );
    assert.match(out, /Switched to Executor/);
    assert.equal(root.model.current().model, 'executor-fast');
    assert.equal(s.phase, 'executing');
    assert.equal(s.handoffs, 1);
    assert.deepEqual(s.replanTriggers, ['test fails twice', '7']);
    assert.ok(root.selects.some((route) => route.provider === 'deepseek' && route.model === 'executor-fast'));

    // executing phase decisions
    assert.equal(guard({ agent: root, name: 'write_file' }), undefined);
    assert.match(guard({ agent: root, name: 'orchestrator_handoff_to_executor' }), /only available in planning\/reviewing phase/);
    assert.equal(guard({ agent: root, name: 'orchestrator_request_replan' }), undefined);
    await assert.rejects(() => handoff.execute({ plan: 'x' }, { agent: root }), /Already in executing phase/);

    await assert.rejects(() => replan.execute({ reason: ' ' }, { agent: root }), /reason must be non-empty/);
    const rp = await replan.execute({ reason: 'missing helper in src/a.ts' }, { agent: root });
    assert.match(rp, /Switched back to Planner/);
    assert.match(rp, /missing helper in src\/a\.ts/);
    assert.equal(root.model.current().model, 'planner-1');
    assert.equal(s.phase, 'planning');
    assert.equal(s.handoffs, 2);
    await assert.rejects(() => replan.execute({ reason: 'x' }, { agent: root }), /Only callable in executing phase/);

    // pre-step safety net: model drift is corrected according to phase
    await handoff.execute({ plan: 'do it' }, { agent: root });
    assert.equal(root.model.current().model, 'executor-fast');
    root.forceModel({ provider: 'deepseek', model: 'drifted' });
    const decision = await h.firePreStep({ agent: root }, { kind: 'accept' });
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(root.model.current().model, 'executor-fast');

    // aborted pre-step and subagent pre-step do not switch models
    root.forceModel({ provider: 'deepseek', model: 'drifted-again' });
    await h.firePreStep({ agent: root, signal: { aborted: true } }, { kind: 'accept' });
    assert.equal(root.model.current().model, 'drifted-again');
    sub.forceModel({ provider: 'deepseek', model: 'sub-model' });
    await h.firePreStep({ agent: sub }, { kind: 'accept' });
    assert.equal(sub.model.current().model, 'sub-model');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('turn-stopping autoReview：切 Planner + steer；steering 失败回滚 executing', async () => {
  const h = await createHarness();
  const root = h.addRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    const s = await m.ensureState(root);
    const handoff = toolOf(m, 'orchestrator_handoff_to_executor');

    // no mutation in executing phase: turn-stopping does nothing
    await handoff.execute({ plan: 'edit a' }, { agent: root });
    await h.fireEvent('agent/turn-stopping', { agent: root });
    assert.equal(s.phase, 'executing');
    assert.equal(root.steered.length, 0);

    // one successful write increments mutations, then auto-review hands to planner
    const first = await h.firePostExecute(
      { agent: root, name: 'write_file', arguments: { path: 'src/a.ts' } },
      { isError: false },
      { kind: 'accept' },
    );
    assert.deepEqual(first, { kind: 'accept' });
    assert.equal(s.mutationsInPhase, 1);
    await h.fireEvent('agent/turn-stopping', { agent: root });
    assert.equal(s.phase, 'reviewing');
    assert.equal(root.model.current().model, 'planner-1');
    assert.equal(root.steered.length, 1);
    const notice = root.steered[0];
    assert.ok(Array.isArray(notice.content));
    assert.match(notice.content[0].text, /orchestrator review/);
    assert.equal(notice.source.kind, 'agy-native');

    // next turn-stopping from reviewing finishes review -> planning
    s.fileEdits.set('x', 1);
    await h.fireEvent('agent/turn-stopping', { agent: root });
    assert.equal(s.phase, 'planning');
    assert.equal(s.fileEdits.size, 0);

    // steering failure rolls back to executing/executor model
    await handoff.execute({ plan: 'edit b' }, { agent: root });
    await h.firePostExecute(
      { agent: root, name: 'write_file', args: { Path: 'src/b.ts' } },
      { isError: false },
      { kind: 'accept' },
    );
    assert.equal(s.mutationsInPhase, 1);
    root.steer = () => {
      throw new Error('cannot steer');
    };
    await h.fireEvent('agent/turn-stopping', { agent: root });
    assert.equal(s.phase, 'executing');
    assert.equal(root.model.current().model, 'executor-fast');

    // auto-review off: mutations no longer trigger review
    root.steer = (message) => root.steered.push(message);
    const cfg = await m.handleCommand({ agent: root, rawInput: 'config auto-review off' });
    assert.equal(cfg.kind, 'success');
    const beforeSteers = root.steered.length;
    await h.firePostExecute(
      { agent: root, name: 'write_file', args: { Path: 'src/c.ts' } },
      { isError: false },
      { kind: 'accept' },
    );
    assert.ok(s.mutationsInPhase > 0);
    await h.fireEvent('agent/turn-stopping', { agent: root });
    assert.equal(s.phase, 'executing');
    assert.equal(root.steered.length, beforeSteers);
    assert.equal(root.model.current().model, 'executor-fast');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('post-execute 摩擦：连续失败 3 次/同文件 4 次切回 Planner，notice 为 createUserMessage 合法消息', async () => {
  const h = await createHarness();
  const root = h.addRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    const s = await m.ensureState(root);
    const handoff = toolOf(m, 'orchestrator_handoff_to_executor');

    // 3 consecutive failures
    await handoff.execute({ plan: 'run checks' }, { agent: root });
    for (let i = 0; i < 2; i += 1) {
      const d = await h.firePostExecute(
        { agent: root, name: 'run_command', args: {} },
        { isError: true },
        { kind: 'accept' },
      );
      assert.equal(d.additionalContexts, undefined);
      assert.equal(s.phase, 'executing');
    }
    const d3 = await h.firePostExecute(
      { agent: root, name: 'run_command', args: {} },
      { isError: true },
      { kind: 'accept' },
    );
    assert.equal(s.phase, 'planning');
    assert.equal(root.model.current().model, 'planner-1');
    assert.equal(s.consecutiveFailures, 0);
    assert.equal(d3.kind, 'accept');
    assert.ok(Array.isArray(d3.additionalContexts));
    assert.equal(d3.additionalContexts.length, 1);
    const notice = d3.additionalContexts[0];
    assert.equal(notice.role, 'user');
    assert.ok(Array.isArray(notice.content));
    assert.match(notice.content[0].text, /3 consecutive failures/);
    assert.equal(notice.source.kind, 'agy-native');
    assert.equal(notice.source.form, 'notice');

    // blocked decisions count as failures too
    await handoff.execute({ plan: 'run checks again' }, { agent: root });
    assert.equal(root.model.current().model, 'executor-fast');
    await h.firePostExecute({ agent: root, name: 'run_command', args: {} }, { isError: false }, { kind: 'block' });
    await h.firePostExecute({ agent: root, name: 'run_command', args: {} }, { isError: false }, { kind: 'block' });
    assert.equal(s.phase, 'executing');
    const blockedThird = await h.firePostExecute(
      { agent: root, name: 'run_command', args: {} },
      { isError: false },
      { kind: 'block' },
    );
    assert.equal(s.phase, 'planning');
    assert.ok(blockedThird.additionalContexts?.[0]?.content?.[0]?.text.match(/consecutive failures/));

    // same file edited 4 times in one executing phase
    await handoff.execute({ plan: 'edit hot file' }, { agent: root });
    assert.equal(s.phase, 'executing');
    let last;
    for (let i = 1; i <= 4; i += 1) {
      last = await h.firePostExecute(
        { agent: root, name: 'write_file', arguments: { path: 'src/hot.ts' } },
        { isError: false },
        { kind: 'accept' },
      );
      if (i < 4) {
        assert.equal(last.additionalContexts, undefined, `edit ${i} should not hand back yet`);
        assert.equal(s.phase, 'executing');
      }
    }
    assert.equal(s.phase, 'planning');
    assert.equal(root.model.current().model, 'planner-1');
    assert.equal(s.fileEdits.get('src/hot.ts'), 4);
    assert.ok(Array.isArray(last.additionalContexts));
    assert.equal(last.additionalContexts.length, 1);
    assert.match(last.additionalContexts[0].content[0].text, /src\/hot\.ts edited 4 times/);
    assert.equal(last.additionalContexts[0].role, 'user');

    // after the hand-back, post-execute in planning no longer accumulates friction
    const after = await h.firePostExecute(
      { agent: root, name: 'run_command', args: {} },
      { isError: true },
      { kind: 'accept' },
    );
    assert.equal(after.additionalContexts, undefined);
    assert.equal(s.phase, 'planning');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('按 root 隔离状态，off 只影响本 root；持久化文件相互独立', async () => {
  const h = await createHarness();
  const a = h.addRoot('root-a', { model: { provider: 'deepseek', model: 'a-planner' } });
  const b = h.addRoot('root-b', { model: { provider: 'deepseek', model: 'b-planner' } });
  const m = h.newManager();
  try {
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'on deepseek/a-planner deepseek/a-exec' })).kind, 'success');
    assert.equal((await m.handleCommand({ agent: b, rawInput: 'on deepseek/b-planner deepseek/b-exec' })).kind, 'success');
    const sa = await m.ensureState(a);
    const sb = await m.ensureState(b);
    assert.notEqual(sa, sb);
    assert.equal(sa.executor.model, 'a-exec');
    assert.equal(sb.executor.model, 'b-exec');
    assert.equal(a.model.current().model, 'a-planner');
    assert.equal(b.model.current().model, 'b-planner');

    const handoff = toolOf(m, 'orchestrator_handoff_to_executor');
    await handoff.execute({ plan: 'A plan' }, { agent: a });
    assert.equal(a.model.current().model, 'a-exec');
    assert.equal(b.model.current().model, 'b-planner');
    assert.equal(sa.phase, 'executing');
    assert.equal(sb.phase, 'planning');

    const guard = h.guards[0];
    assert.equal(guard({ agent: a, name: 'write_file' }), undefined);
    assert.match(guard({ agent: b, name: 'write_file' }), /Plan mode is on \(planning\)/);

    // off on A must not disable B, change its model, or remove its tools/prompt
    const offA = await m.handleCommand({ agent: a, rawInput: 'off' });
    assert.equal(offA.kind, 'success');
    assert.equal(sa.active, false);
    assert.equal(sa.phase, 'planning');
    assert.equal(a.model.current().model, 'a-planner');
    assert.equal(sb.active, true);
    assert.equal(sb.phase, 'planning');
    assert.equal(b.model.current().model, 'b-planner');
    assert.equal(m.promptTextFor({ agent: a }), '');
    assert.match(m.promptTextFor({ agent: b }), /phase="planning"/);
    assert.equal(guard({ agent: a, name: 'write_file' }), undefined);
    assert.match(guard({ agent: b, name: 'write_file' }), /Plan mode is on \(planning\)/);
    assert.equal(await m.handleCommand({ agent: b, rawInput: 'status' }).then((r) => /ON/.test(r.text)), true);

    const files = (await readdir(h.stateDir)).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 2);
    for (const name of files) assert.match(name, /^orchestrator-[0-9a-f]{32}\.json$/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('持久化重载恢复 active/planner/executor/autoReview/friction/phase，损坏文件不崩', async () => {
  const h = await createHarness();
  const a = h.addRoot('root-a');
  const b = h.addRoot('root-b', { model: { provider: 'deepseek', model: 'b-planner' } });
  let m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'config auto-review off' })).kind, 'success');
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'config friction 5' })).kind, 'success');
    await toolOf(m, 'orchestrator_handoff_to_executor').execute({ plan: 'persist me' }, { agent: a });
    await m.handleCommand({ agent: b, rawInput: 'on deepseek/b-planner deepseek/b-exec' });

    const mountsBefore = h.mounts.length;
    await m.disposeAll();
    assert.equal(h.guards.length, 0, 'disposeAll removes guards/listeners');

    // simulate restart: same ctx/agents/stateDir, brand-new manager instance
    m = h.newManager();
    const sa = await m.ensureState(a);
    assert.equal(sa.active, true);
    assert.equal(sa.phase, 'executing');
    assert.deepEqual(sa.planner, { provider: 'deepseek', model: 'planner-1' });
    assert.deepEqual(sa.executor, { provider: 'deepseek', model: 'executor-fast' });
    assert.equal(sa.autoReview, false);
    assert.equal(sa.frictionThreshold, 5);
    assert.equal(sa.handoffs, 1);
    assert.match(m.promptTextFor({ agent: a }), /phase="executing"/);
    assert.ok(h.mounts.length > mountsBefore, 'restored active state remounts tools/prompt');

    // restored guard is active and pre-step restores the right phase model
    const guard = h.guards[h.guards.length - 1];
    assert.equal(guard({ agent: a, name: 'write_file' }), undefined);
    a.forceModel({ provider: 'deepseek', model: 'drifted' });
    await h.firePreStep({ agent: a }, { kind: 'accept' });
    assert.equal(a.model.current().model, 'executor-fast');

    const sb = await m.ensureState(b);
    assert.equal(sb.active, true);
    assert.equal(sb.autoReview, true);
    assert.equal(sb.frictionThreshold, 3);
    assert.equal(sb.phase, 'planning');

    // corrupt every state file: a new manager must not crash and must start clean
    await m.disposeAll();
    const files = (await readdir(h.stateDir)).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 2);
    for (const name of files) await writeFile(join(h.stateDir, name), '{ this is not json', 'utf8');
    m = h.newManager();
    const status = await m.handleCommand({ agent: a, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Orchestrator OFF/);
    const fresh = await m.ensureState(a);
    assert.equal(fresh.active, false);
    assert.equal(fresh.planner, null);
    // still usable after a corrupted load
    const again = await m.handleCommand({ agent: a, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    assert.equal(again.kind, 'success');
    assert.equal((await m.ensureState(a)).active, true);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('子代理不能执行 orchestrator 工具/命令，也无 prompt', async () => {
  const h = await createHarness();
  const root = h.addRoot('root-a');
  const sub = h.addSub('sub-1', root);
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1 deepseek/executor-fast' });
    const handoff = toolOf(m, 'orchestrator_handoff_to_executor');
    const replan = toolOf(m, 'orchestrator_request_replan');

    const cmd = await m.handleCommand({ agent: sub, rawInput: 'off' });
    assert.equal(cmd.kind, 'error');
    assert.match(cmd.text, /only available to the root agent/);
    await assert.rejects(() => handoff.execute({ plan: 'x' }, { agent: sub }), /only available to the root agent/);
    await assert.rejects(() => replan.execute({ reason: 'x' }, { agent: sub }), /only available to the root agent/);
    assert.equal(m.promptTextFor({ agent: sub }), '');

    const s = await m.ensureState(root);
    assert.equal(s.active, true);
    assert.equal(s.phase, 'planning');
    assert.equal(root.model.current().model, 'planner-1');

    const guard = h.guards[0];
    assert.equal(guard({ agent: sub, name: 'write_file' }), undefined);
    // agent/created for a subagent must not create or alter root state
    await h.fireEvent('agent/created', { agent: sub });
    assert.equal(m.getState(sub).rootId, root.id);
    assert.equal((await m.ensureState(root)).phase, 'planning');
    // post-execute from a subagent is ignored even in executing phase
    await handoff.execute({ plan: 'root plan' }, { agent: root });
    const before = s.consecutiveFailures;
    await h.firePostExecute({ agent: sub, name: 'run_command', args: {} }, { isError: true }, { kind: 'accept' });
    assert.equal(s.consecutiveFailures, before);
    assert.equal(s.phase, 'executing');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('回归：同模型 on 被拒后，单路由 on 不被上次拒绝值污染', async () => {
  const h = await createHarness();
  // default current model is deepseek/planner-1
  const root = h.addRoot('root-a');
  const m = h.newManager();
  try {
    // rejected identical ON must not write planner/executor into live state
    let res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/same deepseek/same' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /cannot be identical/);
    const s = await m.ensureState(root);
    assert.equal(s.active, false);
    assert.equal(s.planner, null);
    assert.equal(s.executor, null);
    assert.equal(root.model.current().model, 'planner-1');

    // single route naming the current model would make planner == executor: reject it.
    // Regression: the old code accepted this with the stale Planner=deepseek/same from the rejected ON.
    res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/planner-1' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /cannot be identical/);
    assert.equal(s.active, false);
    assert.equal(s.planner, null);
    assert.equal(s.executor, null);
    assert.equal(root.model.current().model, 'planner-1');

    // a valid single-route ON derives Planner from the current model and takes the route as Executor
    res = await m.handleCommand({ agent: root, rawInput: 'on deepseek/executor-fast' });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Planner=deepseek\/planner-1/);
    assert.match(res.text, /Executor=deepseek\/executor-fast/);
    assert.equal(s.active, true);
    assert.equal(s.phase, 'planning');
    assert.deepEqual(s.planner, { provider: 'deepseek', model: 'planner-1' });
    assert.deepEqual(s.executor, { provider: 'deepseek', model: 'executor-fast' });
    assert.equal(root.model.current().model, 'planner-1');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});
