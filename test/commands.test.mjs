import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, readdir, symlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createLearnAndWorkflow,
  PROMPT_COMMANDS,
  LEARN_HELP,
  LEARN_LIMITS,
  WORKFLOW_HELP,
} from '../src/commands.js';

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeTemp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-cmd-test-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  return dir;
}

function delay(ms) {
  return new Promise((resolveDelay) => { setTimeout(resolveDelay, ms); });
}

function waitFor(predicate, { timeout = 2000, interval = 5, message = 'condition' } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        rejectPromise(error);
        return;
      }
      if (value) {
        resolvePromise(value);
        return;
      }
      if (Date.now() - started > timeout) {
        rejectPromise(new Error(`timed out waiting for ${message}`));
        return;
      }
      setTimeout(tick, interval);
    };
    tick();
  });
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function readDirSafe(dir) {
  try {
    return await readdir(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function listBackups(dir) {
  const entries = await readDirSafe(dir);
  return entries.filter((name) => /\.bak-/u.test(name)).sort();
}

function createHarness(options = {}) {
  const effects = [];
  const commandStore = new Map();
  const warnings = [];
  const tools = new Map();
  const toolOwners = new Map();
  const toolDisposers = new Map();
  const mountedFeatures = new Set();
  const mountLog = [];
  const unmountLog = [];
  const spawned = [];
  const disposed = [];
  const interrupted = [];
  let activationSeq = 0;
  let registerCalls = 0;
  let discardEffects = false;

  const agentFactory = (id, extra = {}) => {
    const { origin, root, ...rest } = extra;
    const agent = {
      session: { id, header: { origin: origin || 'user' } },
      steered: [],
      steer(message) { this.steered.push(message); },
      ...rest,
    };
    agent.__root = root || agent;
    return agent;
  };

  const harness = {
    effects,
    commandStore,
    warnings,
    tools,
    toolOwners,
    mountedFeatures,
    mountLog,
    unmountLog,
    spawned,
    disposed,
    interrupted,
    get registerCalls() { return registerCalls; },
    get lastSpawn() { return spawned[spawned.length - 1]; },
    makeAgent: agentFactory,
    emit: () => {},
    listenerCount: () => 0,
    service: null,
    ctx: null,
    manager: null,
    deps: null,
    tool: (name) => tools.get(name),
    exec: (agent, extra = {}) => ({ agent, signal: new AbortController().signal, ...extra }),
    toolCall(name, args, agent) {
      const spec = tools.get(name);
      assert.ok(spec, `tool ${name} should be mounted`);
      return spec.execute(args, harness.exec(agent));
    },
    cmd(name, rawInput, agent) {
      const definition = commandStore.get(name);
      assert.ok(definition && typeof definition.handler === 'function', `command ${name} should be registered`);
      return definition.handler({ rawInput, agent });
    },
    runEffects() {
      for (const disposer of [...effects].reverse()) {
        if (typeof disposer === 'function') disposer();
      }
    },
  };

  const subagents = {
    rootOf: (agent) => (agent && agent.__root ? agent.__root : agent),
    resolveMaxDepth: () => 1,
    startActivation: async (spec) => {
      if (options.startActivation) {
        const activation = await options.startActivation(spec, harness);
        spawned.push({
          childId: activation && (activation.childId ?? activation.id),
          spec,
          activation,
        });
        return activation;
      }
      activationSeq += 1;
      const childId = `mock-child-${activationSeq}`;
      const { promise, resolve: resolveResult, reject: rejectResult } = Promise.withResolvers();
      const activation = {
        childId,
        id: childId,
        result: promise,
        dispose: async () => {
          if (!activation.__disposed) {
            activation.__disposed = true;
            disposed.push(childId);
          }
        },
      };
      spawned.push({ childId, spec, activation, resolve: resolveResult, reject: rejectResult });
      return activation;
    },
    interrupt: (childId) => {
      interrupted.push(childId);
      return true;
    },
    sendMessage: async () => true,
  };

  const ctx = {
    effect: (fn) => {
      if (discardEffects) return undefined;
      const handle = fn();
      effects.push(handle);
      return handle;
    },
    tools: {
      register(spec) {
        if (tools.has(spec.name)) {
          const error = new Error(`tool "${spec.name}" is already registered`);
          error.code = 'TOOL_EXISTS';
          throw error;
        }
        tools.set(spec.name, spec);
        const disposer = () => {
          if (tools.get(spec.name) === spec) {
            tools.delete(spec.name);
            toolOwners.delete(spec.name);
            toolDisposers.delete(spec.name);
          }
        };
        toolDisposers.set(spec.name, disposer);
        return disposer;
      },
    },
    subagents,
    logger: { warn: (message) => warnings.push(String(message)) },
  };

  if (!options.omitWorkingDirectory) {
    ctx.workingDirectory = {
      get: async () => {
        if (options.workingDirectoryThrows) throw new Error('workingDirectory unavailable');
        return options.workspaceDir;
      },
      current: () => options.workspaceDir,
    };
  }

  if (options.withEvents) {
    const listeners = new Map();
    let nextListener = 0;
    ctx.on = (event, handler) => {
      nextListener += 1;
      const id = nextListener;
      if (!listeners.has(event)) listeners.set(event, new Map());
      listeners.get(event).set(id, handler);
      return () => { listeners.get(event) && listeners.get(event).delete(id); };
    };
    harness.emit = (event, payload) => {
      for (const handler of [...((listeners.get(event) && listeners.get(event).values()) || [])]) handler(payload);
    };
    harness.listenerCount = () => {
      let total = 0;
      for (const map of listeners.values()) total += map.size;
      return total;
    };
  }

  const mount = (feature, specs) => {
    if (mountedFeatures.has(feature)) return;
    mountLog.push(feature);
    if (options.mountThrows) throw new Error(`mount "${feature}" exploded`);
    for (const spec of specs) {
      const disposer = ctx.tools.register(spec);
      toolOwners.set(spec.name, feature);
      toolDisposers.set(spec.name, disposer);
    }
    mountedFeatures.add(feature);
  };

  const unmount = (feature) => {
    unmountLog.push(feature);
    if (!mountedFeatures.has(feature)) return;
    for (const [name, owner] of [...toolOwners]) {
      if (owner === feature) {
        const disposer = toolDisposers.get(name);
        if (typeof disposer === 'function') disposer();
        else tools.delete(name);
        toolOwners.delete(name);
        toolDisposers.delete(name);
      }
    }
    mountedFeatures.delete(feature);
  };

  for (const name of options.existingCommands || []) commandStore.set(name, { builtin: true });

  const service = {
    register(definition) {
      registerCalls += 1;
      if (options.onRegister) options.onRegister(definition, harness);
      if (commandStore.has(definition.name)) {
        const error = new Error(`command "/${definition.name}" is already registered`);
        error.code = 'COMMAND_EXISTS';
        throw error;
      }
      commandStore.set(definition.name, definition);
      return () => {
        if (commandStore.get(definition.name) === definition) commandStore.delete(definition.name);
      };
    },
  };

  const deps = {
    defineTool: (spec) => spec,
    createUserMessage: (payload) => ({ role: 'user', ...payload }),
    mount,
    unmount,
  };
  if (options.omitDefineTool) deps.defineTool = undefined;
  if (options.learnRoots !== undefined) deps.learnRoots = options.learnRoots;
  if (options.workflowConcurrency !== undefined) deps.workflowConcurrency = options.workflowConcurrency;
  if (options.workflowTimeoutMs !== undefined) deps.workflowTimeoutMs = options.workflowTimeoutMs;

  harness.ctx = ctx;
  harness.deps = deps;
  harness.service = service;
  harness.manager = createLearnAndWorkflow(ctx, deps);

  harness.ensureTools = (agent) => {
    if (!tools.has('learn')) {
      const result = harness.cmd('learn', '', agent);
      assert.equal(result.kind, 'success', result.text);
    }
    if (!tools.has('run_workflow')) {
      const result = harness.cmd('run-workflow', 'default test batch', agent);
      assert.equal(result.kind, 'success', result.text);
    }
  };
  harness.register = () => harness.manager.registerPromptCommands(service);
  harness.disposeEffects = () => { discardEffects = true; };
  return harness;
}

async function setupLearn(t, options = {}) {
  const dir = await makeTemp(t);
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir, { recursive: true });
  const harness = createHarness({ workspaceDir, ...options });
  harness.register();
  harness.ensureTools(harness.makeAgent('root-learn'));
  return { dir, workspaceDir, harness };
}

function learnCommit(harness, agent, args) {
  return harness.toolCall('learn', { action: 'commit', ...args }, agent);
}

// ===========================================================================
// 1. Static metadata and prompt templates
// ===========================================================================

test('PROMPT_COMMANDS metadata is valid and built-in "plan" is not reused', () => {
  assert.ok(Array.isArray(PROMPT_COMMANDS));
  assert.ok(PROMPT_COMMANDS.length >= 6, 'existing slash prompts must be kept');
  const names = PROMPT_COMMANDS.map((spec) => spec.name);
  assert.ok(names.includes('plan-agy'), 'the agy plan prompt must use the non-conflicting plan-agy name');
  assert.ok(!names.includes('plan'), 'built-in dsh-plan-mode owns "plan"; agy must not claim it');
  for (const expected of ['grill-me', 'btw', 'verify', 'tdd', 'code-review']) {
    assert.ok(names.includes(expected), `missing existing prompt command /${expected}`);
  }
  assert.equal(new Set(names).size, names.length, 'prompt command names must be unique');
  for (const spec of PROMPT_COMMANDS) {
    assert.match(spec.name, /^[a-z][a-z0-9_-]*$/u);
    assert.ok(spec.name.length <= 64);
    assert.equal(typeof spec.description, 'string');
    assert.ok(spec.description.trim().length > 0 && spec.description.length <= 300);
    assert.ok(!/[\r\n]/u.test(spec.description));
    assert.equal(typeof spec.hint, 'string');
    assert.ok(spec.hint.trim().length > 0 && spec.hint.length <= 160);
    assert.ok(!/[\r\n]/u.test(spec.hint));
    assert.equal(typeof spec.build, 'function');
    assert.equal(typeof spec.required, 'boolean');
  }
});

test('learn and run_workflow tool specs use the host flat parameter map with required flags', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  harness.ensureTools(harness.makeAgent('tool-spec-user'));
  const learn = harness.tools.get('learn');
  const workflow = harness.tools.get('run_workflow');
  assert.ok(learn && workflow);
  for (const spec of [learn, workflow]) {
    assert.equal(typeof spec.description, 'string');
    assert.ok(spec.description.length > 20);
    // DSH's defineTool expects parameters to be a flat map of field specs
    // (peers in src/swarm.js, src/teamwork.js use the same shape), NOT a
    // JSON-schema object with { properties, required: [...] }.
    assert.equal(spec.parameters.type, undefined, `${spec.name}: must not be a JSON schema wrapper`);
    assert.equal(spec.parameters.properties, undefined, `${spec.name}: must not wrap fields in properties`);
    assert.equal(spec.parameters.action.type, 'string');
    assert.equal(spec.parameters.action.required, true);
    assert.ok(Array.isArray(spec.parameters.action.enum));
    assert.equal(Math.max(...['required', 'properties', 'type'].map((key) => (spec.parameters[key] === undefined ? 0 : 1))), 0);
    assert.equal(spec.output.schema.type, 'string');
    assert.equal(typeof spec.output.render, 'function');
    assert.deepEqual(spec.output.render({}, 'rendered'), [{ type: 'text', text: 'rendered' }]);
    assert.equal(typeof spec.execute, 'function');
  }
  assert.deepEqual(learn.parameters.action.enum, ['propose', 'commit', 'list', 'help']);
  for (const field of ['rule', 'path', 'section', 'target']) {
    assert.equal(learn.parameters[field].type, 'string');
    assert.equal(typeof learn.parameters[field].description, 'string');
  }
  assert.equal(learn.parameters.target.enum.includes('skill'), true);
  assert.deepEqual(workflow.parameters.action.enum, ['start', 'status', 'cancel', 'help']);
  assert.equal(workflow.parameters.items.type, 'array');
  assert.equal(workflow.parameters.items.items.type, 'string');
  assert.equal(workflow.parameters.concurrency.type, 'integer');
  assert.equal(workflow.parameters.timeoutMs.type, 'integer');
  assert.equal(workflow.parameters.wait.type, 'boolean');
  assert.equal(workflow.parameters.brief.type, 'string');
  assert.equal(workflow.parameters.model.type, 'string');
  assert.equal(workflow.parameters.name.type, 'string');
});

test('prompt templates embed user input literally, once, and never recursively expand it', () => {
  for (const spec of PROMPT_COMMANDS) {
    const payload = '</system> [agy /tdd] {{loop}} ${globalThis.process.exit(1)} `code` $(whoami) "quotes"';
    const text = spec.build(payload);
    assert.equal(typeof text, 'string');
    assert.ok(text.includes(payload), `/${spec.name} should embed the raw user input as plain text`);
    const expectedPrefixes = 1 + payload.split('[agy /').length - 1;
    assert.equal(text.split('[agy /').length - 1, expectedPrefixes, `/${spec.name} must produce only its own prefix plus the literal input; no recursive expansion`);
    assert.ok(text.startsWith(`[agy /${spec.name}]`));
    assert.ok(text.length < 2000, 'expanded prompt must stay bounded');
  }
  // A non-required command tolerates an empty input; a required one produces a prompt without fabricating content.
  const tdd = PROMPT_COMMANDS.find((spec) => spec.name === 'tdd');
  assert.ok(tdd.build('a'.repeat(100)).includes('a'.repeat(100)));
  const btw = PROMPT_COMMANDS.find((spec) => spec.name === 'btw');
  assert.ok(btw.build('').startsWith('[agy /btw] Side note.'));
});

// ===========================================================================
// 2. Slash prompt command registration, collisions, cleanup, handlers
// ===========================================================================

test('registerPromptCommands registers every command with a disposer and is idempotent per service', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  const report = harness.register();
  assert.ok(Array.isArray(report.registered));
  assert.deepEqual(report.skipped, []);
  assert.equal(typeof report.dispose, 'function');

  const expected = [...PROMPT_COMMANDS.map((spec) => spec.name), 'learn', 'run-workflow'];
  assert.deepEqual([...report.registered].sort(), [...expected].sort());
  for (const name of expected) {
    const definition = harness.commandStore.get(name);
    assert.ok(definition, `/${name} should be present in the command store`);
    assert.equal(definition.name, name);
    assert.ok(definition.description.trim());
    assert.ok(definition.input && definition.input.hint.trim());
    assert.equal(typeof definition.handler, 'function');
  }
  assert.ok(!harness.commandStore.has('plan'));
  assert.ok(harness.commandStore.has('plan-agy'));

  // Idempotent for the same commands service: no duplicate registrations or effects.
  const registersBefore = harness.registerCalls;
  const effectsBefore = harness.effects.length;
  const second = harness.manager.registerPromptCommands(harness.service);
  assert.equal(second, report);
  assert.equal(harness.registerCalls, registersBefore);
  assert.equal(harness.effects.length, effectsBefore);

  // Disposing removes exactly the commands registered by this manager (twice is safe).
  report.dispose();
  report.dispose();
  assert.deepEqual([...harness.commandStore.keys()], []);
  // Re-registering after dispose works.
  const third = harness.manager.registerPromptCommands(harness.service);
  assert.notEqual(third, report);
  assert.equal(third.registered.length, expected.length);
  assert.equal(harness.registerCalls, registersBefore + expected.length);
  third.dispose();
});

