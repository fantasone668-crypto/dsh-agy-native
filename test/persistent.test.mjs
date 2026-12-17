import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersistentManager } from '../src/persistent.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const hashOf = (rootId) => createHash('sha256').update(String(rootId)).digest('hex').slice(0, 32);
const stateFile = (stateDir, rootId) => join(stateDir, `persistent-${hashOf(rootId)}.json`);
const readState = async (stateDir, rootId) => JSON.parse(await readFile(stateFile(stateDir, rootId), 'utf8'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeAgent(id, { origin = 'user', root = null } = {}) {
  const steered = [];
  const agent = {
    id,
    failSteer: false,
    session: { id, header: { origin } },
    _root: root,
    steered,
    steer(message) {
      if (agent.failSteer) throw new Error('steer failed');
      steered.push(message);
    },
  };
  return agent;
}

function fixtureRecord(rootId, overrides = {}) {
  const now = new Date();
  return {
    version: 1,
    rootId,
    enabled: true,
    status: 'running',
    runId: 'run-fixture-1',
    taskSummary: 'fixture task',
    startedAt: now.toISOString(),
    deadlineAt: new Date(now.getTime() + DAY_MS).toISOString(),
    completedAt: '',
    note: 'fixture note',
    checkpoints: [],
    finalSummary: '',
    updatedAt: now.toISOString(),
    lastError: '',
    ...overrides,
  };
}

async function createHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'agy-persistent-test-'));
  const stateDir = join(dir, 'state');
  const warnings = [];
  const listeners = new Map();
  const effectDisposers = [];
  let messageSeq = 0;
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.map((x) => String(x)).join(' ')) },
    subagents: {
      rootOf: (agent) => (agent?.session?.header?.origin === 'subagent' ? (agent._root ?? agent) : agent),
    },
    tools: { register: () => () => {} },
    // Host lifecycle seams used by the auto-continue hook.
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
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') effectDisposers.push(dispose);
      return dispose;
    },
  };
  const managers = [];

  /** Run every listener registered for `event` (the host awaits serial listeners). */
  async function emit(event, payload) {
    for (const fn of [...(listeners.get(event) ?? [])]) await fn(payload);
  }

  function newManager({ ctx: ctxOverride, ...depsOverride } = {}) {
    const mounts = [];
    const deps = {
      stateDir,
      defineTool: (definition) => definition,
      createUserMessage: (message) => ({ id: `msg-${++messageSeq}`, role: 'user', ...message }),
      mount: (feature, specs, promptFn) => {
        mounts.push({ feature, specs, promptFn });
      },
      ...depsOverride,
    };
    const manager = createPersistentManager(ctxOverride ?? ctx, deps);
    managers.push(manager);
    return { manager, mounts };
  }

  async function cleanup() {
    for (const manager of managers) {
      try {
        await manager.disposeAll();
      } catch {
        // best effort in test teardown
      }
    }
    await rm(dir, { recursive: true, force: true });
  }

  return { dir, stateDir, ctx, warnings, listeners, effectDisposers, emit, newManager, cleanup };
}

/** Poll the saved state until `predicate` accepts it (persists are fire-and-forget). */
async function waitForState(stateDir, rootId, predicate, timeoutMs = 2000) {
  const started = Date.now();
  let last;
  for (;;) {
    try {
      last = await readState(stateDir, rootId);
      if (predicate(last)) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`state for ${rootId} did not reach the expected shape in ${timeoutMs}ms; last=${JSON.stringify(last)}`);
    }
    await delay(10);
  }
}

/** Build a turn-stopping payload shaped like the host's fused agent event. */
function stoppingPayload(agent, extra = {}) {
  return { agent, turn: 1, signal: new AbortController().signal, ...extra };
}

function toolOf(manager, name) {
  const spec = manager.toolSpecs.find((item) => item.name === name);
  assert.ok(spec, `missing tool ${name}`);
  return spec;
}

async function startRun(root, manager, task) {
  const res = await manager.handleCommand({ agent: root, rawInput: task });
  assert.equal(res.kind, 'success', res.text);
  return res;
}

test('/persistent <task>: starts a run, steers as a user message with asUser:true, persists state', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-a');
    const { manager, mounts } = h.newManager();
    await manager.ready;
    assert.equal(mounts.length, 0);

    const task = 'Build the release and reconcile every open item.';
    const res = await manager.handleCommand({ agent: root, rawInput: task });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Persistent ON/);
    assert.match(res.text, /task submitted/i);
    assert.match(res.text, /24h/);
    assert.match(res.text, /\/persistent off/);

    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].feature, 'persistent');
    assert.deepEqual(
      mounts[0].specs.map((spec) => spec.name),
      ['persistent_sleep', 'persistent_checkpoint', 'persistent_finish'],
    );
    assert.equal(mounts[0].promptFn, manager.promptTextFor);

    // Tool definitions are the flat 0.3.0 shape.
    const sleepSpec = toolOf(manager, 'persistent_sleep');
    assert.equal(sleepSpec.parameters.seconds.type, 'number');
    assert.equal(sleepSpec.parameters.seconds.required, true);
    assert.equal(sleepSpec.parameters.reason.type, 'string');
    assert.equal(sleepSpec.output.schema.type, 'string');
    assert.deepEqual(sleepSpec.output.render(undefined, 'hello'), [{ type: 'text', text: 'hello' }]);
    const cpSpec = toolOf(manager, 'persistent_checkpoint');
    assert.equal(cpSpec.parameters.next_step.required, true);
    const finSpec = toolOf(manager, 'persistent_finish');
    assert.equal(finSpec.parameters.summary.required, true);

    assert.equal(root.steered.length, 1);
    const msg = root.steered[0];
    assert.equal(msg.role, 'user');
    assert.deepEqual(msg.source, { kind: 'user' });
    assert.deepEqual(msg.content, [{ type: 'text', text: task }]);

    const saved = await readState(h.stateDir, 'root-a');
    assert.equal(saved.version, 1);
    assert.equal(saved.rootId, 'root-a');
    assert.equal(saved.enabled, true);
    assert.equal(saved.status, 'running');
    assert.equal(typeof saved.runId, 'string');
    assert.ok(saved.runId.length >= 8);
    assert.equal(saved.taskSummary, task);
    assert.equal(saved.finalSummary, '');
    assert.equal(saved.note, '');
    assert.deepEqual(saved.checkpoints, []);
    assert.equal(saved.lastError, '');
    assert.equal(typeof saved.updatedAt, 'string');
    assert.equal(Date.parse(saved.deadlineAt) - Date.parse(saved.startedAt), DAY_MS);
    assert.ok(Date.parse(saved.startedAt) > 0);

    // A very long task is steered in full but summarized to 200 characters on disk.
    const root2 = makeAgent('root-a2');
    const longTask = 'T'.repeat(250);
    await startRun(root2, manager, longTask);
    assert.equal(root2.steered[0].content[0].text, longTask);
    const saved2 = await readState(h.stateDir, 'root-a2');
    assert.equal(saved2.taskSummary.length, 200);
    assert.equal(saved2.taskSummary, 'T'.repeat(200));
    assert.equal(mounts.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('/persistent on without a task only enables the mode (no run, no steer)', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-b');
    const { manager, mounts } = h.newManager();
    await manager.ready;

    const res = await manager.handleCommand({ agent: root, rawInput: 'on' });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Persistent ON/);
    assert.match(res.text, /No task was submitted/i);
    assert.equal(root.steered.length, 0);
    assert.equal(mounts.length, 1);

    const saved = await readState(h.stateDir, 'root-b');
    assert.equal(saved.enabled, true);
    assert.equal(saved.status, 'idle');
    assert.equal(saved.runId, '');
    assert.equal(saved.taskSummary, '');
    assert.equal(saved.deadlineAt, '');

    // Enabled (so the prompt is injected) even though no run is active.
    const prompt = manager.promptTextFor({ agent: root });
    assert.match(prompt, /agy_persistent_mode/);
    assert.match(prompt, /Status: idle/);
    assert.match(prompt, /Remaining budget: none/);

    const status = await manager.handleCommand({ agent: root, rawInput: '' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /AGY Persistent: ON/);
    assert.match(status.text, /status=idle/);
  } finally {
    await h.cleanup();
  }
});

