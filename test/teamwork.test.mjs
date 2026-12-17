import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTeamworkManager } from '../src/teamwork.js';

function makeAgent(id, cwd, { origin = 'user', root = null, status = 'idle' } = {}) {
  const steered = [];
  return {
    id,
    status,
    steered,
    session: { id, header: { origin, cwd } },
    steer(message) {
      steered.push(message);
    },
    _cwd: cwd,
    _root: root,
  };
}

async function createHarness(options = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-teamwork-test-'));
  const stateDir = options.stateDir === undefined ? join(tmp, 'state') : options.stateDir;
  const agents = new Map();
  const spawned = [];
  const stopCalls = [];
  const wakeCalls = [];
  let nextSpawnError = null;
  let nextStopFailure = false;
  let nextWakeFailure = false;
  let spawnSeq = 0;

  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    workingDirectory: {
      get: (target) => target?.header?.cwd ?? target?._cwd ?? join(tmp, 'workspace'),
      current: () => join(tmp, 'workspace'),
    },
    tools: { register: () => () => {} },
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    subagents: {
      rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? agent._root : agent),
    },
  };

  function registerRoot(id, subdir = id) {
    const cwd = join(tmp, subdir);
    const agent = makeAgent(id, cwd, { origin: 'user' });
    agents.set(id, agent);
    return agent;
  }

  const mountCalls = [];
  const unmountCalls = [];
  const deps = {
    defineTool: (definition) => definition,
    createUserMessage: (message) => ({ role: 'user', ...message }),
    mount: (...args) => {
      mountCalls.push(args);
    },
    unmount: (feature) => {
      unmountCalls.push(feature);
    },
    ...(stateDir ? { stateDir } : {}),
    spawnChild: async (_ctx, spec) => {
      if (nextSpawnError) {
        const error = nextSpawnError;
        nextSpawnError = null;
        throw error;
      }
      spawnSeq += 1;
      const childId = `child-${spawnSeq}`;
      const child = makeAgent(childId, spec.cwd ?? spec.parent?._cwd ?? tmp, {
        origin: 'subagent',
        root: spec.parent,
        status: 'running',
      });
      agents.set(childId, child);
      spawned.push({
        childId,
        parentId: spec.parent?.id,
        label: spec.label,
        text: spec.text,
        model: spec.model,
        child,
      });
      return { childId, id: childId };
    },
    stopChild: async (_ctx, parentAgent, childId) => {
      stopCalls.push({ parentId: parentAgent?.id, childId });
      if (nextStopFailure) {
        nextStopFailure = false;
        return false;
      }
      const child = agents.get(childId);
      if (child) child.status = 'idle';
      return true;
    },
    wakeSubagent: async (_ctx, parentAgent, childId, text) => {
      if (nextWakeFailure) {
        nextWakeFailure = false;
        return false;
      }
      wakeCalls.push({ parentId: parentAgent?.id, childId, text });
      const child = agents.get(childId);
      if (child) child.status = 'running';
      return true;
    },
  };

  return {
    tmp,
    stateDir,
    ctx,
    agents,
    spawned,
    stopCalls,
    wakeCalls,
    mountCalls,
    unmountCalls,
    deps,
    registerRoot,
    newManager: () => createTeamworkManager(ctx, deps),
    failNextSpawn: (error) => {
      nextSpawnError = error ?? new Error('spawn failed');
    },
    failNextStop: () => {
      nextStopFailure = true;
    },
    failNextWake: () => {
      nextWakeFailure = true;
    },
    async cleanup() {
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

async function callTool(manager, args, agent) {
  assert.ok(manager.toolSpecs[0], 'teamwork tool spec should exist');
  return manager.toolSpecs[0].execute(args, { agent });
}

async function stateFiles(h) {
  const names = await readdir(h.stateDir);
  return names.filter((n) => n.endsWith('.json')).map((n) => join(h.stateDir, n));
}

test('跨 root 隔离、禁用拒绝、按 root off 不全局 unmount', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a', 'ws-a');
  const b = h.registerRoot('root-b', 'ws-b');
  const m = h.newManager();
  try {
    assert.match(await callTool(m, { action: 'status' }, a), /Teamwork is off/);

    const onA = await m.handleCommand({ agent: a, rawInput: 'alpha task' });
    assert.equal(onA.kind, 'success');
    assert.equal(h.mountCalls.length, 1);
    assert.equal(m.promptTextFor({ agent: a }).includes('Teamwork Blackboard Pipeline'), true);
    assert.equal(m.promptTextFor({ agent: b }), '');

    // B never enabled: globally registered tool must reject it and not create state
    assert.match(await callTool(m, { action: 'init', brief: 'x' }, b), /Teamwork is off/);

    const onB = await m.handleCommand({ agent: b, rawInput: 'beta task' });
    assert.equal(onB.kind, 'success');
    assert.equal(h.mountCalls.length, 1, 'mount stays one global registration');
    const initB = await callTool(m, { action: 'init', brief: 'beta goal' }, b);
    assert.match(initB, /Blackboard created/);
    assert.ok(initB.includes(join(b._cwd, '.swarm_blackboard_beta_task.md')));
    assert.ok(!initB.includes(join(a._cwd, '.swarm_blackboard_alpha_task.md')));

    const stA = await callTool(m, { action: 'status' }, a);
    assert.match(stA, /Teamwork ON — "alpha task"/);
    assert.ok(!stA.includes('beta task'));

    const offB = await m.handleCommand({ agent: b, rawInput: 'off' });
    assert.equal(offB.kind, 'success');
    assert.equal(h.unmountCalls.length, 0, 'off must not call global unmount');
    assert.equal(m.promptTextFor({ agent: b }), '');
    assert.equal(m.promptTextFor({ agent: a }).includes('Teamwork Blackboard Pipeline'), true);
    assert.match(await callTool(m, { action: 'status' }, b), /Teamwork is off/);
    assert.match(await callTool(m, { action: 'status' }, a), /Teamwork ON — "alpha task"/);

    const files = await stateFiles(h);
    assert.equal(files.length, 2, 'each root gets its own persisted state file');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('持久化重载：task/stage/workspace/doneCommand/skipInterview/members/board 恢复', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root:weird/id\\name', 'ws-a');
  let m = h.newManager();
  try {
    const on = await m.handleCommand({ agent: a, rawInput: '[skip-interview] migrate api' });
    assert.equal(on.kind, 'success');
    assert.equal(a.steered.at(-1).source.kind, 'user', 'explicit /teamwork must wake the root as a real user instruction');
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'done-command npm test -- --run' })).kind, 'success');
    await callTool(m, { action: 'init', brief: 'Migrate API safely' }, a);
    const add = await callTool(m, { action: 'add', name: 'worker', lane: 'src/api/**', brief: 'port endpoints' }, a);
    assert.match(add, /Spawned @worker \(follower/);
    const stage = await callTool(m, { action: 'stage', name: 'review' }, a);
    assert.match(stage, /Stage set to "review"/);

    const files = await stateFiles(h);
    assert.equal(files.length, 1);
    // filename must be sanitized: no path separators or traversal fragments
    const fileName = files[0].split(/[\\/]/u).pop();
    assert.ok(!/[\\/]/u.test(fileName));
    assert.ok(!fileName.includes('..'));
    const persisted = JSON.parse(await readFile(files[0], 'utf8'));
    assert.equal(persisted.enabled, true);
    assert.equal(persisted.task, 'migrate api');
    assert.equal(persisted.stage, 'review');
    assert.equal(persisted.skipInterview, true);
    assert.equal(persisted.doneCommand, 'npm test -- --run');
    assert.equal(persisted.workspace, a._cwd);
    assert.equal(persisted.members.worker.sessionId, 'child-1');
    assert.match(persisted.board.file, /\.swarm_blackboard_review_migrate_api\.md$/);

    // fresh manager, same stateDir: everything must reload
    m = h.newManager();
    await m.ready;
    const status = await callTool(m, { action: 'status' }, a);
    assert.match(status, /Teamwork ON — "migrate api"/);
    assert.match(status, /Stage: review/);
    assert.match(status, /Done command: npm test/);
    assert.match(status, /@worker \[follower\/working\]/);
    assert.match(status, /\.swarm_blackboard_review_migrate_api\.md/);
    assert.equal(m.promptTextFor({ agent: a }).includes('Teamwork Blackboard Pipeline'), true);

    // persisted session is reused, not respawned
    const before = h.spawned.length;
    const followup = await callTool(m, { action: 'followup', name: 'worker', brief: 'remaining endpoints' }, a);
    assert.match(followup, /Followed up @worker on the same session child-1/);
    assert.equal(h.spawned.length, before);
    assert.equal(h.wakeCalls[h.wakeCalls.length - 1].childId, 'child-1');
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('参数校验：brief/角色/重名/非法 lane，失败不 spawn', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'build cache' });
    await callTool(m, { action: 'init', brief: 'cache goal' }, a);

    for (const action of ['interviewer', 'updater', 'verify']) {
      const res = await callTool(m, { action }, a);
      assert.match(res, new RegExp(`${action} requires a non-empty`));
    }
    assert.equal(h.spawned.length, 0);

    // add without brief is the only allowed fallback: team.task
    const add1 = await callTool(m, { action: 'add', name: 'worker-one', lane: 'src/cache/**' }, a);
    assert.match(add1, /Spawned @worker_one \(follower/);
    assert.equal(h.spawned.length, 1);
    assert.match(h.spawned[0].text, /build cache/);

    // explicit duplicate (same slug) rejected, original untouched
    const dup = await callTool(m, { action: 'add', name: 'Worker One', brief: 'other', lane: 'src/x' }, a);
    assert.match(dup, /@worker_one already exists/);
    assert.equal(h.spawned.length, 1);

    // unsupported role action
    const badRole = await callTool(m, { action: 'spawn', brief: 'x' }, a);
    assert.match(badRole, /Unknown or unsupported action/);
    assert.equal(h.spawned.length, 1);

    // unsafe lanes
    for (const lane of ['../outside', '/etc/passwd', 'C:\\Windows', 'src/../../etc', '~/.ssh']) {
      const res = await callTool(m, { action: 'add', name: 'bad-lane', lane, brief: 'x' }, a);
      assert.match(res, /lane must|absolute paths|escapes the workspace/);
      assert.equal(h.spawned.length, 1);
    }

    // valid lane is normalized before it reaches the prompt and output
    const add2 = await callTool(m, { action: 'add', name: 'norm', lane: 'src\\cache\\./sub//x', brief: 'normalize' }, a);
    assert.match(add2, /Spawned @norm/);
    assert.match(add2, /lane=src\/cache\/sub\/x/);
    assert.match(h.spawned[1].text, /Edit ONLY inside the workspace-relative lane `src\/cache\/sub\/x`/);
    assert.match(h.spawned[1].text, /\[done\] status=/);

    // no lane: allowed but explicitly read-only/assignment-only
    const add3 = await callTool(m, { action: 'add', name: 'reader', brief: 'investigate only' }, a);
    assert.match(add3, /Spawned @reader/);
    assert.match(h.spawned[2].text, /No lane was assigned: do NOT modify project files/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('spawn 失败不留 ghost member/目录，名字可重试；唯一活跃 updater', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'task u' });
    await callTool(m, { action: 'init', brief: 'goal' }, a);

    h.failNextSpawn(new Error('boom'));
    const failed = await callTool(m, { action: 'add', name: 'ghost', brief: 'do', lane: 'src/**' }, a);
    assert.match(failed, /Failed to spawn @ghost \(follower\): boom\. No member was registered\./);
    let status = await callTool(m, { action: 'status' }, a);
    assert.ok(!status.includes('@ghost'));
    await assert.rejects(access(join(a._cwd, '.agents', 'teamwork', 'ghost')));

    // the failed name was not consumed
    const retry = await callTool(m, { action: 'add', name: 'ghost', brief: 'do', lane: 'src/**' }, a);
    assert.match(retry, /Spawned @ghost/);

    const up1 = await callTool(m, { action: 'updater', brief: 'maintain board' }, a);
    assert.match(up1, /Spawned @updater \(updater/);
    const up2 = await callTool(m, { action: 'updater', name: 'writer2', brief: 'again' }, a);
    assert.match(up2, /An updater is already active \(@updater\)/);

    // complete the first updater (agent goes idle): no longer active, new updater allowed
    const firstUpdater = h.spawned.find((s) => s.label.startsWith('teamwork/updater'));
    h.agents.get(firstUpdater.childId).status = 'idle';
    const up3 = await callTool(m, { action: 'updater', brief: 'next' }, a);
    assert.match(up3, /Spawned @updater-2 \(updater/);

    // complete the second updater too: an explicit existing name is still rejected
    const secondUpdater = h.spawned.find((s) => s.label.startsWith('teamwork/updater') && s !== firstUpdater);
    h.agents.get(secondUpdater.childId).status = 'idle';
    const up4 = await callTool(m, { action: 'updater', name: 'updater', brief: 'x' }, a);
    assert.match(up4, /@updater already exists/);

    // next updater after the second completes gets a fresh unique name
    const up5 = await callTool(m, { action: 'updater', brief: 'third' }, a);
    assert.match(up5, /Spawned @updater-3 \(updater/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('verify 独立新实例，followup 复用 session，kill 调 stopChild 且已 kill 名字不复用', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'verify feature' });
    await callTool(m, { action: 'init', brief: 'goal' }, a);

    const v1 = await callTool(m, { action: 'verify', brief: 'audit feature' }, a);
    assert.match(v1, /Spawned @verifier \(verifier/);
    const v2 = await callTool(m, { action: 'verify', brief: 'audit feature again' }, a);
    assert.match(v2, /Spawned @verifier-2 \(verifier/);
    assert.equal(h.spawned.length, 2);
    assert.notEqual(h.spawned[0].childId, h.spawned[1].childId);
    assert.match(h.spawned[0].text, /independent Teamwork verifier/);
    assert.match(h.spawned[0].text, /Do NOT edit source code or the central blackboard/);
    assert.match(h.spawned[0].text, /\[done\] status=/);

    const dup = await callTool(m, { action: 'verify', name: 'verifier', brief: 'dup' }, a);
    assert.match(dup, /@verifier already exists/);
    assert.equal(h.spawned.length, 2);

    // followup on a running member steers the same session, no new spawn
    const fu = await callTool(m, { action: 'followup', name: 'verifier', brief: 'check edge case' }, a);
    assert.match(fu, /Followed up @verifier on the same session child-1/);
    assert.equal(h.spawned.length, 2);
    assert.equal(h.wakeCalls.length, 1);
    assert.equal(h.wakeCalls[0].childId, 'child-1');

    // wake failure reports an error and leaves state unchanged
    h.failNextWake();
    const wf = await callTool(m, { action: 'followup', name: 'verifier', brief: 'again' }, a);
    assert.match(wf, /Failed to wake @verifier/);

    // stopChild failure keeps the member alive
    h.failNextStop();
    const kf = await callTool(m, { action: 'kill', name: 'verifier' }, a);
    assert.match(kf, /Failed to stop @verifier/);
    let status = await callTool(m, { action: 'status' }, a);
    assert.match(status, /@verifier \[verifier\/working\]/);

    const ok = await callTool(m, { action: 'kill', name: 'verifier' }, a);
    assert.match(ok, /Killed @verifier \(verifier\)/);
    assert.equal(h.stopCalls[h.stopCalls.length - 1].childId, 'child-1');
    assert.equal(h.stopCalls[h.stopCalls.length - 1].parentId, 'root-a');

    const reuse = await callTool(m, { action: 'verify', name: 'verifier', brief: 'new' }, a);
    assert.match(reuse, /@verifier was killed/);
    // auto default name skips both existing and killed names
    const v3 = await callTool(m, { action: 'verify', brief: 'fresh' }, a);
    assert.match(v3, /Spawned @verifier-3 \(verifier/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('stage 切换新黑板、旧黑板只追加不覆盖；init 用 wx 防覆盖并持久化', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  let m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'ship api' });
    const init = await callTool(m, { action: 'init', brief: 'Ship API' }, a);
    const oldAbs = join(a._cwd, '.swarm_blackboard_ship_api.md');
    assert.match(init, /Blackboard created/);
    assert.ok(init.includes(oldAbs));
    assert.match(await readFile(oldAbs, 'utf8'), /graph TD/);

    // existing board is never overwritten by init
    await writeFile(oldAbs, `${await readFile(oldAbs, 'utf8')}\nUSER MARKER\n`, 'utf8');
    const init2 = await callTool(m, { action: 'init', brief: 'other goal' }, a);
    assert.match(init2, /already exists/);
    assert.match(await readFile(oldAbs, 'utf8'), /USER MARKER/);

    // stage creates a new board and appends to the old one
    const st = await callTool(m, { action: 'stage', name: 'review' }, a);
    const newAbs = join(a._cwd, '.swarm_blackboard_review_ship_api.md');
    assert.match(st, /Stage set to "review"/);
    assert.ok(st.includes(newAbs));
    assert.match(st, /new board created; previous board annotated/);
    const oldContent = await readFile(oldAbs, 'utf8');
    assert.match(oldContent, /USER MARKER/);
    assert.match(oldContent, /## Stage Transition/);
    assert.match(oldContent, /review/);
    const newContent = await readFile(newAbs, 'utf8');
    assert.match(newContent, /graph TD/);
    assert.match(newContent, /continued from `\.swarm_blackboard_ship_api\.md`/);

    // another stage switch preserves the review board too
    await writeFile(newAbs, `${newContent}\nREVIEW MARKER\n`, 'utf8');
    const st2 = await callTool(m, { action: 'stage', name: 'done' }, a);
    assert.match(st2, /Stage set to "done"/);
    assert.match(await readFile(newAbs, 'utf8'), /REVIEW MARKER/);
    assert.match(await readFile(join(a._cwd, '.swarm_blackboard_done_ship_api.md'), 'utf8'), /Stage `done`/);

    // switching back to an existing stage board reuses it without overwriting
    const existingBefore = await readFile(newAbs, 'utf8');
    const st3 = await callTool(m, { action: 'stage', name: 'review' }, a);
    assert.match(st3, /existing stage board reused; not overwritten/);
    assert.equal(await readFile(newAbs, 'utf8'), existingBefore);

    let status = await callTool(m, { action: 'status' }, a);
    assert.match(status, /Stage: review/);
    assert.ok(status.includes(newAbs));

    // slash command stage also works and persists
    const cmdStage = await m.handleCommand({ agent: a, rawInput: 'stage final' });
    assert.equal(cmdStage.kind, 'success');
    const files = await stateFiles(h);
    const persisted = JSON.parse(await readFile(files[0], 'utf8'));
    assert.equal(persisted.stage, 'final');
    assert.equal(persisted.board.file, '.swarm_blackboard_final_ship_api.md');
    assert.ok(persisted.board.history.length >= 4);
    assert.ok(await access(join(a._cwd, '.swarm_blackboard_final_ship_api.md')).then(() => true));

    // empty stage name rejected, state untouched
    const badStage = await callTool(m, { action: 'stage', name: '   ' }, a);
    assert.match(badStage, /stage requires a non-empty name/);

    // reload keeps stage + board file
    m = h.newManager();
    await m.ready;
    status = await callTool(m, { action: 'status' }, a);
    assert.match(status, /Stage: final/);
    assert.match(status, /\.swarm_blackboard_final_ship_api\.md/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('仅 root 可调用工具/命令；子代理无 prompt 且不能 stage/kill', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  const m = h.newManager();
  try {
    await m.handleCommand({ agent: a, rawInput: 'task' });
    await callTool(m, { action: 'init', brief: 'goal' }, a);
    assert.match(await callTool(m, { action: 'add', name: 'worker', brief: 'w', lane: 'src' }, a), /Spawned @worker/);

    const worker = h.agents.get('child-1');
    assert.equal(m.promptTextFor({ agent: worker }), '');
    assert.match(await callTool(m, { action: 'status' }, worker), /only the root coordinator/);
    assert.match(await callTool(m, { action: 'stage', name: 'hacked' }, worker), /only the root coordinator/);
    assert.match(await callTool(m, { action: 'kill', name: 'worker' }, worker), /only the root coordinator/);
    assert.match(await callTool(m, { action: 'add', name: 'another', brief: 'x' }, worker), /only the root coordinator/);
    const cmd = await m.handleCommand({ agent: worker, rawInput: 'off' });
    assert.equal(cmd.kind, 'error');

    const status = await callTool(m, { action: 'status' }, a);
    assert.match(status, /Teamwork ON/);
    assert.match(status, /Stage: \(initial\)/);
    assert.match(status, /@worker \[follower\/working\]/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('缺省 stateDir 回退到 workspace/.agents/teamwork/.state 且 off 持久化', async () => {
  const h = await createHarness({ stateDir: null });
  const a = h.registerRoot('root:a/b', 'ws-fallback');
  let m = h.newManager();
  try {
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'fallback task' })).kind, 'success');
    await callTool(m, { action: 'init', brief: 'goal' }, a);
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'off' })).kind, 'success');

    const fallbackDir = join(a._cwd, '.agents', 'teamwork', '.state');
    const files = (await readdir(fallbackDir)).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1);
    assert.ok(!/[\\/]/u.test(files[0]));
    const saved = JSON.parse(await readFile(join(fallbackDir, files[0]), 'utf8'));
    assert.equal(saved.enabled, false);
    assert.equal(saved.task, 'fallback task');
    assert.equal(m.promptTextFor({ agent: a }), '');

    // reload: still OFF, state readable through command status, tool rejects
    m = h.newManager();
    await m.ready;
    const status = await m.handleCommand({ agent: a, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Teamwork OFF — "fallback task"/);
    assert.match(await callTool(m, { action: 'init', brief: 'x' }, a), /Teamwork is off/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});

test('命令：off 保留状态，新任务重置 task/stage/board，done-command 与 skipInterview 持久化', async () => {
  const h = await createHarness();
  const a = h.registerRoot('root-a');
  const m = h.newManager();
  try {
    const on = await m.handleCommand({ agent: a, rawInput: '[skip-interview] task one' });
    assert.equal(on.kind, 'success');
    assert.ok(on.text.includes('task one'));
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'done-command npm run check' })).kind, 'success');
    await callTool(m, { action: 'init', brief: 'goal one' }, a);
    await callTool(m, { action: 'add', name: 'w1', brief: 'x' }, a);
    assert.equal((await m.handleCommand({ agent: a, rawInput: 'stage phase2' })).kind, 'success');

    const off = await m.handleCommand({ agent: a, rawInput: 'off' });
    assert.equal(off.kind, 'success');
    let cmdStatus = await m.handleCommand({ agent: a, rawInput: 'status' });
    assert.match(cmdStatus.text, /Teamwork OFF — "task one"/);
    assert.match(cmdStatus.text, /phase2/);
    assert.match(cmdStatus.text, /@w1/);
    assert.match(cmdStatus.text, /Done command: npm run check/);
    const persistedBefore = JSON.parse(await readFile((await stateFiles(h))[0], 'utf8'));
    assert.equal(persistedBefore.skipInterview, true);
    assert.equal(persistedBefore.enabled, false);

    // re-enable with a new task: task/stage/board reset, members kept
    const on2 = await m.handleCommand({ agent: a, rawInput: 'task two' });
    assert.equal(on2.kind, 'success');
    cmdStatus = await m.handleCommand({ agent: a, rawInput: 'status' });
    assert.match(cmdStatus.text, /Teamwork ON — "task two"/);
    assert.match(cmdStatus.text, /Stage: \(initial\)/);
    assert.match(cmdStatus.text, /@w1/);
    const init2 = await callTool(m, { action: 'init', brief: 'goal two' }, a);
    assert.match(init2, /\.swarm_blackboard_task_two\.md/);
  } finally {
    await m.disposeAll();
    await h.cleanup();
  }
});