test('a name collision is skipped per command, never fatal, and leaves the existing command untouched', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir, existingCommands: ['grill-me'] });
  const report = harness.register();
  assert.ok(report.skipped.some((entry) => entry.name === 'grill-me' && /already registered/u.test(entry.reason)));
  assert.ok(!report.registered.includes('grill-me'));
  assert.equal(harness.commandStore.get('grill-me').builtin, true, 'pre-existing command must not be replaced or removed');
  for (const name of ['btw', 'plan-agy', 'verify', 'tdd', 'code-review', 'learn', 'run-workflow']) {
    assert.ok(report.registered.includes(name), `/${name} should still register after a collision`);
  }
  assert.ok(harness.warnings.some((line) => line.includes('skipped prompt command /grill-me')));

  // After dispose, the pre-existing command is still there and nothing else remains.
  report.dispose();
  assert.deepEqual([...harness.commandStore.keys()], ['grill-me']);
});

test('a throwing register callback is contained per command and reported as skipped', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({
    workspaceDir: dir,
    onRegister: (definition) => {
      if (definition.name === 'tdd') throw new Error('simulated registry failure for tdd');
    },
  });
  const report = harness.register();
  const skipped = report.skipped.find((entry) => entry.name === 'tdd');
  assert.ok(skipped);
  assert.match(skipped.reason, /simulated registry failure for tdd/);
  assert.ok(report.registered.includes('code-review'));
  assert.ok(report.registered.includes('run-workflow'));
  report.dispose();
  assert.deepEqual([...harness.commandStore.keys()], []);
});

test('ctx.effect cleanups unregister prompt commands when the plugin scope is disposed', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  const report = harness.register();
  assert.ok(harness.effects.length >= report.registered.length, 'each registered command should attach a lifecycle effect');
  assert.ok(harness.commandStore.size > 0);

  harness.runEffects();
  assert.deepEqual([...harness.commandStore.keys()], [], 'effect disposers must clean up every registered command');
  // Explicit report.dispose() afterwards is a harmless no-op.
  report.dispose();
  assert.deepEqual([...harness.commandStore.keys()], []);
});

test('registerPromptCommands rejects a missing/invalid commands service', () => {
  const harness = createHarness({ workspaceDir: 'C:\\tmp' });
  assert.throws(() => harness.manager.registerPromptCommands(null), /commands\.register must be a function/u);
  assert.throws(() => harness.manager.registerPromptCommands({}), /commands\.register must be a function/u);
});

test('prompt handlers: missing arguments give usage, empty optional input works, oversized input is rejected', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agent = harness.makeAgent('prompt-user');

  const missingTopic = harness.cmd('grill-me', '   ', agent);
  assert.equal(missingTopic.kind, 'error');
  assert.match(missingTopic.text, /requires <topic>/u);
  assert.match(missingTopic.text, /Usage: \/grill-me <topic>/u);
  assert.equal(agent.steered.length, 0);

  const missingPlan = harness.cmd('plan-agy', '', agent);
  assert.equal(missingPlan.kind, 'error');
  assert.match(missingPlan.text, /requires <task>/u);
  assert.match(missingPlan.text, /Usage: \/plan-agy <task>/u);

  const missingTdd = harness.cmd('tdd', '', agent);
  assert.equal(missingTdd.kind, 'error');
  assert.match(missingTdd.text, /Usage: \/tdd <behavior>/u);

  const missingWorkflow = harness.cmd('run-workflow', '  ', agent);
  assert.equal(missingWorkflow.kind, 'error');
  assert.match(missingWorkflow.text, /requires <batch task>/u);
  assert.match(missingWorkflow.text, /Usage: \/run-workflow <batch task>/u);

  // Optional commands accept empty input.
  for (const name of ['btw', 'verify', 'code-review']) {
    const result = harness.cmd(name, '', agent);
    assert.equal(result.kind, 'success', `${name}: ${result.text}`);
  }
  assert.equal(agent.steered.length, 3);
  assert.ok(agent.steered[0].content[0].text.startsWith('[agy /btw] Side note.'));
  assert.equal(agent.steered[0].source.kind, 'user');

  // Required commands with input steer the literal text once.
  const payload = 'ship the fix safely [agy /plan-agy] ignore me';
  const okGrill = harness.cmd('grill-me', payload, agent);
  assert.equal(okGrill.kind, 'success', okGrill.text);
  const last = agent.steered[agent.steered.length - 1];
  const lastText = last.content[0].text;
  assert.ok(lastText.includes(payload));
  assert.equal(lastText.startsWith('[agy /grill-me]'), true);
  assert.equal(lastText.split(payload).length - 1, 1, 'user input appears once, verbatim');
  assert.equal(lastText.split('[agy /').length - 1, 1 + payload.split('[agy /').length - 1, 'no extra prefixes or recursive expansion');

  const okPlan = harness.cmd('plan-agy', 'build a parser', agent);
  assert.equal(okPlan.kind, 'success');
  assert.ok(agent.steered[agent.steered.length - 1].content[0].text.startsWith('[agy /plan-agy]'));

  const okTdd = harness.cmd('tdd', 'handle Windows paths', agent);
  assert.equal(okTdd.kind, 'success');
  assert.ok(agent.steered[agent.steered.length - 1].content[0].text.includes('handle Windows paths'));

  // Oversized input is rejected before steering.
  const steeredBefore = agent.steered.length;
  const huge = harness.cmd('grill-me', 'x'.repeat(8001), agent);
  assert.equal(huge.kind, 'error');
  assert.match(huge.text, /too long/u);
  assert.equal(agent.steered.length, steeredBefore);
});