test('persistent_sleep waits in-turn and returns elapsed time, reason, remaining budget and wake-up guidance', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-sleep');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'wait for the remote build');

    const sleep = toolOf(manager, 'persistent_sleep');
    const started = Date.now();
    const text = await sleep.execute({ seconds: 1, reason: 'waiting for build output' }, { agent: root });
    const elapsed = Date.now() - started;

    assert.ok(elapsed >= 900, `expected at least ~1s wait, got ${elapsed}ms`);
    assert.match(text, /Slept 1\.\d+s/);
    assert.match(text, /requested 1s/);
    assert.match(text, /waiting for build output/);
    assert.match(text, /Budget remaining: 14\d\d\.\d minutes/);
    assert.match(text, /verify the actual state/i);
    assert.doesNotMatch(text, /budget exhausted/);

    // The run stays running after a normal wait.
    const saved = await readState(h.stateDir, 'root-sleep');
    assert.equal(saved.status, 'running');
    assert.equal(saved.enabled, true);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Host-side auto-continue (`agent/turn-stopping` hook)
// ---------------------------------------------------------------------------

test('auto-continue: enabled+running root gets one steer notice when the turn is about to stop', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-auto');
    const { manager } = h.newManager();
    await manager.ready;

    // The hook is registered by the manager (before ready) and left in place
    // until disposeAll even if the mode is still OFF.
    const hooks = h.listeners.get('agent/turn-stopping') ?? [];
    assert.equal(hooks.length, 1, 'manager must subscribe to agent/turn-stopping');
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 0, 'OFF root must not be steered');

    await startRun(root, manager, 'ship the release');
    await toolOf(manager, 'persistent_checkpoint').execute(
      { next_step: 'run the failing test and fix it', note: 'step one done' },
      { agent: root },
    );
    assert.equal(root.steered.length, 1, 'only the initial task was steered so far');

    const started = Date.now();
    const signal = new AbortController().signal;
    await h.emit('agent/turn-stopping', { agent: root, turn: 2, signal });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `turn-stopping hook must return immediately; took ${elapsed}ms`);

    assert.equal(root.steered.length, 2, 'exactly one continuation is steered');
    const msg = root.steered[1];
    assert.equal(msg.role, 'user');
    assert.equal(msg.source.kind, 'agy-native');
    assert.equal(msg.source.form, 'notice');
    assert.equal(msg.source.summary, '/persistent');
    assert.ok(Array.isArray(msg.content));
    const text = msg.content[0].text;
    assert.ok(text.startsWith('[agy persistent] continue n=1/120 · remaining='), text.slice(0, 80));
    assert.match(text, /remaining=\d+ min/);
    assert.ok(text.includes('Do not stop here. Take the next concrete step toward the user\'s task.'));
    assert.ok(text.includes('persistent_checkpoint(next_step, note)'));
    assert.ok(text.includes('persistent_sleep(seconds, reason)'));
    assert.ok(text.includes('persistent_finish(summary)'));
    assert.ok(text.includes('Next step: run the failing test and fix it'));
    assert.ok(text.length <= 1200, `continuation text too long: ${text.length}`);
    assert.ok(msg.content.length === 1 && msg.content[0].type === 'text');

    let saved = await waitForState(h.stateDir, 'root-auto', (s) => s.autoContinues === 1);
    assert.equal(saved.autoContinues, 1);
    assert.equal(saved.stalled, 0);
    assert.equal(saved.stopReason, '');
    assert.equal(saved.status, 'running');

    // A second stop keeps counting up and uses n=2/120.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 3);
    assert.match(root.steered[2].content[0].text, /^\[agy persistent\] continue n=2\/120 · remaining=\d+ min/);
    saved = await waitForState(h.stateDir, 'root-auto', (s) => s.autoContinues === 2);
    assert.equal(saved.autoContinues, 2);
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: does not steer for subagents, unknown roots, disabled/idle/completed runs, aborted signals, or missing payload.agent', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-guard2');
    const sub = makeAgent('sub-guard2', { origin: 'subagent', root });
    const stranger = makeAgent('root-never-seen');
    const { manager } = h.newManager();
    await manager.ready;

    await startRun(root, manager, 'guarded task');
    assert.equal(root.steered.length, 1);

    // Subagent and payloads without an agent are ignored.
    await h.emit('agent/turn-stopping', stoppingPayload(sub));
    await h.emit('agent/turn-stopping', { turn: 1, signal: new AbortController().signal });
    await h.emit('agent/turn-stopping', null);
    await h.emit('agent/turn-stopping', { agent: {} });
    // A root with no saved state is ignored (and gets no state file written just from the hook).
    await h.emit('agent/turn-stopping', stoppingPayload(stranger));
    assert.equal(sub.steered.length, 0);
    assert.equal(stranger.steered.length, 0);
    assert.equal(root.steered.length, 1);

    // Aborted turn signal: no steer, no state change.
    const aborted = new AbortController();
    aborted.abort();
    await h.emit('agent/turn-stopping', stoppingPayload(root, { signal: aborted.signal }));
    assert.equal(root.steered.length, 1);
    let saved = JSON.parse(await readFile(stateFile(h.stateDir, 'root-guard2'), 'utf8'));
    assert.equal(saved.autoContinues, 0);

    // enabled=false + running in the record is still ignored.
    await manager.handleCommand({ agent: root, rawInput: 'off' });
    let raw = JSON.parse(await readFile(stateFile(h.stateDir, 'root-guard2'), 'utf8'));
    raw.enabled = false;
    raw.status = 'running';
    await writeFile(stateFile(h.stateDir, 'root-guard2'), JSON.stringify(raw), 'utf8');
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1);

    // Fresh manager reads that record synchronously (peekStateSync path).
    const second = h.newManager();
    await second.manager.ready;
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1, 'disabled record must not continue even after a fresh load');

    // enabled=true, status=idle: no steer.
    raw = fixtureRecord('root-guard2', { status: 'idle', enabled: true });
    await writeFile(stateFile(h.stateDir, 'root-guard2'), JSON.stringify(raw), 'utf8');
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1, 'idle run must not continue');

    // enabled=true, status=completed: no steer.
    raw = fixtureRecord('root-guard2', { status: 'completed', enabled: true });
    await writeFile(stateFile(h.stateDir, 'root-guard2'), JSON.stringify(raw), 'utf8');
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1, 'completed run must not continue');

    // A genuinely running run with an unreadable/garbled state file: no steer.
    await writeFile(stateFile(h.stateDir, 'root-guard2'), '{corrupt', 'utf8');
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1, 'unreadable state must not continue');

    // persistent_finish while running: stopReason=completed and no steer at turn end.
    const third = h.newManager();
    await third.manager.ready;
    raw = fixtureRecord('root-guard2', { enabled: true, status: 'running' });
    await writeFile(stateFile(h.stateDir, 'root-guard2'), JSON.stringify(raw), 'utf8');
    assert.equal(root.steered.length, 1);
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2, 'a fresh running record continues once');
    await toolOf(third.manager, 'persistent_finish').execute({ summary: 'done' }, { agent: root });
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2, 'completed run must not continue');
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: persistent_finish sets stopReason=completed and /persistent off sets stopReason=user', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-stop');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'stop reasons');

    let res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /Auto-continue: 0 \(stopReason=none\)/);

    await h.emit('agent/turn-stopping', stoppingPayload(root));
    let saved = await waitForState(h.stateDir, 'root-stop', (s) => s.autoContinues === 1);
    assert.equal(saved.stopReason, '');
    res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /Auto-continue: 1 \(stopReason=none\)/);

    await toolOf(manager, 'persistent_finish').execute({ summary: 'all done' }, { agent: root });
    saved = await readState(h.stateDir, 'root-stop');
    assert.equal(saved.status, 'completed');
    assert.equal(saved.stopReason, 'completed');
    res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /Auto-continue: 1 \(stopReason=completed\)/);
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2, 'no automatic steer after persistent_finish');

    // A new run resets the counters.
    await startRun(root, manager, 'second run');
    saved = await readState(h.stateDir, 'root-stop');
    assert.equal(saved.autoContinues, 0);
    assert.equal(saved.stalled, 0);
    assert.equal(saved.stopReason, '');
    assert.equal(saved.continueCheckpoints, 0);
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    saved = await waitForState(h.stateDir, 'root-stop', (s) => s.autoContinues === 1);
    assert.equal(saved.autoContinues, 1);

    res = await manager.handleCommand({ agent: root, rawInput: 'off' });
    assert.equal(res.kind, 'success');
    saved = await readState(h.stateDir, 'root-stop');
    assert.equal(saved.enabled, false);
    assert.equal(saved.status, 'idle');
    assert.equal(saved.stopReason, 'user');
    res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /Auto-continue: 1 \(stopReason=user\)/);
    // 4 steers so far: startRun#1, its stop, startRun#2, its stop.
    assert.equal(root.steered.length, 4);
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 4, 'no auto-continue after /persistent off');
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: expired budget marks budget-exhausted with stopReason=budget and never steers', async () => {
  const h = await createHarness();
  try {
    await mkdir(h.stateDir, { recursive: true });
    const root = makeAgent('root-budget-auto');
    // A run loaded from disk whose deadline is already in the past.
    await writeFile(
      stateFile(h.stateDir, 'root-budget-auto'),
      JSON.stringify(fixtureRecord('root-budget-auto', {
        taskSummary: 'expiring task',
        deadlineAt: new Date(Date.now() - 5000).toISOString(),
      })),
      'utf8',
    );
    const { manager } = h.newManager();
    await manager.ready;

    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 0, 'expired budget must not steer');
    const saved = await waitForState(h.stateDir, 'root-budget-auto', (s) => s.status === 'budget-exhausted');
    assert.equal(saved.status, 'budget-exhausted');
    assert.equal(saved.stopReason, 'budget');
    assert.equal(saved.autoContinues, 0);

    // Further turn-stopping events stay quiet.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 0);

    const res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /status=budget-exhausted/);
    assert.match(res.text, /Auto-continue: 0 \(stopReason=budget\)/);

    const prompt = manager.promptTextFor({ agent: root });
    assert.match(prompt, /status="budget-exhausted"/);

    // The same expiry seen on a live in-memory state (deadline passes after load).
    const late = makeAgent('root-budget-late');
    await writeFile(
      stateFile(h.stateDir, 'root-budget-late'),
      JSON.stringify(fixtureRecord('root-budget-late', {
        taskSummary: 'expires in a moment',
        deadlineAt: new Date(Date.now() + 80).toISOString(),
      })),
      'utf8',
    );
    const second = h.newManager();
    await second.manager.ready;
    await delay(120);
    await h.emit('agent/turn-stopping', stoppingPayload(late));
    assert.equal(late.steered.length, 0, 'a deadline that passed after load must not steer');
    const lateSaved = await waitForState(h.stateDir, 'root-budget-late', (s) => s.status === 'budget-exhausted');
    assert.equal(lateSaved.stopReason, 'budget');
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: stops after 3 consecutive continuations without a new checkpoint, sets stalled stopReason and note', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-stall');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'stalling task');
    assert.equal(root.steered.length, 1);

    // The first continuation establishes the progress baseline (stalled=0);
    // emits 2..3 are the 1st and 2nd continuation with no checkpoint progress.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 3);
    let saved = await waitForState(h.stateDir, 'root-stall', (s) => s.autoContinues === 2 && s.stalled === 1);
    assert.equal(saved.stalled, 1);
    assert.equal(saved.stopReason, '');
    assert.equal(saved.status, 'running');

    // 3rd continuation: 2nd stalled round.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 4);
    saved = await waitForState(h.stateDir, 'root-stall', (s) => s.autoContinues === 3 && s.stalled === 2);
    assert.equal(saved.stalled, 2);
    assert.equal(saved.stopReason, '');

    // 4th continuation: 3rd stalled round, still allowed.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 5);
    saved = await waitForState(h.stateDir, 'root-stall', (s) => s.autoContinues === 4 && s.stalled === 3);
    assert.equal(saved.stalled, 3);
    assert.equal(saved.stopReason, '');

    // 3 consecutive continuations without a new checkpoint: give up, no steer.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 5, 'stopped after 3 stalled continuations');
    saved = await waitForState(h.stateDir, 'root-stall', (s) => s.stopReason === 'stalled');
    assert.equal(saved.stopReason, 'stalled');
    assert.equal(saved.stalled, 3);
    assert.equal(saved.autoContinues, 4);
    assert.equal(saved.note, 'auto-continue stopped: no checkpoint progress for 3 rounds');
    assert.equal(saved.status, 'running');

    // And it stays stopped on later turn-stopping events.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 5);

    const res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(res.text, /Auto-continue: 4 \(stopReason=stalled\)/);
    assert.match(res.text, /auto-continue stopped: no checkpoint progress for 3 rounds/);
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: a new checkpoint during the stalled window resets stalled to 0', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-progress');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'progressing task');
    assert.equal(root.steered.length, 1);

    await h.emit('agent/turn-stopping', stoppingPayload(root));
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 3);
    let saved = await waitForState(h.stateDir, 'root-progress', (s) => s.autoContinues === 2 && s.stalled === 1);
    assert.equal(saved.stalled, 1);

    // Checkpoint resets the stall counter immediately.
    await toolOf(manager, 'persistent_checkpoint').execute(
      { next_step: 'validate the artifact', note: 'made real progress' },
      { agent: root },
    );
    saved = await readState(h.stateDir, 'root-progress');
    assert.equal(saved.stalled, 0);
    assert.equal(saved.checkpoints.length, 1);

    // The next stop continues again instead of stopping as stalled.
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 4, 'progress must allow another continuation');
    assert.match(root.steered[3].content[0].text, /^\[agy persistent\] continue n=3\/120/);
    assert.ok(root.steered[3].content[0].text.includes('Next step: validate the artifact'));
    saved = await waitForState(h.stateDir, 'root-progress', (s) => s.autoContinues === 3);
    assert.equal(saved.stalled, 0);
    assert.equal(saved.stopReason, '');
    assert.equal(saved.continueCheckpoints, 1);

    // Without another checkpoint the stall budget starts over: 3 stalled
    // continuations are allowed, the next stop gives up.
    await h.emit('agent/turn-stopping', stoppingPayload(root)); // n=4, stalled=1
    assert.equal(root.steered.length, 5);
    await h.emit('agent/turn-stopping', stoppingPayload(root)); // n=5, stalled=2
    assert.equal(root.steered.length, 6);
    await h.emit('agent/turn-stopping', stoppingPayload(root)); // n=6, stalled=3
    assert.equal(root.steered.length, 7);
    await h.emit('agent/turn-stopping', stoppingPayload(root)); // stops, no steer
    assert.equal(root.steered.length, 7, 'stopped after 3 stalled continuations');
    saved = await waitForState(h.stateDir, 'root-progress', (s) => s.stopReason === 'stalled');
    assert.equal(saved.stopReason, 'stalled');
    assert.equal(saved.stalled, 3);
    assert.equal(saved.autoContinues, 6);
    assert.equal(saved.note, 'auto-continue stopped: no checkpoint progress for 3 rounds');
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: disposeAll unsubscribes the hook and a disposed manager never steers', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-dispose');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'dispose test');
    assert.equal(root.steered.length, 1);
    const hooks = h.listeners.get('agent/turn-stopping') ?? [];
    assert.equal(hooks.length, 1, 'one listener is subscribed');
    const savedHook = hooks[0];

    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2);
    assert.equal((await waitForState(h.stateDir, 'root-dispose', (s) => s.autoContinues === 1)).autoContinues, 1);

    await manager.disposeAll();
    assert.equal((h.listeners.get('agent/turn-stopping') ?? []).length, 0, 'disposeAll must unsubscribe');
    assert.equal(h.effectDisposers.length, 1, 'effect scope was registered');
    h.effectDisposers[0](); // host effect teardown after disposeAll must be harmless

    // Even if a stale reference to the handler is invoked after disposal, it must not steer.
    await savedHook(stoppingPayload(root));
    assert.equal(root.steered.length, 2, 'disposed handler must return without steering');
    const saved = await readState(h.stateDir, 'root-dispose');
    assert.equal(saved.autoContinues, 1, 'disposed handler must not mutate counters');
    assert.equal(saved.stopReason, 'disposed');
    assert.equal(saved.status, 'running');
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: a run marked disposed by a previous manager is not resumed after a restart', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-restart');
    const first = h.newManager();
    await first.manager.ready;
    await startRun(root, first.manager, 'runs across a restart');
    await first.manager.disposeAll();
    assert.equal((h.listeners.get('agent/turn-stopping') ?? []).length, 0);

    // New process / new manager: state is restored but never auto-continued.
    const second = h.newManager();
    await second.manager.ready;
    const before = root.steered.length;
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, before, 'restored state must not auto-resume');
    const saved = await readState(h.stateDir, 'root-restart');
    assert.equal(saved.stopReason, 'disposed');
    assert.equal(saved.autoContinues, 0);
    // The prompt is still injected so the model knows the mode state after restart.
    const prompt = second.manager.promptTextFor({ agent: root });
    assert.match(prompt, /Status: running/);
    assert.match(prompt, /does NOT auto-resume/);
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: hydrate reads an old v1 record without the new fields and a fresh run persists the new fields', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-old');
    await mkdir(h.stateDir, { recursive: true });
    // Exactly the pre-auto-continue record shape: version 1, no autoContinues /
    // stalled / stopReason / continueCheckpoints / continueMark.
    const old = {
      version: 1,
      rootId: 'root-old',
      enabled: true,
      status: 'running',
      runId: 'run-old-1',
      taskSummary: 'legacy task',
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + DAY_MS).toISOString(),
      completedAt: '',
      note: '',
      checkpoints: [{ at: new Date().toISOString(), next_step: 'legacy next step' }],
      finalSummary: '',
      updatedAt: new Date().toISOString(),
      lastError: '',
    };
    for (const key of ['autoContinues', 'stalled', 'stopReason', 'continueCheckpoints', 'continueMark']) {
      assert.equal(key in old, false);
    }
    await writeFile(stateFile(h.stateDir, 'root-old'), JSON.stringify(old), 'utf8');

    const { manager } = h.newManager();
    await assert.doesNotReject(manager.ready);
    const prompt = manager.promptTextFor({ agent: root });
    assert.match(prompt, /Status: running/);

    const status = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /Auto-continue: 0 \(stopReason=none\)/);
    assert.match(status.text, /legacy next step/);
    assert.equal(h.warnings.length, 0, `old record must hydrate cleanly: ${h.warnings.join(' | ')}`);

    // The old record still auto-continues: defaults are 0 / '' / [].
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 1);
    assert.match(root.steered[0].content[0].text, /^\[agy persistent\] continue n=1\/120/);
    assert.ok(root.steered[0].content[0].text.includes('Next step: legacy next step'));
    const saved = await waitForState(h.stateDir, 'root-old', (s) => s.autoContinues === 1);
    assert.equal(saved.version, 1);
    assert.equal(saved.autoContinues, 1);
    assert.equal(saved.stalled, 0);
    assert.equal(saved.stopReason, '');
    assert.equal(saved.continueCheckpoints, 1);
    assert.equal(saved.taskSummary, 'legacy task');
    assert.equal(saved.checkpoints[0].next_step, 'legacy next step');

    // Garbage values for the new fields fall back to safe defaults.
    const messy = { ...old, autoContinues: 'many', stalled: -4, stopReason: 'weird', continueCheckpoints: null, continueMark: 7 };
    await writeFile(stateFile(h.stateDir, 'root-old'), JSON.stringify(messy), 'utf8');
    const second = h.newManager();
    await second.manager.ready;
    const status2 = await second.manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.match(status2.text, /Auto-continue: 0 \(stopReason=none\)/);
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: context without ctx.on still works, and a throwing/absent dispose is tolerated', async () => {
  const h = await createHarness();
  try {
    const bareCtx = { logger: { warn: () => {} } };
    const bare = h.newManager({ ctx: bareCtx });
    await assert.doesNotReject(bare.manager.ready);
    const root = makeAgent('root-noctx-on');
    await startRun(root, bare.manager, 'no hook context');
    assert.equal(root.steered.length, 1);
    await assert.doesNotReject(bare.manager.disposeAll());

    // ctx.on that returns a dispose which throws: disposeAll must swallow it.
    let disposeCalls = 0;
    const throwingCtx = {
      logger: { warn: () => {} },
      tools: { register: () => () => {} },
      subagents: { rootOf: (agent) => agent },
      on: () => () => {
        disposeCalls += 1;
        throw new Error('listener already gone');
      },
    };
    const t = h.newManager({ ctx: throwingCtx });
    await t.manager.ready;
    await startRun(root, t.manager, 'throwing disposer');
    await assert.doesNotReject(t.manager.disposeAll());
    assert.equal(disposeCalls, 1);

    // ctx.on that throws on subscribe: manager construction still succeeds.
    const badCtx = {
      logger: { warn: () => {} },
      tools: { register: () => () => {} },
      subagents: { rootOf: (agent) => agent },
      on: () => { throw new Error('unsupported event'); },
    };
    const b = h.newManager({ ctx: badCtx });
    await assert.doesNotReject(b.manager.ready);
    await assert.doesNotReject(b.manager.disposeAll());
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: steer failure does not advance counters, and the hook stays under MAX_AUTO_CONTINUES', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-steer-fail');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'steer failure task');
    assert.equal(root.steered.length, 1);

    root.failSteer = true;
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    await delay(60);
    let saved = JSON.parse(await readFile(stateFile(h.stateDir, 'root-steer-fail'), 'utf8'));
    assert.equal(saved.autoContinues, 0, 'a refused steer must not consume a continuation');
    assert.equal(saved.stalled, 0);
    root.failSteer = false;
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2);
    saved = await waitForState(h.stateDir, 'root-steer-fail', (s) => s.autoContinues === 1);
    assert.equal(saved.autoContinues, 1);

    // The MAX_AUTO_CONTINUES ceiling: bootstrap a state already at the limit.
    const limitRoot = makeAgent('root-limit');
    await writeFile(
      stateFile(h.stateDir, 'root-limit'),
      JSON.stringify(fixtureRecord('root-limit', { autoContinues: 120, continueCheckpoints: 0, stalled: 0 })),
      'utf8',
    );
    const second = h.newManager();
    await second.manager.ready;
    await h.emit('agent/turn-stopping', stoppingPayload(limitRoot));
    assert.equal(limitRoot.steered.length, 0, 'no continuation once the ceiling is reached');
    saved = JSON.parse(await readFile(stateFile(h.stateDir, 'root-limit'), 'utf8'));
    assert.equal(saved.autoContinues, 120);
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: continuation text is capped at 1200 chars even with maximal fields', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-long');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'T'.repeat(200));
    await toolOf(manager, 'persistent_checkpoint').execute({ next_step: 'S'.repeat(1000) }, { agent: root });
    await h.emit('agent/turn-stopping', stoppingPayload(root));
    assert.equal(root.steered.length, 2);
    const text = root.steered[1].content[0].text;
    assert.equal(text.length, 1200);
    assert.ok(text.startsWith('[agy persistent] continue n=1/120'));
  } finally {
    await h.cleanup();
  }
});