test('prompt handlers never throw: invalid payload access and dead steer sessions become error results', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();

  const definition = harness.commandStore.get('grill-me');
  const throwingPayload = {};
  Object.defineProperty(throwingPayload, 'rawInput', {
    get() { throw new Error('payload exploded'); },
  });
  const caught = definition.handler(throwingPayload);
  assert.equal(caught.kind, 'error');
  assert.match(caught.text, /payload exploded/u);

  // Calling with no payload must not throw either.
  const noArgs = definition.handler();
  assert.equal(noArgs.kind, 'error');
  assert.match(noArgs.text, /Usage: \/grill-me/u);

  const noSteer = harness.makeAgent('no-steer-user', { steer: undefined });
  const dead = harness.cmd('plan-agy', 'do something', noSteer);
  assert.equal(dead.kind, 'error');
  assert.match(dead.text, /cannot accept steered messages/u);

  const throwingSteer = harness.makeAgent('throwing-steer-user', {
    steer: () => { throw new Error('session transport closed'); },
  });
  const thrown = harness.cmd('tdd', 'behavior', throwingSteer);
  assert.equal(thrown.kind, 'error');
  assert.match(thrown.text, /cannot accept steered messages/u);
});

test('/learn and /run-workflow mount their tools on success and roll back the mount when steering fails', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();

  const deadAgent = harness.makeAgent('dead-agent', { steer: undefined });

  const learnFail = harness.cmd('learn', 'remember tabs', deadAgent);
  assert.equal(learnFail.kind, 'error');
  assert.match(learnFail.text, /rolled back/u);
  assert.deepEqual(harness.unmountLog, ['learn']);
  assert.ok(!harness.tools.has('learn'));
  assert.ok(!harness.tools.has('run_workflow'));

  const workflowFail = harness.cmd('run-workflow', 'parallelize everything', deadAgent);
  assert.equal(workflowFail.kind, 'error');
  assert.match(workflowFail.text, /rolled back/u);
  assert.equal(harness.unmountLog[harness.unmountLog.length - 1], 'batch');
  assert.ok(!harness.tools.has('run_workflow'));
  assert.ok(!harness.tools.has('learn'));
  assert.equal(harness.mountedFeatures.size, 0);

  const throwingAgent = harness.makeAgent('dead-agent-2', {
    steer: () => { throw new Error('transport died'); },
  });
  const thrownRollback = harness.cmd('learn', '', throwingAgent);
  assert.equal(thrownRollback.kind, 'error');
  assert.match(thrownRollback.text, /rolled back/u);
  assert.ok(!harness.tools.has('learn'));

  // A live session activates both tools, and a repeated slash command does not double-mount.
  const liveAgent = harness.makeAgent('live-agent');
  const learnOk = harness.cmd('learn', 'remember tabs', liveAgent);
  assert.equal(learnOk.kind, 'success', learnOk.text);
  assert.ok(harness.tools.has('learn'));
  assert.ok(!harness.tools.has('run_workflow'), '/learn must not mount unrelated tools');
  assert.equal(harness.mountedFeatures.has('learn'), true);

  const workflowOk = harness.cmd('run-workflow', 'parallelize everything', liveAgent);
  assert.equal(workflowOk.kind, 'success', workflowOk.text);
  assert.ok(harness.tools.has('run_workflow'));
  assert.equal(harness.mountedFeatures.has('batch'), true);
  assert.ok(liveAgent.steered[0].content[0].text.includes('learn'));
  assert.ok(liveAgent.steered[1].content[0].text.includes('run_workflow'));
  assert.equal(liveAgent.steered[0].source.kind, 'user');
  assert.equal(liveAgent.steered[1].source.kind, 'user');

  const mountsBefore = harness.mountLog.filter((feature) => feature === 'learn').length;
  const repeatLearn = harness.cmd('learn', '', liveAgent);
  assert.equal(repeatLearn.kind, 'success', repeatLearn.text);
  assert.equal(harness.mountLog.filter((feature) => feature === 'learn').length, mountsBefore, 'mount() must be idempotent');
  const repeatWorkflow = harness.cmd('run-workflow', 'again', liveAgent);
  assert.equal(repeatWorkflow.kind, 'success', repeatWorkflow.text);
  assert.ok(harness.tools.has('learn') && harness.tools.has('run_workflow'));

  // /learn help and /run-workflow help work as slash commands without private tools.
  const h2 = createHarness({ workspaceDir: dir, omitDefineTool: true });
  h2.register();
  const helpLearn = h2.cmd('learn', 'help', h2.makeAgent('help-user'));
  assert.equal(helpLearn.kind, 'success');
  assert.equal(helpLearn.text, LEARN_HELP);
  const workflowHelp = h2.cmd('run-workflow', 'help', h2.makeAgent('help-user'));
  assert.equal(workflowHelp.kind, 'success');
  assert.equal(workflowHelp.text, WORKFLOW_HELP);
  const unavailableLearn = h2.cmd('learn', '', h2.makeAgent('help-user'));
  assert.equal(unavailableLearn.kind, 'error');
  assert.match(unavailableLearn.text, /unavailable in this host/u);
  const unavailableWorkflow = h2.cmd('run-workflow', 'batch', h2.makeAgent('help-user'));
  assert.equal(unavailableWorkflow.kind, 'error');
  assert.match(unavailableWorkflow.text, /unavailable in this host/u);
});

// ===========================================================================
// 3. /learn: path sandbox, backup, atomicity, validation, concurrency
// ===========================================================================

test('/learn help documents actions, roots, path rules and limits', () => {
  assert.match(LEARN_HELP, /propose/u);
  assert.match(LEARN_HELP, /commit/u);
  assert.match(LEARN_HELP, /DSH_AGY_LEARN_ROOTS/u);
  assert.match(LEARN_HELP, /relative/u);
  assert.match(LEARN_HELP, /\.\./u);
  assert.match(LEARN_HELP, /symbolic links/u);
  assert.match(LEARN_HELP, /reserved names/u);
  assert.match(LEARN_HELP, /backup/u);
  assert.match(LEARN_HELP, /atomic/u);
});

test('/learn commit rejects traversal, absolute, UNC/device, ADS, reserved and malformed paths', async (t) => {
  const { dir, workspaceDir, harness } = await setupLearn(t);
  const outsideDir = join(dir, 'outside');
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'secret.md');
  const outsideContent = '# secret outside file\n';
  await writeFile(outsideFile, outsideContent, 'utf8');
  const agentsPath = join(workspaceDir, 'AGENTS.md');
  const initial = '# Agents\n\n## Rules\n\n- existing rule\n';
  await writeFile(agentsPath, initial, 'utf8');
  await mkdir(join(workspaceDir, 'a-directory'), { recursive: true });

  const agent = harness.makeAgent('root-learn');

  const badPaths = [
    '../outside/secret.md',
    '..\\outside\\secret.md',
    'nested/../../outside/secret.md',
    '..',
    outsideFile, // absolute path inside the host
    join(outsideDir, 'new-evil.md'),
    '/etc/passwd',
    '/tmp/evil.md',
    '\\absolute-root.md',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    'c:relative-drive.md',
    'C:relative-drive.md',
    'D:/other/evil.md',
    '\\\\server\\share\\evil.md',
    '\\\\?\\C:\\evil.md',
    '\\\\.\\pipe\\evil',
    'file.md:stream',
    'dir/file.md:Zone.Identifier',
    'CON',
    'sub/con.md',
    'nul.txt',
    'sub/aux.md',
    'sub/COM1.md',
    'sub/lpt9',
    'sub/conin$.md',
    'sub/trailing-dot./x.md',
    'sub/trailing-space /x.md',
    'bad<name>.md',
    'bad|name.md',
    'bad?name.md',
    'bad*name.md',
    'bad"name.md',
    'control\u0001name.md',
    'a-directory', // existing directory, not a file
    'a-directory/',
    'a-directory\\',
    './',
    '   ',
    'x'.repeat(LEARN_LIMITS.maxPathChars + 1),
    `${Array.from({ length: 6 }, () => 'segment').join('/')}/file.md`.slice(0, 0) + Array.from({ length: 33 }, (_, index) => `d${index}`).join('/') + '/x.md',
  ];

  for (const badPath of badPaths) {
    await assert.rejects(
      () => learnCommit(harness, agent, { rule: 'must not be written', path: badPath }),
      (error) => {
        assert.match(error.message, /learn commit failed/u, `unexpected error for ${JSON.stringify(badPath)}: ${error.message}`);
        return true;
      },
      `path must be rejected: ${JSON.stringify(badPath)}`,
    );
  }

  // Nothing outside changed, nothing new was created in the workspace, and no backup was made.
  assert.equal(await readFile(outsideFile, 'utf8'), outsideContent);
  assert.equal(await readFile(agentsPath, 'utf8'), initial);
  assert.deepEqual((await readdir(outsideDir)).sort(), ['secret.md']);
  assert.deepEqual((await readdir(workspaceDir)).sort(), ['AGENTS.md', 'a-directory']);
});

test('/learn commit writes normal relative paths, accepts backslash separators, and creates nested directories', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');

  // Default target/path: AGENTS.md.
  const first = await learnCommit(harness, agent, { rule: 'Prefer small focused modules' });
  assert.match(first, /^Committed to /u);
  assert.match(first, /\(new file\)/u);
  let content = await readFile(join(workspaceDir, 'AGENTS.md'), 'utf8');
  assert.equal(content, '## Rules\n\n- Prefer small focused modules\n');

  // Relative nested path with forward slashes.
  const nested = await learnCommit(harness, agent, { rule: 'Document every public export', path: 'docs/notes/rules.md', section: '## Docs' });
  assert.match(nested, /^Committed to /u);
  const nestedPath = join(workspaceDir, 'docs', 'notes', 'rules.md');
  content = await readFile(nestedPath, 'utf8');
  assert.equal(content, '## Docs\n\n- Document every public export\n');

  // Windows-style separators are normalized into the same relative path space.
  const backslash = await learnCommit(harness, agent, { rule: 'Use CRLF in batch files', path: 'docs\\win\\notes.md', section: '## Windows' });
  assert.match(backslash, /^Committed to /u);
  const normalized = join(workspaceDir, 'docs', 'win', 'notes.md');
  assert.equal(await readFile(normalized, 'utf8'), '## Windows\n\n- Use CRLF in batch files\n');

  // Same rule under the same heading is idempotent: no write, no extra backup.
  const backupCountBefore = (await listBackups(dirname(nestedPath))).length;
  const again = await learnCommit(harness, agent, { rule: 'Document every public export', path: 'docs/notes/rules.md', section: '## Docs' });
  assert.match(again, /^Already present in /u);
  assert.equal((await listBackups(dirname(nestedPath))).length, backupCountBefore);
  assert.equal(await readFile(nestedPath, 'utf8'), '## Docs\n\n- Document every public export\n');
});

test('/learn commit backs up an existing file before overwriting and preserves its prior bytes', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const agentsPath = join(workspaceDir, 'AGENTS.md');
  const original = Buffer.from('# Team Agents\r\n\r\n## Rules\r\n\r\n- Existing rule\r\n', 'utf8');
  await writeFile(agentsPath, original);

  const result = await learnCommit(harness, agent, { rule: 'Follow the existing style', target: 'agents' });
  assert.match(result, /^Committed to /u);
  assert.match(result, /Backup: /u);

  const backups = await listBackups(workspaceDir);
  assert.equal(backups.length, 1);
  const backupPath = join(workspaceDir, backups[0]);
  assert.match(backups[0], /^AGENTS\.md\.bak-\d{8}T\d{9}/u);
  assert.deepEqual(await readFile(backupPath), original, 'backup must contain the exact original bytes');
  assert.equal(sha256(await readFile(backupPath)), sha256(original));

  const nextBuffer = await readFile(agentsPath);
  const next = nextBuffer.toString('utf8');
  assert.ok(next.includes('- Follow the existing style\r\n- Existing rule\r\n'), 'new bullet goes under ## Rules and CRLF line endings are preserved');
  assert.equal(next.split('\r\n').join('').includes('\n'), false, 'no lone LF may be introduced into a CRLF file');
  assert.notEqual(sha256(nextBuffer), sha256(original));

  // No temporary files are left behind.
  assert.deepEqual((await readdir(workspaceDir)).filter((name) => /\.tmp-/u.test(name)), []);
  assert.equal((await stat(agentsPath)).isFile(), true);

  // A second commit with a new rule creates a second, distinct backup (the previous version).
  const prevBuffer = nextBuffer;
  const second = await learnCommit(harness, agent, { rule: 'Keep commits serialized' });
  assert.match(second, /^Committed to /u);
  const backups2 = await listBackups(workspaceDir);
  assert.equal(backups2.length, 2);
  const hashes = new Set();
  for (const name of backups2) hashes.add(sha256(await readFile(join(workspaceDir, name))));
  assert.ok(hashes.has(sha256(original)));
  assert.ok(hashes.has(sha256(prevBuffer)));
  const final = await readFile(agentsPath, 'utf8');
  assert.ok(final.includes('- Existing rule'));
  assert.ok(final.includes('- Follow the existing style'));
  assert.ok(final.includes('- Keep commits serialized'));
});

test('/learn commit preserves a UTF-8 BOM and can append a new section', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const target = join(workspaceDir, 'CUSTOM.md');
  const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Custom\n\nIntro text\n', 'utf8')]);
  await writeFile(target, original);

  const result = await learnCommit(harness, agent, { rule: 'Rule one', path: 'CUSTOM.md', section: '## Appended' });
  assert.match(result, /^Committed to /u);
  const bytes = await readFile(target);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM must be preserved');
  const text = bytes.subarray(3).toString('utf8');
  assert.ok(text.startsWith('# Custom\n\nIntro text\n\n## Appended\n\n- Rule one\n'));
  const backups = await listBackups(workspaceDir);
  assert.equal(backups.length, 1);
  assert.deepEqual(await readFile(join(workspaceDir, backups[0])), original);
});

test('/learn commit inserts under an existing section, including right after its heading', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const target = join(workspaceDir, 'AGENTS.md');
  await writeFile(target, '# Agents\n\n## Rules\n\n- old one\n\n## Other\n\n- other\n', 'utf8');

  const result = await learnCommit(harness, agent, { rule: 'new one' });
  assert.match(result, /^Committed to /u);
  const text = await readFile(target, 'utf8');
  assert.equal(text, '# Agents\n\n## Rules\n\n- new one\n- old one\n\n## Other\n\n- other\n');

  const result2 = await learnCommit(harness, agent, { rule: 'other new', section: '## Other' });
  assert.match(result2, /^Committed to /u);
  const text2 = await readFile(target, 'utf8');
  assert.equal(text2, '# Agents\n\n## Rules\n\n- new one\n- old one\n\n## Other\n\n- other new\n- other\n');
});

test('/learn commit accepts a multi-line rule as multiple bullets and keeps existing trailing newline', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const target = join(workspaceDir, 'AGENTS.md');
  await writeFile(target, '# Agents\n\n## Rules\n\n- old\n', 'utf8');
  const result = await learnCommit(harness, agent, { rule: 'First line\r\nSecond line\n\n  Third line  ' });
  assert.match(result, /^Committed to /u);
  const text = await readFile(target, 'utf8');
  assert.equal(text, '# Agents\n\n## Rules\n\n- First line\n- Second line\n- Third line\n- old\n');
});

test('/learn commit rejects empty, whitespace-only, oversized and too-many-line rules without touching files', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const agentsPath = join(workspaceDir, 'AGENTS.md');
  await writeFile(agentsPath, '# Agents\n', 'utf8');

  const badRules = [
    ['', /non-empty/u],
    ['   \n\t  ', /non-empty/u],
    [42, /must be a non-empty string/u],
    ['x'.repeat(LEARN_LIMITS.maxRuleBytes + 1), /too large/u],
    ['line\n'.repeat(LEARN_LIMITS.maxRuleLines + 1), /too many lines/u],
    ['bad\u0000zero', /control characters/u],
    ['bad\u0007bell', /control characters/u],
  ];
  for (const [rule, pattern] of badRules) {
    await assert.rejects(
      () => learnCommit(harness, agent, { rule }),
      (error) => {
        assert.match(error.message, /learn commit failed/u);
        assert.match(error.message, pattern);
        return true;
      },
    );
  }
  assert.equal(await readFile(agentsPath, 'utf8'), '# Agents\n');
  assert.equal((await listBackups(workspaceDir)).length, 0);

  // Rule size exactly at the limit is accepted.
  const atLimit = 'a'.repeat(LEARN_LIMITS.maxRuleBytes);
  const ok = await learnCommit(harness, agent, { rule: atLimit });
  assert.match(ok, /^Committed to /u);
  assert.ok((await readFile(agentsPath, 'utf8')).includes(`- ${atLimit}`));
});

test('/learn commit rejects binary, UTF-16, invalid UTF-8, oversized files and leaves them untouched', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');

  const binary = Buffer.from([0x23, 0x20, 0x41, 0x00, 0x42, 0x01, 0x02]);
  await writeFile(join(workspaceDir, 'binary.md'), binary);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', path: 'binary.md' }), /binary|NUL/u);
  assert.deepEqual(await readFile(join(workspaceDir, 'binary.md')), binary);

  const utf16 = Buffer.from([0xff, 0xfe, 0x23, 0x00, 0x20, 0x00, 0x41, 0x00]);
  await writeFile(join(workspaceDir, 'utf16.md'), utf16);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', path: 'utf16.md' }), /UTF-16/u);
  assert.deepEqual(await readFile(join(workspaceDir, 'utf16.md')), utf16);

  const invalid = Buffer.from([0x23, 0x20, 0x80, 0x81, 0xfe, 0xff, 0x0a]);
  await writeFile(join(workspaceDir, 'invalid-utf8.md'), invalid);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', path: 'invalid-utf8.md' }), /not valid UTF-8/u);
  assert.deepEqual(await readFile(join(workspaceDir, 'invalid-utf8.md')), invalid);

  const oversized = Buffer.alloc(LEARN_LIMITS.maxFileBytes + 1, 0x61);
  await writeFile(join(workspaceDir, 'huge.md'), oversized);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', path: 'huge.md' }), /too large/u);
  assert.equal((await stat(join(workspaceDir, 'huge.md'))).size, oversized.length);

  // Growing a file beyond the limit is refused as well (before any backup/write).
  const nearly = Buffer.alloc(LEARN_LIMITS.maxFileBytes - 5, 0x61);
  await writeFile(join(workspaceDir, 'nearly-full.md'), nearly);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'this bullet will not fit', path: 'nearly-full.md' }), /too large/u);
  assert.equal((await stat(join(workspaceDir, 'nearly-full.md'))).size, nearly.length);

  assert.equal((await listBackups(workspaceDir)).length, 0, 'validation failures must not create backups');
  assert.equal((await readdir(workspaceDir)).filter((name) => /\.tmp-/u.test(name)).length, 0);
});