test('auto-continue: prompt tells the model not to sleep just to stay alive and still states restart limits', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-prompt2');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'prompt check');
    const prompt = manager.promptTextFor({ agent: root });
    assert.ok(prompt.includes('Auto-continue:'));
    assert.ok(prompt.includes('Do NOT call persistent_sleep just to stay alive') || prompt.includes('do NOT call persistent_sleep just to stay alive'));
    assert.ok(prompt.includes('process exits or restarts'));
    assert.ok(prompt.includes('does NOT auto-resume'));
    // The old absolute wording ("the task does NOT auto-resume — wait for the user", with no restart qualifier) must be gone.
    const limitsLine = prompt.split('\n').find((line) => line.startsWith('Limits:'));
    assert.ok(limitsLine, 'prompt must keep a Limits line');
    assert.match(limitsLine, /process exits or restarts/);
    assert.match(limitsLine, /does NOT auto-resume/);
    assert.doesNotMatch(limitsLine, /^Limits: sleep timers are in-process only\./);
  } finally {
    await h.cleanup();
  }
});

test('/persistent off interrupts an active sleep quickly and persists OFF', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-off');
    const { manager, mounts } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'long polling task');

    const sleep = toolOf(manager, 'persistent_sleep');
    const pending = sleep.execute({ seconds: 60, reason: 'waiting a minute' }, { agent: root }).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    await delay(50);

    const started = Date.now();
    const res = await manager.handleCommand({ agent: root, rawInput: 'off' });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /Persistent OFF/);

    const outcome = await pending;
    assert.equal(outcome.ok, false, 'sleep must reject when /persistent off interrupts it');
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /\/persistent off|interrupted/i);
    const latency = Date.now() - started;
    assert.ok(latency < 1000, `cancellation should be quick, took ${latency}ms`);

    const saved = await readState(h.stateDir, 'root-off');
    assert.equal(saved.enabled, false);
    assert.equal(saved.status, 'idle');
    assert.equal(saved.note, '');
    assert.equal(mounts.length, 1, 'off must not unmount tools');

    // Tools refuse to run while the mode is off.
    await assert.rejects(sleep.execute({ seconds: 1, reason: 'x' }, { agent: root }), /Persistent mode is OFF/i);
    await assert.rejects(
      toolOf(manager, 'persistent_checkpoint').execute({ next_step: 'x' }, { agent: root }),
      /Persistent mode is OFF/i,
    );
  } finally {
    await h.cleanup();
  }
});

test('state, files and cancellation are isolated per root', async () => {
  const h = await createHarness();
  try {
    const rootA = makeAgent('root-iso-a');
    const rootB = makeAgent('root-iso-b');
    const { manager, mounts } = h.newManager();
    await manager.ready;
    await startRun(rootA, manager, 'task A');
    await startRun(rootB, manager, 'task B');

    const sleep = toolOf(manager, 'persistent_sleep');
    let settledA = null;
    const pendingA = sleep.execute({ seconds: 60, reason: 'A waits' }, { agent: rootA }).then(
      () => { settledA = 'resolved'; },
      (error) => { settledA = error; },
    );
    await delay(30);

    // Turning OFF root B must not cancel root A's wait or change root A's state.
    const offB = await manager.handleCommand({ agent: rootB, rawInput: 'off' });
    assert.equal(offB.kind, 'success');
    await delay(30);
    assert.equal(settledA, null, 'root B off must not cancel root A sleep');
    const stateA = await readState(h.stateDir, 'root-iso-a');
    const stateB = await readState(h.stateDir, 'root-iso-b');
    assert.equal(stateA.enabled, true);
    assert.equal(stateA.status, 'running');
    assert.equal(stateA.taskSummary, 'task A');
    assert.equal(stateB.enabled, false);
    assert.equal(stateB.status, 'idle');
    assert.equal(stateB.taskSummary, 'task B');
    assert.ok(manager.promptTextFor({ agent: rootA }).includes('AGY Persistent mode'));
    assert.equal(manager.promptTextFor({ agent: rootB }), '');
    assert.notEqual(stateFile(h.stateDir, 'root-iso-a'), stateFile(h.stateDir, 'root-iso-b'));

    // Turning OFF root A releases its own sleeper.
    const offA = await manager.handleCommand({ agent: rootA, rawInput: 'off' });
    assert.equal(offA.kind, 'success');
    await pendingA;
    assert.ok(settledA instanceof Error);
    assert.match(settledA.message, /\/persistent off|interrupted/i);
    assert.equal(mounts.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('persistent_sleep responds to exec.signal abort and disposeAll', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-abort');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'cancellation coverage');
    const sleep = toolOf(manager, 'persistent_sleep');

    const controller = new AbortController();
    const aborted = sleep.execute(
      { seconds: 60, reason: 'abort me' },
      { agent: root, signal: controller.signal },
    ).then(() => null, (error) => error);
    await delay(30);
    const t0 = Date.now();
    controller.abort();
    const abortError = await aborted;
    assert.ok(abortError instanceof Error);
    assert.match(abortError.message, /abort/i);
    assert.ok(Date.now() - t0 < 1000, 'abort should settle the wait quickly');

    const disposedWait = sleep.execute({ seconds: 60, reason: 'dispose me' }, { agent: root }).then(
      () => null,
      (error) => error,
    );
    await delay(30);
    const t1 = Date.now();
    await manager.disposeAll();
    const disposeError = await disposedWait;
    assert.ok(disposeError instanceof Error);
    assert.match(disposeError.message, /disposed/i);
    assert.ok(Date.now() - t1 < 1000, 'dispose should settle the wait quickly');

    // disposeAll is idempotent.
    await manager.disposeAll();
  } finally {
    await h.cleanup();
  }
});

test('persistent_checkpoint saves note/next_step, caps field sizes and keeps the last 20 entries', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-cp');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'keep a checkpoint log');
    const cp = toolOf(manager, 'persistent_checkpoint');

    for (let i = 0; i < 25; i += 1) {
      const out = await cp.execute({ next_step: `step-${i}`, note: `note-${i}` }, { agent: root });
      assert.match(out, /Checkpoint saved/);
      assert.match(out, /Budget remaining: 14\d\d\.\d minutes/);
    }

    let saved = await readState(h.stateDir, 'root-cp');
    assert.equal(saved.checkpoints.length, 20);
    assert.equal(saved.checkpoints[0].next_step, 'step-5');
    assert.equal(saved.checkpoints[19].next_step, 'step-24');
    assert.equal(saved.checkpoints[19].note, 'note-24');
    assert.equal(saved.note, 'note-24');
    for (const entry of saved.checkpoints) {
      assert.equal(typeof entry.at, 'string');
      assert.ok(entry.at.length > 0, 'checkpoint must carry a timestamp');
      assert.equal(typeof entry.next_step, 'string');
    }

    // Oversized fields are truncated; the oldest entry is dropped.
    const out = await cp.execute({ next_step: 'n'.repeat(1500), note: 'm'.repeat(2500) }, { agent: root });
    assert.match(out, /Checkpoint saved/);
    saved = await readState(h.stateDir, 'root-cp');
    assert.equal(saved.checkpoints.length, 20);
    assert.equal(saved.checkpoints[0].next_step, 'step-6');
    assert.equal(saved.checkpoints[19].next_step.length, 1000);
    assert.equal(saved.checkpoints[19].next_step, 'n'.repeat(1000));
    assert.equal(saved.checkpoints[19].note.length, 2000);
    assert.equal(saved.checkpoints[19].note, 'm'.repeat(2000));
    assert.equal(saved.note.length, 2000);
    assert.equal(saved.note, 'm'.repeat(2000));

    await assert.rejects(cp.execute({ next_step: '   ' }, { agent: root }), /next_step must be non-empty/);
    await assert.rejects(cp.execute({}, { agent: root }), /next_step must be non-empty/);

    // note is optional: omitting it clears state.note and leaves no note on the entry.
    const noNote = await cp.execute({ next_step: 'only a next step' }, { agent: root });
    assert.match(noNote, /Checkpoint saved/);
    saved = await readState(h.stateDir, 'root-cp');
    assert.equal(saved.note, '');
    assert.equal(saved.checkpoints[19].next_step, 'only a next step');
    assert.equal('note' in saved.checkpoints[19], false);
    assert.equal(saved.checkpoints.length, 20);
  } finally {
    await h.cleanup();
  }
});