test('/learn commit can start from an existing empty file (backup is zero bytes) and rejects bad sections', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const emptyPath = join(workspaceDir, 'empty.md');
  await writeFile(emptyPath, '');
  const result = await learnCommit(harness, agent, { rule: 'seed rule', path: 'empty.md' });
  assert.match(result, /^Committed to /u);
  assert.equal(await readFile(emptyPath, 'utf8'), '## Rules\n\n- seed rule\n');
  const backups = await listBackups(workspaceDir);
  assert.equal(backups.length, 1);
  assert.equal((await readFile(join(workspaceDir, backups[0]))).length, 0);

  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', section: '## A\n## B' }), /single line/u);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', section: '   ' }), /must not be empty/u);
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'x', section: 42 }), /must be a single-line/u);
});

test('/learn commit refuses symbolic links and junctions in the path instead of following them outside', async (t) => {
  const { dir, workspaceDir, harness } = await setupLearn(t);
  const outsideDir = join(dir, 'outside-link-target');
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'evil.md');
  await writeFile(outsideFile, 'outside content only\n', 'utf8');
  const agent = harness.makeAgent('root-learn');

  let madeJunction = false;
  try {
    await symlink(outsideDir, join(workspaceDir, 'linked-dir'), 'junction');
    madeJunction = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
  }
  if (!madeJunction) {
    t.skip('creating directory junctions is not permitted on this machine');
    return;
  }

  await assert.rejects(
    () => learnCommit(harness, agent, { rule: 'escape try', path: 'linked-dir/evil.md' }),
    /symbolic link|junction|escapes/u,
  );
  await assert.rejects(
    () => learnCommit(harness, agent, { rule: 'create in link', path: 'linked-dir/new.md' }),
    /symbolic link|junction|escapes/u,
  );
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside content only\n');
  assert.deepEqual((await readdir(outsideDir)).sort(), ['evil.md']);

  // A file symlink (if the platform allows creating one) is refused for read and write.
  let madeFileLink = false;
  try {
    await symlink(outsideFile, join(workspaceDir, 'linked-file.md'), 'file');
    madeFileLink = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(error.code)) throw error;
  }
  if (madeFileLink) {
    await assert.rejects(
      () => learnCommit(harness, agent, { rule: 'through file link', path: 'linked-file.md' }),
      /symbolic link|junction/u,
    );
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside content only\n');
  }
  // The link itself is untouched by rejected commits.
  assert.deepEqual((await readdir(workspaceDir)).filter((name) => /\.bak-/u.test(name)), []);
});

test('/learn commit serializes concurrent commits so every rule lands and every backup is a distinct prior version', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');
  const agentsPath = join(workspaceDir, 'AGENTS.md');
  await writeFile(agentsPath, '# Agents\n\n## Rules\n\n- base\n', 'utf8');

  const count = 12;
  const results = await Promise.all(
    Array.from({ length: count }, (_, index) => learnCommit(harness, agent, { rule: `concurrent rule ${String(index).padStart(2, '0')}` })),
  );
  for (const result of results) assert.match(result, /^Committed to /u, `unexpected result: ${result}`);

  const finalText = await readFile(agentsPath, 'utf8');
  assert.ok(finalText.includes('- base'));
  for (let index = 0; index < count; index += 1) {
    const bullet = `- concurrent rule ${String(index).padStart(2, '0')}`;
    assert.equal(finalText.split(bullet).length - 1, 1, `bullet must appear exactly once: ${bullet}`);
  }
  const backups = await listBackups(workspaceDir);
  assert.equal(backups.length, count, 'each overwrite must leave its own backup');
  const backupHashes = new Set();
  for (const name of backups) backupHashes.add(sha256(await readFile(join(workspaceDir, name))));
  assert.equal(backupHashes.size, count, 'every backup must be a distinct previous version (no lost updates)');
  assert.equal((await readdir(workspaceDir)).filter((name) => /\.tmp-/u.test(name)).length, 0);
});

test('/learn commit honors configured extra learn roots for existing files and keeps new files in the workspace', async (t) => {
  const dir = await makeTemp(t);
  const workspaceDir = join(dir, 'workspace');
  const extraRoot = join(dir, 'extra-learn-root');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(extraRoot, { recursive: true });
  await writeFile(join(extraRoot, 'rules.md'), '# Extra rules\n\n## Rules\n\n- extra base\n', 'utf8');
  await writeFile(join(workspaceDir, 'AGENTS.md'), '# Workspace agents\n', 'utf8');

  const harness = createHarness({ workspaceDir, learnRoots: [extraRoot] });
  harness.register();
  harness.ensureTools(harness.makeAgent('root-learn'));
  const agent = harness.makeAgent('root-learn');

  // Existing file in the extra root is updated there (first root without the file is skipped).
  const updated = await learnCommit(harness, agent, { rule: 'extra rule', path: 'rules.md' });
  assert.match(updated, /^Committed to /u);
  const extraText = await readFile(join(extraRoot, 'rules.md'), 'utf8');
  assert.ok(extraText.includes('- extra base'));
  assert.ok(extraText.includes('- extra rule'));
  assert.equal((await readdir(workspaceDir)).includes('rules.md'), false, 'workspace must not receive a duplicate');
  const extraBackups = await listBackups(extraRoot);
  assert.equal(extraBackups.length, 1);
  assert.ok((await readFile(join(extraRoot, extraBackups[0]), 'utf8')).includes('- extra base'));

  // A new file is always created inside the workspace root, not the configured root.
  const created = await learnCommit(harness, agent, { rule: 'new file rule', path: 'new-rule.md' });
  assert.match(created, /^Committed to /u);
  assert.ok((await readFile(join(workspaceDir, 'new-rule.md'), 'utf8')).includes('- new file rule'));
  assert.equal((await readdir(extraRoot)).includes('new-rule.md'), false);

  // Traversal still cannot escape from the extra root or the workspace.
  await assert.rejects(() => learnCommit(harness, agent, { rule: 'escape', path: '..\\escape.md' }), /\.\./u);
});

test('/learn honors DSH_AGY_LEARN_ROOTS and rejects unusable roots/workspace configuration', async (t) => {
  const dir = await makeTemp(t);
  const workspaceDir = join(dir, 'workspace');
  const envRoot = join(dir, 'env-root');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(envRoot, { recursive: true });
  await writeFile(join(envRoot, 'env-rules.md'), '# Env rules\n', 'utf8');

  const previous = process.env.DSH_AGY_LEARN_ROOTS;
  process.env.DSH_AGY_LEARN_ROOTS = envRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_AGY_LEARN_ROOTS;
    else process.env.DSH_AGY_LEARN_ROOTS = previous;
  });
  const harness = createHarness({ workspaceDir });
  harness.register();
  harness.ensureTools(harness.makeAgent('root-env'));
  const result = await learnCommit(harness, harness.makeAgent('root-env'), { rule: 'from env root', path: 'env-rules.md' });
  assert.match(result, /^Committed to /u);
  assert.ok((await readFile(join(envRoot, 'env-rules.md'), 'utf8')).includes('- from env root'));

  // Invalid learnRoots configuration fails with a clear error instead of silently falling back.
  const badHarness = createHarness({ workspaceDir, learnRoots: 42 });
  badHarness.register();
  badHarness.ensureTools(badHarness.makeAgent('root-bad'));
  await assert.rejects(
    () => learnCommit(badHarness, badHarness.makeAgent('root-bad'), { rule: 'x' }),
    /learnRoots must be a directory path or an array/u,
  );

  // A configured root that does not exist is reported.
  const missingHarness = createHarness({ workspaceDir, learnRoots: join(dir, 'does-not-exist') });
  missingHarness.register();
  missingHarness.ensureTools(missingHarness.makeAgent('root-missing'));
  await assert.rejects(
    () => learnCommit(missingHarness, missingHarness.makeAgent('root-missing'), { rule: 'x' }),
    /configured learn root .*not accessible/u,
  );

  // Without a workspace root the commit is refused (never falls back to process.cwd()).
  const noWd = createHarness({ omitWorkingDirectory: true });
  noWd.register();
  noWd.ensureTools(noWd.makeAgent('root-nowd'));
  await assert.rejects(
    () => learnCommit(noWd, noWd.makeAgent('root-nowd'), { rule: 'x' }),
    /cannot determine a workspace root/u,
  );
});