test('persistent_finish completes the run, stays enabled, is idempotent, and a new task starts a new run', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-finish');
    const { manager, mounts } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'first task');
    const cp = toolOf(manager, 'persistent_checkpoint');
    const fin = toolOf(manager, 'persistent_finish');
    const sleep = toolOf(manager, 'persistent_sleep');

    await cp.execute({ next_step: 'final check', note: 'almost done' }, { agent: root });
    const before = await readState(h.stateDir, 'root-finish');
    const run1 = before.runId;

    const out = await fin.execute({ summary: 'All items verified and delivered.' }, { agent: root });
    assert.match(out, /已记录完成/);

    let saved = await readState(h.stateDir, 'root-finish');
    assert.equal(saved.enabled, true);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.finalSummary, 'All items verified and delivered.');
    assert.equal(saved.note, '');
    assert.ok(Date.parse(saved.completedAt) > 0);
    assert.equal(saved.runId, run1);

    const prompt = manager.promptTextFor({ agent: root });
    assert.match(prompt, /status="completed"/);
    assert.match(prompt, /Status: completed/);
    assert.match(prompt, /Remaining budget: none/);

    // A completed run is not running: sleep/checkpoint reject.
    await assert.rejects(sleep.execute({ seconds: 1 }, { agent: root }), /no Persistent task is running/i);
    await assert.rejects(cp.execute({ next_step: 'x' }, { agent: root }), /no Persistent task is running/i);

    // A second finish is an idempotent hint and keeps the first summary.
    const again = await fin.execute({ summary: 'different summary' }, { agent: root });
    assert.match(again, /already marked completed/);
    saved = await readState(h.stateDir, 'root-finish');
    assert.equal(saved.finalSummary, 'All items verified and delivered.');
    assert.equal(saved.status, 'completed');

    // A new /persistent <task> starts a fresh run on the same enabled mode.
    const res = await manager.handleCommand({ agent: root, rawInput: 'second task' });
    assert.equal(res.kind, 'success');
    saved = await readState(h.stateDir, 'root-finish');
    assert.equal(saved.enabled, true);
    assert.equal(saved.status, 'running');
    assert.notEqual(saved.runId, run1);
    assert.equal(saved.taskSummary, 'second task');
    assert.equal(saved.finalSummary, '');
    assert.equal(saved.completedAt, '');
    assert.equal(saved.note, '');
    assert.deepEqual(saved.checkpoints, []);
    assert.equal(root.steered.length, 2);
    assert.equal(root.steered[1].content[0].text, 'second task');
    assert.equal(root.steered[1].source.kind, 'user');
    assert.equal(mounts.length, 1);

    // The final summary is capped at 4000 characters.
    await fin.execute({ summary: 's'.repeat(5000) }, { agent: root });
    saved = await readState(h.stateDir, 'root-finish');
    assert.equal(saved.finalSummary.length, 4000);
    assert.equal(saved.finalSummary, 's'.repeat(4000));
    assert.equal(saved.status, 'completed');
  } finally {
    await h.cleanup();
  }
});

test('promptTextFor: root + enabled only; covers sleep/checkpoint/finish and the real limitations', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-prompt');
    const sub = makeAgent('sub-prompt', { origin: 'subagent', root });
    const other = makeAgent('root-other');
    const { manager } = h.newManager();
    await manager.ready;
    assert.equal(manager.promptTextFor({ agent: root }), '');
    assert.equal(manager.promptTextFor({ agent: sub }), '');
    assert.equal(manager.promptTextFor({}), '');
    assert.equal(manager.promptTextFor(undefined), '');

    await startRun(root, manager, 'prompt task');
    const prompt = manager.promptTextFor({ agent: root });
    assert.ok(prompt.length >= 700, `prompt is unexpectedly short: ${prompt.length}`);
    assert.ok(prompt.length <= 1400, `prompt is unexpectedly long: ${prompt.length}`);
    for (const needle of [
      'AGY Persistent mode',
      'protocol-level equivalent',
      'not a host reasoning-effort level',
      'not a background service',
      'same turn',
      'persistent_sleep(seconds, reason)',
      'persistent_checkpoint',
      'persistent_finish(summary)',
      '"budget exhausted"',
      '/persistent off',
      'process exits or restarts',
      'pending sleeps vanish',
      'does NOT auto-resume',
      'Status: running',
    ]) {
      assert.ok(prompt.includes(needle), `prompt should include: ${needle}`);
    }
    assert.match(prompt, /Status: running\. Remaining budget: 14\d\d\.\d minutes\./);
    assert.match(prompt, /<agy_persistent_mode status="running" remaining_minutes="14\d\d\.\d">/);

    // Non-root agents never get the persistent prompt, even under an enabled root.
    assert.equal(manager.promptTextFor({ agent: sub }), '');
    // A different root without saved state gets nothing.
    assert.equal(manager.promptTextFor({ agent: other }), '');
  } finally {
    await h.cleanup();
  }
});

test('ready: restores enabled roots, mounts once, normalizes disabled records, and never mounts after disposeAll', async () => {
  const h = await createHarness();
  try {
    const enabledRoot = makeAgent('root-enabled');
    const disabledRoot = makeAgent('root-disabled');
    await mkdir(h.stateDir, { recursive: true });
    await writeFile(stateFile(h.stateDir, 'root-enabled'), JSON.stringify(fixtureRecord('root-enabled')), 'utf8');
    // enabled=false must win over a stale running status in the file.
    await writeFile(
      stateFile(h.stateDir, 'root-disabled'),
      JSON.stringify(fixtureRecord('root-disabled', { enabled: false, status: 'running', taskSummary: 'stale task' })),
      'utf8',
    );

    const { manager, mounts } = h.newManager();
    await manager.ready;
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].feature, 'persistent');
    assert.equal(mounts[0].promptFn, manager.promptTextFor);
    assert.deepEqual(
      mounts[0].specs.map((spec) => spec.name),
      ['persistent_sleep', 'persistent_checkpoint', 'persistent_finish'],
    );

    // ready is a promise; awaiting again or touching enabled state must not remount.
    await manager.ready;
    assert.equal(mounts.length, 1);

    assert.equal(manager.promptTextFor({ agent: disabledRoot }), '');
    const prompt = manager.promptTextFor({ agent: enabledRoot });
    assert.match(prompt, /Status: running/);
    assert.match(prompt, /Remaining budget: 14/);

    const status = await manager.handleCommand({ agent: enabledRoot, rawInput: '' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /AGY Persistent: ON/);
    assert.match(status.text, /status=running/);
    assert.match(status.text, /fixture task/);
    assert.match(status.text, /Remaining budget: 14\d\d\.\d minutes/);
    assert.match(status.text, /fixture note/);

    const onRes = await manager.handleCommand({ agent: enabledRoot, rawInput: 'on' });
    assert.equal(onRes.kind, 'success');
    assert.equal(mounts.length, 1, 'enabling an already-enabled root must not remount');

    const disabledStatus = await manager.handleCommand({ agent: disabledRoot, rawInput: 'status' });
    assert.equal(disabledStatus.kind, 'success');
    assert.match(disabledStatus.text, /AGY Persistent: OFF/);
    assert.match(disabledStatus.text, /status=idle/);

    await manager.disposeAll();
    await manager.disposeAll();
    assert.equal(mounts.length, 1);

    // After disposal the same manager never mounts again, even when a root is enabled.
    const after = await manager.handleCommand({ agent: enabledRoot, rawInput: 'on' });
    assert.equal(after.kind, 'success');
    assert.equal(mounts.length, 1);

    // A brand-new manager scope (next plugin load) restores and mounts once again.
    const second = h.newManager();
    await second.manager.ready;
    assert.equal(second.mounts.length, 1);
    await second.manager.disposeAll();
  } finally {
    await h.cleanup();
  }
});