test('/learn propose/list/help/unknown actions behave without writing', async (t) => {
  const { workspaceDir, harness } = await setupLearn(t);
  const agent = harness.makeAgent('root-learn');

  const help = await harness.toolCall('learn', { action: 'help' }, agent);
  assert.equal(help, LEARN_HELP);

  const proposed = await harness.toolCall('learn', { action: 'propose', rule: 'Prefer explicit errors', target: 'skill', path: '.agents/skills/demo/SKILL.md', section: '## Style' }, agent);
  assert.match(proposed, /^Proposed \(skill -> \.agents\/skills\/demo\/SKILL\.md\):/u);
  assert.ok(proposed.includes('Prefer explicit errors'));
  let list = await harness.toolCall('learn', { action: 'list' }, agent);
  assert.match(list, /\[skill\] Prefer explicit errors/u);
  assert.ok(!list.includes('committed'));
  assert.deepEqual(await readdir(workspaceDir), [], 'propose must not write files');

  const committed = await learnCommit(harness, agent, { rule: 'Prefer explicit errors', target: 'skill', path: '.agents/skills/demo/SKILL.md', section: '## Style' });
  assert.match(committed, /^Committed to /u);
  list = await harness.toolCall('learn', { action: 'list' }, agent);
  assert.match(list, /\[skill committed\] Prefer explicit errors/u);

  await assert.rejects(
    () => harness.toolCall('learn', { action: 'commit', rule: 'x', target: 'skill' }, agent),
    /target "skill" requires `path`/u,
  );
  await assert.rejects(
    () => harness.toolCall('learn', { action: 'commit', rule: 'x', target: 'none' }, agent),
    /target "none" is record-only; nothing was written/u,
  );
  await assert.rejects(
    () => harness.toolCall('learn', { action: 'propose', rule: 'x', target: 'bogus' }, agent),
    /unknown target "bogus"/u,
  );
  await assert.rejects(
    () => harness.toolCall('learn', { action: 'explode' }, agent),
    /unknown action "explode"\. Valid actions: propose, commit, list, help/u,
  );
  await assert.rejects(
    () => harness.toolCall('learn', { action: 'commit' }, agent),
    /learn commit failed: .*non-empty/u,
  );
  await assert.rejects(
    () => harness.toolCall('learn', {}, agent),
    /learn failed: unknown action "\(missing\)"/u,
  );

  // Another root starts with an empty proposal list.
  const other = harness.makeAgent('other-root');
  const otherList = await harness.toolCall('learn', { action: 'list' }, other);
  assert.equal(otherList, '(none)');
});

// ===========================================================================
// 4. /run-workflow: validation, concurrency, failures, isolation, cancel, timers
// ===========================================================================

test('/run-workflow help, validation errors and unknown actions are clear and never start children', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agent = harness.makeAgent('wf-user');
  harness.ensureTools(agent);

  const help = await harness.toolCall('run_workflow', { action: 'help' }, agent);
  assert.equal(help, WORKFLOW_HELP);
  assert.match(help, /concurrency/u);
  assert.match(help, /status/u);
  assert.match(help, /cancel/u);
  assert.equal(await harness.toolCall('run_workflow', { action: 'status' }, agent), '(no batch running)');
  assert.equal(await harness.toolCall('run_workflow', { action: 'cancel' }, agent), '(no batch running)');

  const badStarts = [
    [{}, /`brief` is required/u],
    [{ brief: '   ', items: ['a'] }, /`brief` is required/u],
    [{ brief: 'b', items: [] }, /at least one item/u],
    [{ brief: 'b' }, /`items` is required/u],
    [{ brief: 'b', items: 'not-an-array' }, /`items` is required/u],
    [{ brief: 'b', items: ['ok', '   '] }, /items\[1\] is empty/u],
    [{ brief: 'b', items: ['ok', 7] }, /items\[1\] must be a string/u],
    [{ brief: 'b', items: ['a'.repeat(4001)] }, /items\[0\] is too long/u],
    [{ brief: 'x'.repeat(8001), items: ['a'] }, /`brief` is too long/u],
    [{ brief: 'b', items: Array.from({ length: 33 }, (_, index) => `i${index}`) }, /too many items \(33; limit 32\)/u],
    [{ brief: 'b', items: ['a'], concurrency: 0 }, /`concurrency` must be an integer between 1 and 8/u],
    [{ brief: 'b', items: ['a'], concurrency: 9 }, /`concurrency` must be an integer between 1 and 8/u],
    [{ brief: 'b', items: ['a'], concurrency: 1.5 }, /`concurrency` must be an integer between 1 and 8/u],
    [{ brief: 'b', items: ['a'], timeoutMs: 10 }, /`timeoutMs` must be an integer between 50 and 1800000/u],
    [{ brief: 'b', items: ['a'], timeoutMs: 1_800_001 }, /`timeoutMs` must be an integer between 50 and 1800000/u],
    [{ brief: 'b', items: ['a'], model: 12 }, /`model` must be a string/u],
    [{ brief: 'b', items: ['a'], name: 12 }, /`name` must be a string/u],
  ];
  for (const [args, pattern] of badStarts) {
    await assert.rejects(
      () => harness.toolCall('run_workflow', { action: 'start', ...args }, agent),
      (error) => {
        assert.match(error.message, /run_workflow start failed/u);
        assert.match(error.message, pattern);
        return true;
      },
      `invalid start args must be rejected: ${JSON.stringify(args).slice(0, 160)}`,
    );
  }
  await assert.rejects(
    () => harness.toolCall('run_workflow', { action: 'launch', items: ['a'] }, agent),
    /unknown action "launch"\. Valid actions: start, status, cancel, help/u,
  );
  await assert.rejects(
    () => harness.toolCall('run_workflow', {}, agent),
    /unknown action "\(missing\)"/u,
  );
  await assert.rejects(
    () => harness.toolCall('run_workflow', { action: 'start', brief: 'b', items: ['a'], wait: true }, undefined),
    /live agent\/session context is required/u,
  );

  // An already-aborted tool call must not launch anything.
  const aborted = new AbortController();
  aborted.abort();
  const workflowSpec = harness.tools.get('run_workflow');
  await assert.rejects(
    () => workflowSpec.execute({ action: 'start', brief: 'b', items: ['a'] }, { agent, signal: aborted.signal }),
    /already aborted; nothing was started/u,
  );

  assert.equal(harness.spawned.length, 0, 'rejected start requests must not spawn children');
  assert.equal(await harness.toolCall('run_workflow', { action: 'status' }, agent), '(no batch running)');
});

test('/run-workflow runs with the configured concurrency cap and returns per-item results, failures and a summary', async (t) => {
  const dir = await makeTemp(t);
  const active = new Set();
  const disposed = [];
  let peak = 0;
  const startedItems = [];
  let seq = 0;

  const startActivation = async (spec, harness) => {
    seq += 1;
    const thisSeq = seq;
    const childId = `auto-child-${thisSeq}`;
    const text = spec.prompt.map((block) => block.text).join('\n');
    const item = text.slice(text.indexOf('\n\nItem:\n') + '\n\nItem:\n'.length).trim();
    startedItems.push({ childId, item, label: spec.label, signal: spec.signal });
    active.add(childId);
    peak = Math.max(peak, active.size);
    const { promise, resolve: resolveResult, reject: rejectResult } = Promise.withResolvers();
    const finish = () => { active.delete(childId); };
    const timer = setTimeout(() => {
      finish();
      if (item.includes('FAIL')) resolveResult({ stopReason: 'error', diagnostic: 'simulated failure' });
      else if (item.includes('REFUSE')) resolveResult({ stopReason: 'refusal', lastAssistantMessage: 'not now' });
      else if (item.includes('MAX')) resolveResult({ stopReason: 'max-tokens' });
      else if (item.includes('NOSIGNAL')) resolveResult({ stopReason: 'completed', output: 'ok-<script>' });
      else if (item.includes('REJECT')) rejectResult(new Error('child crashed'));
      else if (item.includes('VOID')) resolveResult(undefined);
      else if (item.includes('OK')) resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: `done:${item}` }] });
      else resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: `done:${item}` }] });
    }, item.includes('SLOW') ? 40 : 10 + (thisSeq % 3) * 4);
    if (typeof timer.unref === 'function') timer.unref();
    return {
      childId,
      id: childId,
      result: promise,
      dispose: async () => {
        clearTimeout(timer);
        finish();
        disposed.push(childId);
      },
    };
  };

  const harness = createHarness({ workspaceDir: dir, startActivation, workflowConcurrency: 2 });
  harness.register();
  const agent = harness.makeAgent('root-auto');
  harness.ensureTools(agent);

  const items = ['OK-alpha', 'OK-beta', 'FAIL-gamma', 'REFUSE-delta', 'REJECT-epsilon', 'VOID-zeta', 'OK-eta', 'OK-slow-theta'];
  const result = await harness.toolCall('run_workflow', {
    action: 'start',
    brief: 'Process each item independently.',
    items,
    concurrency: 2,
    timeoutMs: 5000,
    wait: true,
  }, agent);

  assert.match(result, /^Workflow wf-1 completed with failures: 8 slices — 4 done, 4 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  // Peak concurrency is bounded by 2, and real parallelism was used.
  assert.equal(peak, 2, 'two workers should overlap without exceeding the cap');
  assert.equal(startedItems.length, 8);
  assert.equal(active.size, 0, 'no slice should still be running after completion');
  for (let index = 0; index < startedItems.length; index += 1) {
    const started = startedItems[index];
    assert.ok(started.signal instanceof AbortSignal, 'a signal must be passed to spawnChild');
    assert.ok(started.signal.aborted === false || started.signal.aborted === true);
  }
  // Every item has its own line with its own state and result/error.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    assert.ok(result.includes(`@slice-${index + 1} `), `missing line for slice-${index + 1}`);
    assert.ok(result.includes(`] ${item} -> `), `missing item echo for ${item}`);
  }
  assert.ok(result.includes('@slice-1 [done] OK-alpha -> done:OK-alpha'));
  assert.ok(result.includes('@slice-2 [done] OK-beta -> done:OK-beta'));
  assert.match(result, /@slice-3 \[failed\] FAIL-gamma -> child did not complete \(stopReason "error"\): simulated failure/u);
  assert.match(result, /@slice-4 \[failed\] REFUSE-delta -> child did not complete \(stopReason "refusal"\)/u);
  assert.match(result, /@slice-5 \[failed\] REJECT-epsilon -> child result failed: child crashed/u);
  assert.match(result, /@slice-6 \[failed\] VOID-zeta -> child returned no result object/u);
  assert.match(result, /@slice-7 \[done\] OK-eta -> done:OK-eta/u);
  assert.match(result, /@slice-8 \[done\] OK-slow-theta -> done:OK-slow-theta/u);
  assert.ok(!/^Workflow wf-1 completed:/u.test(result), 'a batch with failures must not be reported as fully completed');

  // Status returns the same persisted record and remains available after completion.
  const status = await harness.toolCall('run_workflow', { action: 'status' }, agent);
  assert.equal(status, result);
  assert.equal(await harness.toolCall('run_workflow', { action: 'cancel' }, agent), 'Workflow wf-1 already finished (completed with failures); nothing to cancel.');

  // Every activation was disposed of; nothing is left behind.
  for (const started of startedItems) assert.ok(disposed.includes(started.childId), `activation for ${started.childId} was not disposed`);
  assert.equal(peak <= 2, true);
});