test('ready tolerates corrupt, mismatched, wrong-version and unrelated files; a new task recovers', async () => {
  const h = await createHarness();
  try {
    await mkdir(h.stateDir, { recursive: true });
    // Garbage JSON in root-a's slot.
    await writeFile(stateFile(h.stateDir, 'root-a'), '{not valid json', 'utf8');
    // Valid JSON whose saved rootId belongs to someone else.
    await writeFile(stateFile(h.stateDir, 'root-b'), JSON.stringify(fixtureRecord('root-other')), 'utf8');
    // Unsupported version.
    await writeFile(stateFile(h.stateDir, 'root-c'), JSON.stringify({ version: 2, rootId: 'root-c', enabled: true }), 'utf8');
    // Unrelated files in the same directory are ignored.
    await writeFile(join(h.stateDir, 'notes.json'), JSON.stringify({ hello: true }), 'utf8');
    await writeFile(join(h.stateDir, 'readme.txt'), 'ignore me', 'utf8');

    const rootA = makeAgent('root-a');
    const rootB = makeAgent('root-b');
    const rootC = makeAgent('root-c');
    const { manager, mounts } = h.newManager();
    await assert.doesNotReject(manager.ready);
    assert.equal(mounts.length, 0);
    assert.ok(h.warnings.length > 0, 'corrupt or mismatched files should warn');

    for (const root of [rootA, rootB, rootC]) {
      assert.equal(manager.promptTextFor({ agent: root }), '');
      const res = await manager.handleCommand({ agent: root, rawInput: '' });
      assert.equal(res.kind, 'success');
      assert.match(res.text, /AGY Persistent: OFF/);
      assert.match(res.text, /status=idle/);
    }
    assert.equal(rootA.steered.length + rootB.steered.length + rootC.steered.length, 0);
    await assert.rejects(toolOf(manager, 'persistent_sleep').execute({ seconds: 1 }, { agent: rootA }), /Persistent mode is OFF/);

    // The rootId that was copied into root-b's slot must not be resurrected.
    assert.equal(manager.promptTextFor({ agent: makeAgent('root-other') }), '');

    // Starting a task on the corrupt slot succeeds and rewrites a valid record.
    const started = await manager.handleCommand({ agent: rootA, rawInput: 'recover from corrupt state' });
    assert.equal(started.kind, 'success', started.text);
    const saved = await readState(h.stateDir, 'root-a');
    assert.equal(saved.rootId, 'root-a');
    assert.equal(saved.enabled, true);
    assert.equal(saved.status, 'running');
    assert.equal(saved.taskSummary, 'recover from corrupt state');
    assert.equal(mounts.length, 1);
    assert.equal(rootA.steered.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('ready without a state directory and missing tools/defineTool are tolerated', async () => {
  const h = await createHarness();
  try {
    const { manager, mounts } = h.newManager();
    await assert.doesNotReject(manager.ready);
    assert.equal(mounts.length, 0);

    // No tools service: no tool specs, commands/prompt still work when mounted.
    const bareCtx = { logger: { warn: () => {} } };
    const noTools = h.newManager({ ctx: bareCtx });
    await assert.doesNotReject(noTools.manager.ready);
    assert.deepEqual(noTools.manager.toolSpecs, []);
    const root = makeAgent('root-no-tools');
    const res = await noTools.manager.handleCommand({ agent: root, rawInput: 'run without tool definitions' });
    assert.equal(res.kind, 'success');
    assert.equal(noTools.mounts.length, 1);
    assert.equal(noTools.mounts[0].feature, 'persistent');
    assert.deepEqual(noTools.mounts[0].specs, []);
    assert.ok(noTools.manager.promptTextFor({ agent: root }).includes('AGY Persistent mode'));

    // tools service present but defineTool unavailable: still no tool specs.
    const noDefine = h.newManager({ defineTool: undefined });
    assert.deepEqual(noDefine.manager.toolSpecs, []);
    await noDefine.manager.ready;
    assert.equal(noDefine.mounts.length, 1, 'the persisted enabled root is restored');
    assert.deepEqual(noDefine.mounts[0].specs, []);

    // A tools service without register() also yields no tool specs.
    const noRegister = h.newManager({ ctx: { logger: { warn: () => {} }, tools: {} } });
    assert.deepEqual(noRegister.manager.toolSpecs, []);
  } finally {
    await h.cleanup();
  }
});

test('tools reject non-root agents, disabled mode and a non-running run', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-guard');
    const sub = makeAgent('sub-guard', { origin: 'subagent', root });
    const { manager, mounts } = h.newManager();
    await manager.ready;
    const sleep = toolOf(manager, 'persistent_sleep');
    const cp = toolOf(manager, 'persistent_checkpoint');
    const fin = toolOf(manager, 'persistent_finish');

    // Command guards.
    let res = await manager.handleCommand({});
    assert.equal(res.kind, 'error');
    res = await manager.handleCommand({ agent: sub, rawInput: '' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /root agent/i);
    res = await manager.handleCommand({ agent: sub, rawInput: 'task for the subagent' });
    assert.equal(res.kind, 'error');
    assert.equal(sub.steered.length, 0);

    // Disabled root: every tool rejects with a clear message.
    await assert.rejects(sleep.execute({ seconds: 1 }, { agent: root }), /Persistent mode is OFF/);
    await assert.rejects(cp.execute({ next_step: 'x' }, { agent: root }), /Persistent mode is OFF/);
    await assert.rejects(fin.execute({ summary: 'x' }, { agent: root }), /Persistent mode is OFF/);
    // Missing agent / subagent: rejected before any state is consulted.
    await assert.rejects(sleep.execute({ seconds: 1 }, {}), /root agent/i);
    await assert.rejects(cp.execute({ next_step: 'x' }, {}), /root agent/i);
    await assert.rejects(fin.execute({ summary: 'x' }, {}), /root agent/i);
    await assert.rejects(sleep.execute({ seconds: 1 }, { agent: sub }), /root agent/i);
    await assert.rejects(cp.execute({ next_step: 'x' }, { agent: sub }), /root agent/i);
    await assert.rejects(fin.execute({ summary: 'x' }, { agent: sub }), /root agent/i);

    // Enabled but idle: still no run, so every tool rejects; non-root stays rejected.
    res = await manager.handleCommand({ agent: root, rawInput: 'on' });
    assert.equal(res.kind, 'success');
    await assert.rejects(sleep.execute({ seconds: 1 }, { agent: root }), /no Persistent task is running/);
    await assert.rejects(cp.execute({ next_step: 'x' }, { agent: root }), /no Persistent task is running/);
    await assert.rejects(fin.execute({ summary: 'x' }, { agent: root }), /no Persistent task is running/);
    await assert.rejects(sleep.execute({ seconds: 1 }, { agent: sub }), /root agent/i);
    await assert.rejects(cp.execute({ next_step: 'x' }, { agent: sub }), /root agent/i);
    await assert.rejects(fin.execute({ summary: 'x' }, { agent: sub }), /root agent/i);
    assert.equal(manager.promptTextFor({ agent: sub }), '');
    assert.match(manager.promptTextFor({ agent: root }), /persistent_sleep/);
    assert.equal(mounts.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('steer failure rolls back to the previous state (fresh OFF and a previous run)', async () => {
  const h = await createHarness();
  try {
    const { manager, mounts } = h.newManager();
    await manager.ready;

    // Fresh root: failure leaves the mode OFF and no run.
    const fresh = makeAgent('root-fresh');
    fresh.failSteer = true;
    let res = await manager.handleCommand({ agent: fresh, rawInput: 'task that cannot be delivered' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /steer failed/i);
    let saved = await readState(h.stateDir, 'root-fresh');
    assert.equal(saved.enabled, false);
    assert.equal(saved.status, 'idle');
    assert.equal(saved.runId, '');
    assert.equal(saved.taskSummary, '');
    assert.equal(saved.finalSummary, '');
    assert.equal(fresh.steered.length, 0);

    // Existing run: failure keeps the previous run, note, checkpoints and summary.
    const root = makeAgent('root-keep');
    await startRun(root, manager, 'first task');
    await toolOf(manager, 'persistent_checkpoint').execute(
      { next_step: 'finish verification', note: 'kept note' },
      { agent: root },
    );
    const before = await readState(h.stateDir, 'root-keep');

    root.failSteer = true;
    res = await manager.handleCommand({ agent: root, rawInput: 'second task' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /steer failed/i);
    assert.match(res.text, /rolled back/i);

    const after = await readState(h.stateDir, 'root-keep');
    for (const key of [
      'enabled', 'status', 'runId', 'taskSummary', 'startedAt', 'deadlineAt',
      'completedAt', 'note', 'finalSummary', 'lastError',
    ]) {
      assert.equal(after[key], before[key], `field ${key} must be rolled back`);
    }
    assert.deepEqual(after.checkpoints, before.checkpoints);
    assert.equal(after.taskSummary, 'first task');
    assert.equal(after.status, 'running');
    assert.equal(after.runId, before.runId);
    assert.equal(root.steered.length, 1, 'the failed task must not be steered');

    // The previous run is still usable after the failed steer.
    const out = await toolOf(manager, 'persistent_checkpoint').execute(
      { next_step: 'continue the first task' },
      { agent: root },
    );
    assert.match(out, /Checkpoint saved/);
    assert.equal(mounts.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('command parsing: status, usage errors, renew, off and non-blocking sleep guards', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-cmd');
    const { manager } = h.newManager();
    await manager.ready;

    let res = await manager.handleCommand({ agent: root, rawInput: '' });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /AGY Persistent: OFF/);
    assert.match(res.text, /status=idle/);

    res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.equal(res.kind, 'success');

    res = await manager.handleCommand({ agent: root, rawInput: 'status now' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Usage:/);

    res = await manager.handleCommand({ agent: root, rawInput: 'off extra' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Usage:/);

    res = await manager.handleCommand({ agent: root, rawInput: 'renew' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /running/i);

    res = await manager.handleCommand({ agent: root, rawInput: 'renew extra' });
    assert.equal(res.kind, 'error');
    assert.match(res.text, /Usage:/);

    await startRun(root, manager, 'do the thing');
    await toolOf(manager, 'persistent_checkpoint').execute(
      { next_step: 'check outputs', note: 'halfway' },
      { agent: root },
    );
    res = await manager.handleCommand({ agent: root, rawInput: 'status' });
    assert.equal(res.kind, 'success');
    for (const needle of [
      'AGY Persistent: ON', 'status=running', 'Task: do the thing', 'Remaining budget: 14',
      'Note: halfway', 'Checkpoints: 1/20', 'check outputs', 'Last error: (none)',
    ]) {
      assert.ok(res.text.includes(needle), `status output missing "${needle}":\n${res.text}`);
    }

    // renew extends the running deadline to ~24h from now without starting a new run.
    const before = await readState(h.stateDir, 'root-cmd');
    res = await manager.handleCommand({ agent: root, rawInput: 'renew' });
    assert.equal(res.kind, 'success');
    const after = await readState(h.stateDir, 'root-cmd');
    const remaining = Date.parse(after.deadlineAt) - Date.now();
    assert.ok(remaining > DAY_MS - 60000 && remaining <= DAY_MS + 1000, `unexpected renewed budget ${remaining}`);
    assert.ok(Date.parse(after.deadlineAt) >= Date.parse(before.deadlineAt));
    assert.equal(after.runId, before.runId);
    assert.equal(after.status, 'running');
    assert.equal(root.steered.length, 1);

    // off clears the note, sets idle, persists and drops the prompt.
    res = await manager.handleCommand({ agent: root, rawInput: 'off' });
    assert.equal(res.kind, 'success');
    const offState = await readState(h.stateDir, 'root-cmd');
    assert.equal(offState.enabled, false);
    assert.equal(offState.status, 'idle');
    assert.equal(offState.note, '');
    assert.equal(manager.promptTextFor({ agent: root }), '');
  } finally {
    await h.cleanup();
  }
});

test('budget: expired deadline returns budget exhausted immediately; waits are truncated at deadlineAt', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-budget');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'deadline test');
    const file = stateFile(h.stateDir, 'root-budget');
    const sleep = toolOf(manager, 'persistent_sleep');

    // Deadline already in the past.
    const expired = JSON.parse(await readFile(file, 'utf8'));
    expired.deadlineAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(file, JSON.stringify(expired), 'utf8');
    let t0 = Date.now();
    let text = await sleep.execute({ seconds: 5, reason: 'already out of time' }, { agent: root });
    const immediateElapsed = Date.now() - t0;
    assert.match(text, /budget exhausted/i);
    assert.match(text, /final result/i);
    assert.ok(immediateElapsed < 800, `an expired budget must not sleep; took ${immediateElapsed}ms`);

    // Deadline ~300ms away; a 10s request is truncated to the deadline and then reports exhaustion.
    const soon = JSON.parse(await readFile(file, 'utf8'));
    soon.deadlineAt = new Date(Date.now() + 300).toISOString();
    await writeFile(file, JSON.stringify(soon), 'utf8');
    t0 = Date.now();
    text = await sleep.execute({ seconds: 10, reason: 'wait until the deadline' }, { agent: root });
    const truncatedElapsed = Date.now() - t0;
    assert.match(text, /budget exhausted/i);
    assert.match(text, /truncated at deadlineAt/);
    assert.match(text, /requested 10s/);
    assert.match(text, /final result/i);
    assert.ok(truncatedElapsed >= 200, `should have waited until the near deadline; took ${truncatedElapsed}ms`);
    assert.ok(truncatedElapsed < 3000, `should not wait the full requested 10s; took ${truncatedElapsed}ms`);

    // The prompt reflects the freshly computed (now exhausted) budget.
    const prompt = manager.promptTextFor({ agent: root });
    assert.match(prompt, /Status: running\. Remaining budget: 0\.0 minutes \(budget exhausted\)\./);
  } finally {
    await h.cleanup();
  }
});

test('persistent_sleep rejects non-numeric or non-finite seconds', async () => {
  const h = await createHarness();
  try {
    const root = makeAgent('root-seconds');
    const { manager } = h.newManager();
    await manager.ready;
    await startRun(root, manager, 'seconds validation');
    const sleep = toolOf(manager, 'persistent_sleep');

    for (const seconds of ['soon', '', null, undefined, NaN, Infinity, -Infinity, {}]) {
      await assert.rejects(
        sleep.execute({ seconds, reason: 'bad input' }, { agent: root }),
        /finite number/,
        `seconds=${String(seconds)} should be rejected`,
      );
    }
    // Still running and usable after invalid attempts.
    const saved = await readState(h.stateDir, 'root-seconds');
    assert.equal(saved.status, 'running');
    assert.equal(saved.enabled, true);
  } finally {
    await h.cleanup();
  }
});