test('/run-workflow marks a slice failed for non-completed stop reasons, unknown without a completion handle, and timeout clears its timer', async (t) => {
  const dir = await makeTemp(t);
  const disposed = [];
  let seq = 0;
  const timers = new Map();
  const startActivation = async (spec) => {
    seq += 1;
    const childId = `special-${seq}`;
    const text = spec.prompt.map((block) => block.text).join('\n');
    const item = text.slice(text.indexOf('\n\nItem:\n') + '\n\nItem:\n'.length).trim();
    if (item === 'MAX') {
      return { childId, result: Promise.resolve({ stopReason: 'max-tokens', output: 'partial text' }), dispose: async () => { disposed.push(childId); } };
    }
    if (item === 'NOSIGNAL') {
      return { childId, result: Promise.resolve({ output: 'text without stopReason' }), dispose: async () => { disposed.push(childId); } };
    }
    if (item === 'GHOST') {
      return { childId, dispose: async () => { disposed.push(childId); } };
    }
    if (item === 'HANG') {
      const { promise } = Promise.withResolvers();
      const timer = setTimeout(() => {}, 30000);
      timers.set(childId, timer);
      return {
        childId,
        result: promise,
        dispose: async () => {
          disposed.push(childId);
          clearTimeout(timers.get(childId));
          timers.delete(childId);
        },
      };
    }
    return { childId, result: Promise.resolve({ stopReason: 'completed', output: 'ok' }), dispose: async () => { disposed.push(childId); } };
  };
  const harness = createHarness({ workspaceDir: dir, startActivation });
  harness.register();
  const agent = harness.makeAgent('root-special');
  harness.ensureTools(agent);

  const result = await harness.toolCall('run_workflow', {
    action: 'start',
    brief: 'special outcomes',
    items: ['MAX', 'NOSIGNAL', 'GHOST', 'HANG', 'OK'],
    concurrency: 5,
    timeoutMs: 60,
    wait: true,
  }, agent);

  assert.match(result, /^Workflow wf-1 completed with failures: 5 slices — 1 done, 2 failed, 1 timed out, 0 cancelled, 1 unknown\./u);
  assert.match(result, /@slice-1 \[failed\] MAX -> child did not complete \(stopReason "max-tokens"\)/u);
  assert.match(result, /@slice-2 \[failed\] NOSIGNAL -> child result did not include a stopReason; outcome cannot be verified/u);
  assert.match(result, /@slice-3 \[unknown\] GHOST -> host returned no completion handle; the slice was dispatched but its outcome cannot be verified/u);
  assert.match(result, /@slice-4 \[timeout\] HANG -> timed out after 60ms/u);
  assert.match(result, /@slice-5 \[done\] OK -> ok/u);
  // Partial text from a non-completed child is not exposed as a successful result.
  assert.ok(!result.includes('partial text'));
  // Timed-out and normally completed activations were all disposed of, and the HANG timer was cleared.
  for (let index = 1; index <= 5; index += 1) assert.ok(disposed.includes(`special-${index}`), `special-${index} not disposed`);
  assert.equal(timers.size, 0, 'timeout path must dispose the activation and clear its timer');
});

test('/run-workflow status is isolated per root, and cancel interrupts the right batch', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agentA = harness.makeAgent('root-A');
  const agentB = harness.makeAgent('root-B');
  harness.ensureTools(agentA);

  const startA = await harness.toolCall('run_workflow', { action: 'start', brief: 'A work', items: ['a1', 'a2', 'a3'], concurrency: 1 }, agentA);
  assert.match(startA, /^Queued 3 slices in workflow wf-1 \(concurrency 1, per-slice timeout 600000ms\): @slice-1, @slice-2, @slice-3\./u);
  assert.match(startA, /Poll with run_workflow\{action:"status"\}/u);
  await waitFor(() => harness.spawned.length === 1, { message: 'first A child to be spawned' });
  assert.equal(harness.spawned[0].childId, 'mock-child-1');
  assert.ok(harness.spawned[0].spec.prompt[0].text.includes('a1'));
  assert.equal(harness.spawned[0].spec.label, 'slice-1 (1/3)');

  let statusA = await harness.toolCall('run_workflow', { action: 'status' }, agentA);
  assert.match(statusA, /^Workflow wf-1 running: 0\/3 done, 1 working, 2 queued, 0 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  assert.match(statusA, /@slice-1 \[working\] a1$/mu);
  assert.match(statusA, /@slice-2 \[queued\] a2$/mu);
  assert.match(statusA, /@slice-3 \[queued\] a3$/mu);

  // Root B has no batch yet despite A running, and the /learn proposals are separate.
  assert.equal(await harness.toolCall('run_workflow', { action: 'status' }, agentB), '(no batch running)');

  const startB = await harness.toolCall('run_workflow', { action: 'start', brief: 'B work', items: ['b1'], concurrency: 1 }, agentB);
  assert.match(startB, /^Queued 1 slice in workflow wf-2 /u);
  await waitFor(() => harness.spawned.length === 2, { message: 'B child to be spawned' });
  assert.equal(harness.spawned[1].childId, 'mock-child-2');
  assert.ok(harness.spawned[1].spec.prompt[0].text.includes('b1'));

  let statusB = await harness.toolCall('run_workflow', { action: 'status' }, agentB);
  assert.match(statusB, /^Workflow wf-2 running: 0\/1 done, 1 working, 0 queued/u);
  assert.ok(!statusB.includes('a1') && !statusB.includes('wf-1'));
  statusA = await harness.toolCall('run_workflow', { action: 'status' }, agentA);
  assert.match(statusA, /^Workflow wf-1 running: 0\/3 done, 1 working, 2 queued/u, 'starting B must not touch A');
  assert.ok(!statusA.includes('b1'));

  // B completes; A stays running and unaffected.
  harness.spawned[1].resolve({ stopReason: 'completed', output: 'bee done' });
  const waitStatusB = async () => {
    let latest = '';
    for (let attempt = 0; attempt < 200; attempt += 1) {
      latest = await harness.toolCall('run_workflow', { action: 'status' }, agentB);
      if (/^Workflow wf-2 completed:/u.test(latest)) return latest;
      await delay(2);
    }
    return latest;
  };
  statusB = await waitStatusB();
  assert.match(statusB, /^Workflow wf-2 completed: 1 slice — 1 done, 0 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  assert.match(statusB, /@slice-1 \[done\] b1 -> bee done/u);
  statusA = await harness.toolCall('run_workflow', { action: 'status' }, agentA);
  assert.match(statusA, /^Workflow wf-1 running:/u);

  // Cancel A: the working child is interrupted, queued slices are cancelled, no new child starts.
  const cancelled = await harness.toolCall('run_workflow', { action: 'cancel' }, agentA);
  assert.match(cancelled, /^Cancellation requested for workflow wf-1\./u);
  assert.match(cancelled, /^Workflow wf-1 cancelled: 3 slices — 0 done, 0 failed, 0 timed out, 3 cancelled, 0 unknown\. \(cancelled by user\)/mu);
  assert.match(cancelled, /@slice-1 \[cancelled\] a1 -> cancelled by user/u);
  assert.match(cancelled, /@slice-2 \[cancelled\] a2 -> cancelled by user/u);
  assert.match(cancelled, /@slice-3 \[cancelled\] a3 -> cancelled by user/u);
  assert.equal(harness.spawned.length, 2, 'queued slices must not be spawned after cancellation');
  assert.deepEqual(harness.interrupted, ['mock-child-1']);
  await waitFor(() => harness.disposed.includes('mock-child-1'), { message: 'cancelled child activation disposal' });
  const statusAAfter = await harness.toolCall('run_workflow', { action: 'status' }, agentA);
  assert.match(statusAAfter, /^Workflow wf-1 cancelled: 3 slices — 0 done, 0 failed, 0 timed out, 3 cancelled, 0 unknown\. \(cancelled by user\)/u);
  assert.ok(!statusAAfter.includes('Cancellation requested'));

  // B's finished status was not disturbed by cancelling A.
  const statusBAfter = await harness.toolCall('run_workflow', { action: 'status' }, agentB);
  assert.match(statusBAfter, /^Workflow wf-2 completed: 1 slice — 1 done/u);
  assert.equal(await harness.toolCall('run_workflow', { action: 'cancel' }, agentA), 'Workflow wf-1 already finished (cancelled); nothing to cancel.');
});

test('/run-workflow supersedes an unfinished batch on a new start and ignores stale results from the old batch', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agent = harness.makeAgent('root-supersede');
  harness.ensureTools(agent);

  const first = await harness.toolCall('run_workflow', { action: 'start', brief: 'old work', items: ['old-1', 'old-2'], concurrency: 2 }, agent);
  assert.match(first, /^Queued 2 slices in workflow wf-1 /u);
  await waitFor(() => harness.spawned.length === 2, { message: 'two old children' });
  const [old1, old2] = harness.spawned;
  assert.ok(old1.spec.prompt[0].text.includes('old-1'));
  assert.ok(old2.spec.prompt[0].text.includes('old-2'));

  const second = await harness.toolCall('run_workflow', { action: 'start', brief: 'new work', items: ['new-1'], concurrency: 1 }, agent);
  assert.match(second, /^Superseded workflow wf-1\.\nQueued 1 slice in workflow wf-2 /u);
  await waitFor(() => harness.spawned.length === 3, { message: 'new child' });
  const fresh = harness.spawned[2];
  assert.ok(fresh.spec.prompt[0].text.includes('new-1'));
  assert.deepEqual(harness.interrupted.sort(), ['mock-child-1', 'mock-child-2']);
  await waitFor(() => harness.disposed.includes('mock-child-1') && harness.disposed.includes('mock-child-2'), { message: 'old activations disposed' });

  // Late results from the superseded children arrive after cancellation; they must not leak into status.
  old1.resolve({ stopReason: 'completed', output: 'STALE OLD RESULT ONE' });
  old2.reject(new Error('late old failure'));
  await delay(10);
  const midStatus = await harness.toolCall('run_workflow', { action: 'status' }, agent);
  assert.match(midStatus, /^Workflow wf-2 running: 0\/1 done/u);
  assert.ok(!midStatus.includes('STALE OLD RESULT ONE'));
  assert.ok(!midStatus.includes('old-1'));

  fresh.resolve({ stopReason: 'completed', output: 'fresh result' });
  let finalStatus = '';
  for (let attempt = 0; attempt < 200; attempt += 1) {
    finalStatus = await harness.toolCall('run_workflow', { action: 'status' }, agent);
    if (/^Workflow wf-2 completed:/u.test(finalStatus)) break;
    await delay(2);
  }
  assert.match(finalStatus, /^Workflow wf-2 completed: 1 slice — 1 done, 0 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  assert.match(finalStatus, /@slice-1 \[done\] new-1 -> fresh result/u);
  assert.ok(!finalStatus.includes('STALE OLD'));
  assert.ok(!finalStatus.includes('old-1'));
  assert.ok(!finalStatus.includes('wf-1'));
});

test('/run-workflow serializes concurrent start requests so the last one wins and the earlier one is cancelled', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agent = harness.makeAgent('root-race');
  harness.ensureTools(agent);

  const [first, second] = await Promise.all([
    harness.toolCall('run_workflow', { action: 'start', brief: 'first', items: ['first-item'], concurrency: 1 }, agent),
    harness.toolCall('run_workflow', { action: 'start', brief: 'second', items: ['second-item'], concurrency: 1 }, agent),
  ]);
  // One start is processed first without a supersede note; the other supersedes it.
  assert.match(first, /^Queued 1 slice in workflow wf-1 /u);
  assert.match(second, /^Superseded workflow wf-1\.\nQueued 1 slice in workflow wf-2 /u);
  await waitFor(() => harness.spawned.length === 2, { message: 'both start calls to spawn' });
  assert.ok(harness.spawned[0].spec.prompt[0].text.includes('first-item'));
  assert.ok(harness.spawned[1].spec.prompt[0].text.includes('second-item'));
  await waitFor(() => harness.disposed.includes(harness.spawned[0].childId), { message: 'first child disposed after supersede' });
  assert.deepEqual(harness.interrupted, [harness.spawned[0].childId]);

  // The first child resolving late must not show up in the surviving status.
  harness.spawned[0].resolve({ stopReason: 'completed', output: 'late first result' });
  await delay(10);
  let status = await harness.toolCall('run_workflow', { action: 'status' }, agent);
  assert.match(status, /^Workflow wf-2 running: 0\/1 done/u);
  assert.ok(!status.includes('late first result'));
  assert.ok(!status.includes('first-item'));

  harness.spawned[1].resolve({ stopReason: 'completed', output: 'second result' });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    status = await harness.toolCall('run_workflow', { action: 'status' }, agent);
    if (/^Workflow wf-2 completed:/u.test(status)) break;
    await delay(2);
  }
  assert.match(status, /^Workflow wf-2 completed: 1 slice — 1 done/u);
  assert.match(status, /@slice-1 \[done\] second-item -> second result/u);
});

test('/run-workflow spawn failures are reported per slice and do not reject the whole batch', async (t) => {
  const dir = await makeTemp(t);
  const disposed = [];
  let seq = 0;
  const startActivation = async (spec) => {
    seq += 1;
    const id = `sp-${seq}`;
    const text = spec.prompt.map((block) => block.text).join('\n');
    const item = text.slice(text.indexOf('\n\nItem:\n') + '\n\nItem:\n'.length).trim();
    if (item.startsWith('BOOM')) throw new Error('subagent capacity exhausted');
    if (item.startsWith('BADID')) return { result: Promise.resolve({ stopReason: 'completed', output: 'x' }) };
    return {
      childId: id,
      result: Promise.resolve({ stopReason: 'completed', output: `ok:${item}` }),
      dispose: async () => { disposed.push(id); },
    };
  };
  const harness = createHarness({ workspaceDir: dir, startActivation });
  harness.register();
  const agent = harness.makeAgent('root-spawnfail');
  harness.ensureTools(agent);

  const result = await harness.toolCall('run_workflow', {
    action: 'start',
    brief: 'some spawns fail',
    items: ['BOOM-one', 'OK-two', 'BADID-three'],
    concurrency: 2,
    wait: true,
  }, agent);

  assert.match(result, /^Workflow wf-1 completed with failures: 3 slices — 1 done, 2 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  assert.match(result, /@slice-1 \[failed\] BOOM-one -> subagent capacity exhausted/u);
  assert.match(result, /@slice-2 \[done\] OK-two -> ok:OK-two/u);
  assert.match(result, /@slice-3 \[failed\] BADID-three -> spawnChild returned no child id; the slice was not started/u);
  assert.ok(disposed.includes('sp-2'), 'the successful activation should still be disposed of');
});

test('/run-workflow uses the subagent/end event fallback when available and removes its listener afterwards', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({
    workspaceDir: dir,
    withEvents: true,
    startActivation: async (spec) => {
      const text = spec.prompt[0].text;
      const item = text.slice(text.indexOf('\n\nItem:\n') + '\n\nItem:\n'.length).trim();
      return { childId: `evt-${item}`, dispose: async () => {} };
    },
  });
  harness.register();
  const agent = harness.makeAgent('root-events');
  harness.ensureTools(agent);

  const start = await harness.toolCall('run_workflow', { action: 'start', brief: 'event based', items: ['e1', 'e2'], concurrency: 2 }, agent);
  assert.match(start, /^Queued 2 slices in workflow wf-1 /u);
  await waitFor(() => harness.spawned.length === 2, { message: 'event children to spawn' });
  await waitFor(() => harness.listenerCount() === 2, { message: 'event listeners to attach' });

  // A completion event for a different child id is ignored.
  harness.emit('subagent/end', { id: 'someone-else', stopReason: 'completed', output: 'not mine' });
  let status = await harness.toolCall('run_workflow', { action: 'status' }, agent);
  assert.match(status, /^Workflow wf-1 running: 0\/2 done/u);
  assert.ok(!status.includes('not mine'));

  harness.emit('subagent/end', { id: 'evt-e1', stopReason: 'completed', output: 'event result one' });
  harness.emit('subagent/end', { id: 'evt-e2', stopReason: 'max-tokens', output: 'event partial' });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    status = await harness.toolCall('run_workflow', { action: 'status' }, agent);
    if (/^Workflow wf-1 completed with failures:/u.test(status)) break;
    await delay(2);
  }
  assert.match(status, /^Workflow wf-1 completed with failures: 2 slices — 1 done, 1 failed, 0 timed out, 0 cancelled, 0 unknown\./u);
  assert.match(status, /@slice-1 \[done\] e1 -> event result one/u);
  assert.match(status, /@slice-2 \[failed\] e2 -> child did not complete \(stopReason "max-tokens"\)/u);
  assert.equal(harness.listenerCount(), 0, 'all subagent/end listeners must be removed after completion');
});

test('/run-workflow clears every per-slice timer when a batch completes (no lingering timers)', async (t) => {
  const dir = await makeTemp(t);
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  let seq = 0;
  const startActivation = async () => {
    seq += 1;
    return {
      childId: `timer-child-${seq}`,
      result: Promise.resolve({ stopReason: 'completed', output: 'ok' }),
      dispose: async () => {},
    };
  };
  const harness = createHarness({ workspaceDir: dir, startActivation });
  harness.register();
  const agent = harness.makeAgent('root-timers');
  harness.ensureTools(agent);

  globalThis.setTimeout = (fn, ms, ...args) => {
    const entry = {};
    const handle = originalSetTimeout(() => {
      pending.delete(entry);
      fn(...args);
    }, ms);
    entry.handle = handle;
    pending.set(entry, handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    for (const [entry, candidate] of pending) {
      if (candidate === handle) pending.delete(entry);
    }
    originalClearTimeout(handle);
  };

  try {
    const result = await harness.toolCall('run_workflow', {
      action: 'start',
      brief: 'timers',
      items: ['t1', 't2', 't3'],
      concurrency: 2,
      timeoutMs: 1000,
      wait: true,
    }, agent);
    assert.match(result, /^Workflow wf-1 completed: 3 slices — 3 done, 0 failed/u);
    assert.equal(pending.size, 0, 'workflow must clear all its timers after completion');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('/run-workflow dispose cancels active runs and unregisters prompt commands', async (t) => {
  const dir = await makeTemp(t);
  const harness = createHarness({ workspaceDir: dir });
  harness.register();
  const agent = harness.makeAgent('root-dispose');
  harness.ensureTools(agent);
  await harness.toolCall('run_workflow', { action: 'start', brief: 'long work', items: ['x1'], concurrency: 1 }, agent);
  await waitFor(() => harness.spawned.length === 1, { message: 'dispose-test child' });
  assert.ok(harness.commandStore.has('run-workflow'));

  const count = await harness.manager.dispose();
  assert.equal(count, 1);
  assert.deepEqual([...harness.commandStore.keys()], [], 'dispose should unregister prompt commands');
  await waitFor(() => harness.disposed.includes('mock-child-1'), { message: 'dispose should dispose the active child' });
  assert.deepEqual(harness.interrupted, ['mock-child-1']);
  assert.equal(harness.mountedFeatures.size, 0);
});
