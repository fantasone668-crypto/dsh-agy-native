// Tests for the rewritten AGY native board-route adapter.
// Covers: DSH 0.3.0-rc.2 Fetch route contract, method/status codes, read-only
// probe + atomic claim, snapshot integrity, ETag invalidation, allowed roots,
// frame security, and the preload bridge (source/origin/token checks, gating).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import {
  BASE_PATH,
  THEME_TOKEN_NAMES,
  boardFetchRouteSpecs,
  buildAgSnapshot,
  createBoardFetchHandler,
  readBoardSnapshot,
  registerBoardRoute,
  renderPreloadJs,
  resolveSwarmConversation,
} from '../src/board-route.js';

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex',
);
const ORIGIN = 'http://127.0.0.1:56917';

function makeWorld() {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-agy-board-'));
  const swarmRoot = join(tmp, 'swarm');
  const coordId = 'session-coord-001';
  const workerId = 'child-lexer-99';
  const dir = join(swarmRoot, coordId);
  mkdirSync(dir, { recursive: true });
  const wsDir = join(tmp, 'wt-lexer-1');
  mkdirSync(wsDir, { recursive: true });
  const outsideDir = join(tmp, 'outside');
  mkdirSync(outsideDir, { recursive: true });

  const shotPath = join(dir, 'shot1.png');
  writeFileSync(shotPath, PNG_1x1);
  const wsFile = join(wsDir, 'ws-shot.png');
  writeFileSync(wsFile, PNG_1x1);
  const outsideFile = join(outsideDir, 'secret.png');
  writeFileSync(outsideFile, PNG_1x1);
  const txtFile = join(dir, 'notes.txt');
  writeFileSync(txtFile, 'not an image');
  const outsideListedShot = outsideFile;
  // Raw (un-normalised) traversal / UNC / percent-encoded strings for security tests.
  const traversalPath = `${dir}/../../outside/secret.png`;
  const uncPath = '\\\\server\\share\\secret.png';
  const pctPath = `${dir}/%2e%2e/%2e%2e/outside/secret.png`;

  const view = {
    version: 1,
    as_of_seq: 4,
    headline: 'Rewrite in progress',
    attention: [
      {
        id: 'att-1', kind: 'risk', severity: 'high', title: 'Tokenizer risk', why: 'needs review',
        actions: [
          { type: 'file', label: 'Shot', target: shotPath },
          { type: 'file', label: 'Workspace shot', target: wsFile },
          { type: 'file', label: 'Outside', target: outsideFile },
          { type: 'file', label: 'Traversal', target: traversalPath },
          { type: 'file', label: 'UNC', target: uncPath },
          { type: 'file', label: 'Pct', target: pctPath },
          { type: 'file', label: 'Text', target: txtFile },
          { type: 'open_conv', label: 'Lexer', target: 'lexer-1' },
        ],
      },
    ],
    reel: {
      frames: [
        { path: shotPath }, { path: outsideListedShot }, { path: txtFile },
        { path: traversalPath }, { path: uncPath }, { path: pctPath },
      ],
    },
  };
  writeFileSync(join(dir, 'view.json'), JSON.stringify(view));

  const members = {
    title: 'Compiler Rewrite',
    seq: 3,
    enabled: true,
    openRequested: true,
    openRequestId: 7,
    members: {
      'lexer-1': {
        name: 'lexer-1', sessionId: workerId, conversation_id: workerId, role: 'worker', state: 'working',
        model: 'antigravity-pro', workspace_mode: 'share', workspace: wsDir, last_read_seq: 1,
        activity: 'reading tokenizer', channels: ['frontend'], transcriptMtime: 0,
      },
    },
    channels: [{ name: 'Frontend', topic: 'Frontend saved topic', created_by: 'coordinator', archived: false }],
  };
  writeFileSync(join(dir, 'members.json'), JSON.stringify(members, null, 2));

  const boardLines = [
    { seq: 1, time: '2026-01-01 10:00:00', agent: 'coordinator', control: { op: 'create', channel: 'frontend', topic: 'log topic' } },
    { seq: 2, time: '2026-01-01 10:00:01', agent: 'coordinator', text: '@lexer-1 please begin', channel: 'main' },
    { seq: 3, time: '2026-01-01 10:00:02', agent: 'coordinator', text: '@#frontend status? @coordinator', channel: 'frontend' },
    {
      seq: 4, time: '2026-01-01 10:00:03', agent: 'lexer-1', channel: 'frontend',
      text: `@coordinator [done] tokenizer green\nScreenshot: ${shotPath} | Tokenizer benchmark`,
    },
  ];
  writeFileSync(join(dir, 'board.jsonl'), boardLines.map((m) => JSON.stringify(m)).join('\n') + '\n');

  const writeMembers = (patch = {}) => {
    const cur = JSON.parse(readFileSync(join(dir, 'members.json'), 'utf8'));
    writeFileSync(join(dir, 'members.json'), JSON.stringify({ ...cur, ...patch }, null, 2));
  };

  return { tmp, swarmRoot, coordId, workerId, dir, wsDir, outsideDir, shotPath, wsFile, outsideFile, txtFile, outsideListedShot, traversalPath, uncPath, pctPath, members, view, writeMembers };
}

function makeCtx(world, extra = {}) {
  return {
    workingDirectory: { current: () => world.tmp, get: () => world.tmp },
    agents: { get: (id) => (id === world.workerId ? { status: 'running' } : { status: 'idle' }) },
    ...extra,
  };
}

async function json(res) {
  return JSON.parse(await res.text());
}

test('registerBoardRoute registers one exact DSH 0.3.0-rc.2 route per pathname', async () => {
  const w = makeWorld();
  try {
    const registered = new Map();
    const effectLabels = [];
    let effectCleanup = null;
    const ctx = {
      inject(deps, cb) {
        assert.deepEqual(deps, ['connection']);
        cb({
          connection: {
            fetch: {
              register(route) {
                // DSH assertFetchRoute rules (rpc-host.ts): exact path under /api, no empty/dot segments.
                assert.ok(route.path.startsWith('/api/'), `route path under /api: ${route.path}`);
                const endpoint = route.path.slice('/api/'.length);
                assert.ok(endpoint.length > 0);
                for (const seg of endpoint.split('/')) {
                  assert.ok(seg.length > 0 && seg !== '.' && seg !== '..', `bad segment in ${route.path}`);
                  assert.match(seg, /^[A-Za-z0-9_$.-]+$/);
                }
                assert.ok(Array.isArray(route.methods) && route.methods.length > 0, 'declares methods');
                for (const m of route.methods) assert.ok(['GET', 'HEAD', 'POST'].includes(m));
                assert.equal(route.requestBody, 'buffered');
                assert.equal(typeof route.fetch, 'function');
                if (registered.has(route.path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`);
                registered.set(route.path, route);
                return async () => { registered.delete(route.path); };
              },
            },
          },
          effect(fn, label) {
            effectLabels.push(label);
            effectCleanup = fn();
          },
        });
      },
    };

    assert.doesNotThrow(() => registerBoardRoute(ctx, w.swarmRoot));
    const specs = boardFetchRouteSpecs();
    assert.equal(specs.length, 14);
    assert.equal(registered.size, specs.length);
    assert.equal(effectLabels.length, 1);
    assert.equal(typeof effectCleanup, 'function');

    const paths = [...registered.keys()].sort();
    assert.deepEqual(paths, specs.map((s) => s.path).sort());
    assert.ok(paths.includes(`${BASE_PATH}/api/swarm`));
    assert.ok(paths.includes(`${BASE_PATH}/api/frame`));
    assert.ok(paths.includes(`${BASE_PATH}/api/open-claim`));

    // Route.fetch returns real Responses for panel paths.
    const ui = await registered.get(`${BASE_PATH}/ui`).fetch(new Request(`http://localhost${BASE_PATH}/ui`));
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type'), /text\/html/);
    assert.match(await ui.text(), /\/api\/agy-native-swarm\/preload\.js/);

    const preload = await registered.get(`${BASE_PATH}/preload.js`).fetch(new Request(`http://localhost${BASE_PATH}/preload.js`));
    assert.equal(preload.status, 200);
    assert.match(await preload.text(), /AGY_DSH_SYNC/);

    // The open-claim route is POST-only; a GET on it is rejected by the handler itself.
    const claimGet = await registered.get(`${BASE_PATH}/api/open-claim`).fetch(new Request(`http://localhost${BASE_PATH}/api/open-claim`));
    assert.equal(claimGet.status, 405);
    assert.equal(claimGet.headers.get('allow'), 'POST');

    // Disposal removes every route.
    await effectCleanup();
    assert.equal(registered.size, 0);
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('registerBoardRoute rolls back earlier registrations when a later register throws', () => {
  const w = makeWorld();
  try {
    const registered = new Map();
    let failAt = 5;
    let calls = 0;
    const ctx = {
      inject(deps, cb) {
        cb({
          connection: {
            fetch: {
              register(route) {
                calls += 1;
                if (calls === failAt) throw new Error('boom');
                registered.set(route.path, route);
                return async () => { registered.delete(route.path); };
              },
            },
          },
          effect(fn) { fn(); },
        });
      },
    };
    assert.throws(() => registerBoardRoute(ctx, w.swarmRoot), /boom/);
    assert.equal(registered.size, 0, 'all earlier routes were disposed');
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('registerBoardRoute is a no-op when the connection fetch service is absent', () => {
  const w = makeWorld();
  try {
    assert.doesNotThrow(() => registerBoardRoute({ inject: (deps, cb) => cb({ connection: {} }) }, w.swarmRoot));
    assert.doesNotThrow(() => registerBoardRoute({}, w.swarmRoot));
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('HTTP methods: 405 + Allow; JSON errors; unknown paths 404; non-panel passthrough', async () => {
  const w = makeWorld();
  try {
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot);
    const get = (path, method = 'GET') => handler(new Request(`http://localhost${path}`, { method }));

    const postSwarm = await get(`${BASE_PATH}/api/swarm?conversationId=${w.coordId}`, 'POST');
    assert.equal(postSwarm.status, 405);
    assert.equal(postSwarm.headers.get('allow'), 'GET');
    assert.equal((await json(postSwarm)).error, 'method_not_allowed');

    const getClaim = await get(`${BASE_PATH}/api/open-claim`, 'GET');
    assert.equal(getClaim.status, 405);
    assert.equal(getClaim.headers.get('allow'), 'POST');

    const unknown = await get(`${BASE_PATH}/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await json(unknown)).error, 'not_found');

    assert.equal(await handler(new Request('http://localhost/other')), undefined);
    assert.equal(await handler(new Request('http://localhost/api/agy-native-swarmx')), undefined);
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('probe GET is read-only, requires a sessionId, and reports the flag without clearing it', async () => {
  const w = makeWorld();
  try {
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot);
    const before = readFileSync(join(w.dir, 'members.json'));
    const r1 = await json(await handler(new Request(`http://localhost${BASE_PATH}?probe=1&sessionId=${w.coordId}`)));
    assert.equal(r1.openRequested, true);
    assert.deepEqual(r1.pending, [w.coordId]);
    assert.equal(r1.member, 'coordinator');
    assert.equal(r1.openRequestId, 7);
    const r2 = await json(await handler(new Request(`http://localhost${BASE_PATH}/probe?sessionId=${w.coordId}`)));
    assert.equal(r2.openRequested, true, 'second read still true: GET must not mutate');
    const after = readFileSync(join(w.dir, 'members.json'));
    assert.ok(before.equals(after), 'members.json bytes unchanged');
    assert.equal(JSON.parse(after.toString('utf8')).openRequested, true);

    // Worker session resolves to the same swarm, but as a worker.
    const rw = await json(await handler(new Request(`http://localhost${BASE_PATH}?probe=1&sessionId=${w.workerId}`)));
    assert.equal(rw.swarm, w.coordId);
    assert.equal(rw.member, 'lexer-1');
    assert.equal(rw.openRequested, true);

    const missing = await handler(new Request(`http://localhost${BASE_PATH}?probe=1`));
    assert.equal(missing.status, 400);
    assert.equal((await json(missing)).error, 'missing_conversation_id');

    const bad = await handler(new Request(`http://localhost${BASE_PATH}?probe=1&sessionId=..%2F..%2Fetc`));
    assert.equal(bad.status, 400);
    assert.equal((await json(bad)).error, 'invalid_conversation_id');

    // No unauthenticated global scan endpoint: the old bare ?probe=1 never returns pending swarms.
    const bare = await handler(new Request(`http://localhost${BASE_PATH}?probe=1&sessionId=`));
    assert.equal(bare.status, 400);
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('open-claim: concurrent claims are atomic, one wins; episodes & coordinator-only', async () => {
  const w = makeWorld();
  try {
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot);
    const claim = (conversationId) => handler(new Request(`http://localhost${BASE_PATH}/api/open-claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId }),
    }));

    const [a, b] = await Promise.all([claim(w.coordId), claim(w.coordId)]);
    const ja = await json(a);
    const jb = await json(b);
    const results = [ja, jb];
    assert.equal(results.filter((r) => r.claimed === true).length, 1, 'exactly one claim wins');
    assert.equal(results.filter((r) => r.reason === 'already_claimed').length, 1);
    assert.equal(ja.member, 'coordinator');
    // Disk untouched by claim.
    assert.equal(JSON.parse(readFileSync(join(w.dir, 'members.json'), 'utf8')).openRequested, true);

    // A third claim in the same episode loses.
    const jc = await json(await claim(w.coordId));
    assert.equal(jc.claimed, false);
    assert.equal(jc.reason, 'already_claimed');

    // Worker sessions may not claim.
    const jw = await json(await claim(w.workerId));
    assert.equal(jw.claimed, false);
    assert.equal(jw.reason, 'not_coordinator');

    // New explicit request episode (new openRequestId) can be claimed again.
    w.writeMembers({ openRequestId: 8 });
    const jd = await json(await claim(w.coordId));
    assert.equal(jd.claimed, true, 'new episode is claimable');

    // Flag cleared -> not_requested, and the episode resets.
    w.writeMembers({ openRequested: false });
    const je = await json(await claim(w.coordId));
    assert.equal(je.claimed, false);
    assert.equal(je.reason, 'not_requested');
    w.writeMembers({ openRequested: true, openRequestId: 8 });
    const jf = await json(await claim(w.coordId));
    assert.equal(jf.claimed, true, 'after clearing, the same id is a fresh episode');

    // Bad requests.
    const badBody = await handler(new Request(`http://localhost${BASE_PATH}/api/open-claim`, { method: 'POST', body: 'not json' }));
    assert.equal(badBody.status, 400);
    assert.equal((await json(badBody)).error, 'invalid_json');
    const missing = await json(await claim(''));
    assert.equal((await claim('')).status, 400);
    const invalid = await claim('../x');
    assert.equal(invalid.status, 400);
    assert.equal((await json(invalid)).error, 'invalid_conversation_id');
    assert.equal(missing.error, 'missing_conversation_id');

    const unknown = await json(await claim('session-unknown'));
    assert.equal(unknown.claimed, false);
    assert.equal(unknown.reason, 'no_swarm');
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('buildAgSnapshot: data integrity (head, coordinator, channels, mentions, edges, frames, narrator)', () => {
  const w = makeWorld();
  try {
    const snap = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w), now: 1_000_000 });

    // head = max seq, not the last line; saved.seq participates as a floor.
    assert.equal(snap.head, 4);
    w.writeMembers({ seq: 9 });
    assert.equal(buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) }).head, 9);
    w.writeMembers({ seq: 3 });

    // Torn trailing line does not regress head or crash.
    const boardPath = join(w.dir, 'board.jsonl');
    const good = readFileSync(boardPath, 'utf8');
    writeFileSync(boardPath, good + '{"seq": 99, "agent": "lexer-1", "text": "half');
    const torn = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    assert.equal(torn.head, 4);
    writeFileSync(boardPath, good);

    // Coordinator auto-added first; explicit last_read_seq 0 preserved; missing -> head.
    assert.equal(snap.members[0].name, 'coordinator');
    assert.equal(snap.members[0].role, 'coordinator');
    assert.equal(snap.members[0].conversation_id, w.coordId);
    assert.equal(snap.members[0].last_read_seq, 4);
    assert.equal(snap.members[0].unread, 0);

    const lexer = snap.members.find((m) => m.name === 'lexer-1');
    assert.equal(lexer.conversation_id, w.workerId);
    assert.equal(lexer.status, 'working');
    assert.equal(lexer.role, 'worker');
    assert.equal(lexer.last_read_seq, 1);
    assert.equal(lexer.unread, 3, 'visible unread: seq2 (main), seq3 (frontend), seq4 (own post)');
    assert.equal(lexer.activity, 'reading tokenizer');
    assert.deepEqual(lexer.channels, ['frontend']);
    assert.equal(lexer.posts, 1);
    assert.equal(lexer.lastPostSeq, 4);

    // Channel names normalized to lower-case and merged with log registry; saved topic wins.
    assert.equal(snap.channels.length, 1);
    assert.equal(snap.channels[0].name, 'frontend');
    assert.equal(snap.channels[0].topic, 'Frontend saved topic');

    // Mentions + channel addressing.
    const m2 = snap.messages.find((m) => m.seq === 2);
    assert.deepEqual(m2.mentions, ['lexer-1']);
    assert.equal(m2.all, false);
    const m3 = snap.messages.find((m) => m.seq === 3);
    assert.equal(m3.channel, 'frontend');
    assert.deepEqual(m3.channel_mentions, ['frontend']);
    assert.deepEqual(m3.via_channel, ['lexer-1']);
    const m4 = snap.messages.find((m) => m.seq === 4);
    assert.deepEqual(m4.mentions, ['coordinator']);
    assert.equal(m4.channel, 'frontend');
    assert.equal(snap.messages.find((m) => m.seq === 1).control.op, 'create');

    // Edges: coordinator -> lexer-1 (direct mention at seq2 + channel at seq3); lexer-1 -> coordinator.
    const c2l = snap.edges.find((e) => e.from === 'coordinator' && e.to === 'lexer-1');
    assert.ok(c2l);
    assert.equal(c2l.count, 2);
    assert.equal(c2l.direct, 2);
    assert.equal(c2l.viaAll, 0);
    const l2c = snap.edges.find((e) => e.from === 'lexer-1' && e.to === 'coordinator');
    assert.equal(l2c.count, 1);
    assert.equal(l2c.direct, 1);

    // Posted frames include the screenshot from the worker post.
    assert.equal(snap.frames.length, 1);
    assert.equal(snap.frames[0].path, w.shotPath);
    assert.equal(snap.frames[0].seq, 4);
    assert.equal(snap.frames[0].caption, 'Tokenizer benchmark');

    // allowedFiles: only in swarm dir or member workspace; never cwd/outside/traversal.
    const allowedKeys = Object.keys(snap.allowedFiles).sort();
    assert.deepEqual(allowedKeys, [w.shotPath, w.wsFile, w.txtFile].sort());
    assert.match(snap.allowedFiles[w.shotPath], /^file:\/\//);
    assert.equal(Object.hasOwn(snap.allowedFiles, w.outsideFile), false);

    // Raw + flags.
    assert.equal(snap.builtinOverview, true);
    assert.equal(snap.graphTab, true);
    assert.equal(snap.rawTab, true);
    assert.equal(typeof snap.raw.board, 'string');
    assert.equal(typeof snap.raw.members, 'string');
    assert.equal(typeof snap.raw.view, 'string');
    assert.match(snap.raw.board, /tokenizer green/);
    assert.equal(snap.title, 'Compiler Rewrite');
    assert.equal(snap.id, w.coordId);
    assert.deepEqual(snap.urlHosts, ['docs.google.com', 'github.com']);
    assert.equal(snap.narrator, null);
    assert.equal(snap.narratorState, 'absent');

    // Coordinator with explicit last_read_seq 0 must keep 0 (no || head regression).
    w.writeMembers({ members: { 'lexer-1': w.members.members['lexer-1'], coordinator: { last_read_seq: 0 } } });
    const zero = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    assert.equal(zero.members[0].last_read_seq, 0);

    // No channels at all (no registry, no saved channels) -> unread falls back to plain head - last.
    const w2 = makeWorld();
    try {
      const m = JSON.parse(readFileSync(join(w2.dir, 'members.json'), 'utf8'));
      m.channels = [];
      m.members['lexer-1'].channels = ['frontend'];
      writeFileSync(join(w2.dir, 'members.json'), JSON.stringify(m));
      writeFileSync(
        join(w2.dir, 'board.jsonl'),
        [
          { seq: 2, time: '2026-01-01 10:00:01', agent: 'coordinator', text: '@lexer-1 please begin', channel: 'main' },
          { seq: 3, time: '2026-01-01 10:00:02', agent: 'coordinator', text: 'status?', channel: 'main' },
          { seq: 4, time: '2026-01-01 10:00:03', agent: 'lexer-1', text: 'done', channel: 'main' },
        ].map((x) => JSON.stringify(x)).join('\n') + '\n',
      );
      const s2 = buildAgSnapshot(w2.dir, w2.coordId, { ctx: makeCtx(w2) });
      const lx = s2.members.find((x) => x.name === 'lexer-1');
      assert.equal(s2.head, 4);
      assert.equal(lx.unread, 3, 'head 4 - last_read_seq 1');
      assert.equal(lx.channels, undefined, 'channels omitted when registry is empty');
      assert.equal(s2.channels, undefined, 'no channel registry in snapshot');
      // Mentions still work without channels.
      assert.deepEqual(s2.messages[0].mentions, ['lexer-1']);
      assert.equal(s2.messages[0].channel, undefined, 'main channel omitted');
    } finally {
      rmSync(w2.tmp, { recursive: true, force: true });
    }

    // Narrator selection/state.
    const w3 = makeWorld();
    try {
      const m = JSON.parse(readFileSync(join(w3.dir, 'members.json'), 'utf8'));
      m.members['narrator'] = { name: 'narrator', role: 'narrator', conversation_id: 'child-narrator-1', state: 'working', model: 'm' };
      m.members['narrator-2'] = { name: 'narrator-2', role: 'narrator', conversation_id: 'child-narrator-2', state: 'killed', killed: true };
      writeFileSync(join(w3.dir, 'members.json'), JSON.stringify(m));
      const s3 = buildAgSnapshot(w3.dir, w3.coordId, { ctx: makeCtx(w3) });
      assert.equal(s3.narrator.name, 'narrator');
      // The fake agents service reports every non-worker session as idle -> waiting.
      assert.equal(s3.narratorState, 'waiting');
      assert.equal(s3.narrator.conversation_id, 'child-narrator-1');
      assert.equal(s3.members.find((x) => x.name === 'narrator').roleWorker, true);
      assert.equal(s3.members.find((x) => x.name === 'narrator').narrator, true);
      assert.equal(s3.edges.some((e) => e.to === 'narrator' || e.from === 'narrator'), false, 'role workers do not create edges');
    } finally {
      rmSync(w3.tmp, { recursive: true, force: true });
    }
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('readBoardSnapshot reports the directory basename as swarm id, not the worker sessionId', async () => {
  const w = makeWorld();
  try {
    const snap = await readBoardSnapshot(w.dir, w.workerId);
    assert.equal(snap.id, w.coordId);
    assert.equal(snap.swarm, true);
    assert.equal(snap.enabled, true);
    assert.equal(snap.sessionId, w.workerId);
    assert.equal(snap.members[0].conversation_id, w.coordId);
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('GET /api/swarm: 400s, 200 null for unknown, ETag/unchanged, stuck time invalidation', async () => {
  const w = makeWorld();
  try {
    let clock = 3_600_000; // 10:00 min mark
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot, { now: () => clock });
    const get = (q) => handler(new Request(`http://localhost${BASE_PATH}/api/swarm?${q}`));

    const missing = await get('');
    assert.equal(missing.status, 400);
    assert.equal((await json(missing)).error, 'missing_conversation_id');
    const invalid = await get('conversationId=bad%20id');
    assert.equal(invalid.status, 400);
    assert.equal((await json(invalid)).error, 'invalid_conversation_id');
    const unknown = await get('conversationId=session-does-not-exist');
    assert.equal(unknown.status, 200);
    const ju = await json(unknown);
    assert.deepEqual({ conversationId: ju.conversationId, swarm: ju.swarm, member: ju.member }, { conversationId: 'session-does-not-exist', swarm: null, member: null });

    // Make lexer-1 "working" with transcriptMtime = 0 (not stuck) first.
    const r1 = await json(await get(`conversationId=${w.coordId}`));
    assert.equal(r1.swarm, w.coordId);
    assert.equal(r1.member, 'coordinator');
    assert.equal(r1.head, 4);
    assert.ok(r1.etag);
    assert.equal(r1.unchanged, undefined);
    assert.equal(r1.systemAttention.some((x) => x.kind === 'stuck'), false);
    assert.ok(Array.isArray(r1.allowedFiles ? Object.keys(r1.allowedFiles) : []));

    const r2 = await json(await get(`conversationId=${w.coordId}&etag=${encodeURIComponent(r1.etag)}`));
    assert.equal(r2.unchanged, true);
    assert.equal(r2.etag, r1.etag);
    assert.equal(r2.members, undefined, 'unchanged response is small');

    // Worker session resolves to the same swarm snapshot + unseen.
    const rw = await json(await get(`conversationId=${w.workerId}`));
    assert.equal(rw.swarm, w.coordId);
    assert.equal(rw.member, 'lexer-1');
    // lexer-1 subscribes to #frontend and sees every channel in this board -> nothing unseen.
    assert.deepEqual(rw.unseen, []);

    // Time crosses the 10-minute stuck threshold with NO file change: ETag must change.
    const logFile = join(w.dir, 'stuck-transcript.log');
    writeFileSync(logFile, 'log');
    w.writeMembers({ members: { 'lexer-1': { ...w.members.members['lexer-1'], transcriptMtime: 1_000_000 } } });
    // First read after writing members: this resets the episode cache (new etag)
    clock = 1_000_000 + 9 * 60 * 1000;
    const before = await json(await get(`conversationId=${w.coordId}`));
    assert.equal(before.systemAttention.some((x) => x.kind === 'stuck'), false);
    // Now time advances past the threshold without any file write.
    clock = 1_000_000 + 11 * 60 * 1000;
    const after = await json(await get(`conversationId=${w.coordId}&etag=${encodeURIComponent(before.etag)}`));
    assert.notEqual(after.etag, before.etag, 'time-derived stuck state invalidates the ETag');
    assert.equal(after.unchanged, undefined);
    const stuck = after.systemAttention.find((x) => x.kind === 'stuck');
    assert.ok(stuck, 'stuck attention appears when time crosses the threshold');
    assert.equal(stuck.id, 'sys-lexer-1-stuck');
    assert.equal(stuck.member, 'lexer-1');
    const lex = after.members.find((m) => m.name === 'lexer-1');
    assert.equal(lex.activity, 'reading tokenizer');

    // Static-style check on snapshot: systemAttention sizes.
    const snap = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w), now: clock });
    assert.equal(snap.systemAttention.length, 1);

    // Failure attention path.
    w.writeMembers({ members: { 'lexer-1': { ...w.members.members['lexer-1'], failure: { kind: 'quota', text: 'limit hit' } } } });
    const failSnap = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w), now: clock });
    assert.equal(failSnap.systemAttention[0].kind, 'quota');
    assert.equal(failSnap.systemAttention[0].detail, 'limit hit');
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('cache invalidates on same-size rewrite with identical mtime (ctime/hash key)', () => {
  const w = makeWorld();
  try {
    const boardPath = join(w.dir, 'board.jsonl');
    const v1 = readFileSync(boardPath, 'utf8');
    const s1 = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    assert.match(s1.raw.board, /tokenizer green/);

    const fixed = new Date('2026-02-02T02:02:02Z');
    utimesSync(boardPath, fixed, fixed);
    const base = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    const before = statSync(boardPath);

    // Same byte length, different content, mtime forced back to the same value.
    const v2 = v1.replace('tokenizer green', 'tokenizer GR33N');
    assert.equal(Buffer.byteLength(v2), Buffer.byteLength(v1));
    writeFileSync(boardPath, v2);
    utimesSync(boardPath, fixed, fixed);
    const after = statSync(boardPath);
    assert.equal(Math.trunc(after.mtimeMs), Math.trunc(before.mtimeMs), 'mtime unchanged');
    assert.equal(after.size, before.size, 'size unchanged');

    const s2 = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    assert.match(s2.raw.board, /tokenizer GR33N/, 'fresh content seen despite identical mtime:size');
    assert.notEqual(s2.etag, base.etag);
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('oversized board is tail-windowed, flagged, and still yields a usable head', () => {
  const w = makeWorld();
  try {
    // 4 MiB + extra: write > MAX_BOARD_READ_BYTES of valid board lines.
    const boardPath = join(w.dir, 'board.jsonl');
    const pad = 'x'.repeat(900);
    const lines = [];
    let seq = 10;
    while (lines.join('\n').length < 4 * 1024 * 1024 + 200_000) {
      lines.push(JSON.stringify({ seq: seq++, agent: 'coordinator', text: pad }));
    }
    writeFileSync(boardPath, lines.join('\n') + '\n');
    const snap = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
    assert.equal(snap.boardTruncated, true);
    assert.equal(snap.head, seq - 1, 'last seq visible in the tail');
    assert.ok(snap.raw.board.length <= 256 * 1024 + 200);
    assert.equal(snap.rawTruncated.board, true);
    assert.ok(snap.raw.board.includes('truncated'));
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('/api/frame: listing, extension, allowed roots, symlink/junction, sizes, 304', async () => {
  const w = makeWorld();
  try {
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot);
    const frame = (path, extra = '') => handler(new Request(`http://localhost${BASE_PATH}/api/frame?conversationId=${encodeURIComponent(w.coordId)}&path=${encodeURIComponent(path)}${extra}`));

    // Valid posted frame.
    const ok = await frame(w.shotPath);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.match(ok.headers.get('cache-control'), /no-cache/);
    const etag = ok.headers.get('etag');
    assert.ok(etag);
    const body = Buffer.from(await ok.arrayBuffer());
    assert.ok(body.equals(PNG_1x1));

    const cached = await frame(w.shotPath, `&x=1`);
    assert.equal(cached.status, 200, 'query etag not required for frames');
    const notModified = await handler(new Request(`http://localhost${BASE_PATH}/api/frame?conversationId=${w.coordId}&path=${encodeURIComponent(w.shotPath)}`, { headers: { 'if-none-match': etag } }));
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('etag'), etag);

    // Listed (reel) but outside any allowed root -> 403.
    const forbidden = await frame(w.outsideFile);
    assert.equal(forbidden.status, 403);
    assert.equal((await json(forbidden)).error, 'forbidden');

    // Listed but wrong extension -> 415.
    const wrongType = await frame(w.txtFile);
    assert.equal(wrongType.status, 415);
    assert.equal((await json(wrongType)).error, 'unsupported_media_type');

    // Path with ".." segment -> 400 (even though listed in reel frames).
    const traversal = await frame(w.traversalPath);
    assert.equal(traversal.status, 400);
    assert.equal((await json(traversal)).error, 'bad_request');

    // UNC / device path -> 400.
    const unc = await frame(w.uncPath);
    assert.equal(unc.status, 400);
    assert.equal((await json(unc)).error, 'bad_request');

    // Percent-encoded traversal -> 400.
    const pct = await frame(w.pctPath);
    assert.equal(pct.status, 400);
    assert.equal((await json(pct)).error, 'bad_request');

    // Not listed -> 404 (even if it exists inside the swarm dir).
    writeFileSync(join(w.dir, 'unlisted.png'), PNG_1x1);
    const unlisted = await frame(join(w.dir, 'unlisted.png'));
    assert.equal(unlisted.status, 404);

    const missingConv = await handler(new Request(`http://localhost${BASE_PATH}/api/frame?path=${encodeURIComponent(w.shotPath)}`));
    assert.equal(missingConv.status, 400);
    assert.equal((await json(missingConv)).error, 'missing_conversation_id');
    const missingPath = await handler(new Request(`http://localhost${BASE_PATH}/api/frame?conversationId=${w.coordId}`));
    assert.equal(missingPath.status, 400);
    assert.equal((await json(missingPath)).error, 'missing_path');
    const badConv = await handler(new Request(`http://localhost${BASE_PATH}/api/frame?conversationId=..%2Fx&path=${encodeURIComponent(w.shotPath)}`));
    assert.equal(badConv.status, 400);

    // Junction / symlink escape: a link inside the allowed dir pointing outside must be rejected.
    const linkDir = join(w.dir, 'link-out');
    let linked = false;
    try {
      symlinkSync(w.outsideDir, linkDir, 'junction');
      linked = true;
    } catch {
      try {
        symlinkSync(w.outsideDir, linkDir, 'dir');
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (linked) {
      const linkedShot = join(linkDir, 'secret.png');
      // Add it to listed reel frames so the only barrier is canonical root checks.
      const m = JSON.parse(readFileSync(join(w.dir, 'members.json'), 'utf8'));
      writeFileSync(join(w.dir, 'view.json'), JSON.stringify({ ...w.view, reel: { frames: [...w.view.reel.frames, { path: linkedShot }] } }));
      const viaLink = await frame(linkedShot);
      assert.equal(viaLink.status, 403, 'symlink/junction escaping the root is forbidden');
      assert.equal((await json(viaLink)).error, 'forbidden');
      const snap = buildAgSnapshot(w.dir, w.coordId, { ctx: makeCtx(w) });
      assert.equal(Object.hasOwn(snap.allowedFiles, linkedShot), false);
    }

    // Oversized frame listed in reel -> 413.
    const big = join(w.dir, 'big.png');
    writeFileSync(big, Buffer.alloc(8 * 1024 * 1024 + 1, 0));
    writeFileSync(join(w.dir, 'view.json'), JSON.stringify({ ...w.view, reel: { frames: [...w.view.reel.frames, { path: big }] } }));
    const tooBig = await frame(big);
    assert.equal(tooBig.status, 413);
    assert.equal((await json(tooBig)).error, 'payload_too_large');
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('static assets and HTML: BASE prefixing, content types, ETag/304, error JSON', async () => {
  const w = makeWorld();
  try {
    const handler = createBoardFetchHandler(makeCtx(w), w.swarmRoot);
    const get = (path, headers = {}) => handler(new Request(`http://localhost${path}`, { headers }));

    const ui = await get(`${BASE_PATH}/ui`);
    assert.equal(ui.status, 200);
    assert.equal(ui.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ui.headers.get('cache-control'), 'no-cache');
    const html = await ui.text();
    for (const asset of ['preload.js', 'app.js', 'hive.js', 'gif.js', 'styles.css', 'hive.css']) {
      assert.ok(html.includes(`${BASE_PATH}/${asset}`), `HTML references BASE-prefixed ${asset}`);
    }
    assert.equal(html.includes('src="/app.js"'), false);
    const htmlEtag = ui.headers.get('etag');
    assert.ok(htmlEtag);
    const ui304 = await get(`${BASE_PATH}/ui`, { 'if-none-match': htmlEtag });
    assert.equal(ui304.status, 304);
    assert.equal(await ui304.text(), '');
    assert.equal(await (await get(`${BASE_PATH}/index.html`)).text(), html);
    assert.equal(await (await get(`${BASE_PATH}/`)).text(), html);

    const css = await get(`${BASE_PATH}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /^text\/css; charset=utf-8$/);
    assert.ok(css.headers.get('etag'));
    assert.ok((await css.text()).length > 500);
    const css304 = await get(`${BASE_PATH}/styles.css`, { 'if-none-match': `W/${css.headers.get('etag')}` });
    assert.equal(css304.status, 304);

    const hive = await (await get(`${BASE_PATH}/hive.js`)).text();
    assert.ok(hive.includes('`/api/agy-native-swarm/api/frame?'));

    const app = await (await get(`${BASE_PATH}/app.js`)).text();
    assert.ok(app.length > 1000);

    const missing = await get(`${BASE_PATH}/missing.js`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type'), /application\/json/);
    assert.equal((await json(missing)).error, 'not_found');
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

test('resolveSwarmConversation: coordinator, worker, unknown and malformed ids', () => {
  const w = makeWorld();
  try {
    assert.deepEqual(resolveSwarmConversation(w.swarmRoot, w.coordId), { swarm: w.coordId, member: 'coordinator', dir: w.dir });
    assert.deepEqual(resolveSwarmConversation(w.swarmRoot, w.workerId), { swarm: w.coordId, member: 'lexer-1', dir: w.dir });
    assert.deepEqual(resolveSwarmConversation(w.swarmRoot, 'session-unknown'), { swarm: null, member: null, dir: null });
    assert.deepEqual(resolveSwarmConversation(w.swarmRoot, '../etc'), { swarm: null, member: null, dir: null });
    assert.deepEqual(resolveSwarmConversation(w.swarmRoot, ''), { swarm: null, member: null, dir: null });
  } finally {
    rmSync(w.tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// preload.js bridge in a VM
// ---------------------------------------------------------------------------

function makePreloadEnv({ hidden = false, origin = ORIGIN, search = '?conversationId=sess-init' } = {}) {
  const posted = [];
  const style = new Map();
  const listeners = {};
  const docListeners = {};
  const fetches = [];
  const observers = [];
  let hiddenFlag = hidden;
  const location = { origin, search, href: `${origin}/ui${search}` };
  const document = {
    documentElement: { style: { setProperty: (k, v) => style.set(k, v) } },
    get hidden() { return hiddenFlag; },
    addEventListener(type, fn) { (docListeners[type] || (docListeners[type] = [])).push(fn); },
  };
  const win = {
    location,
    fetch: async (url, init) => { fetches.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => ({}), text: async () => '' }; },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener() {},
    parent: { postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }); } },
    IntersectionObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() {}
    },
  };
  win.window = win;
  const sandbox = {
    window: win, document, location, URL, URLSearchParams, console,
    fetch: win.fetch, setTimeout, clearTimeout, Promise,
  };
  vm.runInNewContext(renderPreloadJs(), sandbox, { filename: 'preload.js' });
  return {
    win, document, style, posted, listeners, docListeners, fetches, observers,
    sidecar: win.sidecar,
    emitMessage(ev) { for (const fn of listeners.message || []) fn(ev); },
    setHidden(h) { hiddenFlag = h; for (const fn of docListeners.visibilitychange || []) fn(); },
    setOnScreen(v) { for (const ob of observers) ob.cb([{ isIntersecting: v }]); },
  };
}

test('preload: IFRAME_READY/SYNC use explicit targetOrigin, validate source/origin, allowlist tokens', () => {
  const p = makePreloadEnv();
  assert.equal(p.posted[0].msg.type, 'AGY_DSH_IFRAME_READY');
  assert.equal(p.posted[0].targetOrigin, ORIGIN, 'targetOrigin is the concrete host origin, not *');
  assert.equal(p.sidecar.conversationId, 'sess-init');

  // SYNC accepted only from window.parent with the same origin.
  const good = { source: p.win.parent, origin: ORIGIN, data: { type: 'AGY_DSH_SYNC', conversationId: 'sess-next', tokens: { '--background': '#101112', '--primary': 'url(https://evil.example/x)', '--evil': 'red', '--border': '1px solid red; } body { display:none', '--secondary-foreground': 'var(--x)', '--foreground': 'rgb(1, 2, 3)' } } };
  const forgedSource = { source: { other: true }, origin: ORIGIN, data: { type: 'AGY_DSH_SYNC', conversationId: 'sess-evil', tokens: { '--background': '#fff' } } };
  const forgedOrigin = { source: p.win.parent, origin: 'https://evil.example', data: { type: 'AGY_DSH_SYNC', conversationId: 'sess-evil2', tokens: { '--background': '#fff' } } };
  const nullSource = { source: null, origin: ORIGIN, data: { type: 'AGY_DSH_SYNC', conversationId: 'sess-null', tokens: { '--background': '#fff' } } };
  p.emitMessage(forgedSource);
  p.emitMessage(forgedOrigin);
  p.emitMessage(nullSource);
  assert.equal(p.sidecar.conversationId, 'sess-init', 'rejected messages do not change the session');

  p.emitMessage(good);
  assert.equal(p.sidecar.conversationId, 'sess-next');
  assert.equal(p.style.get('--background'), '#101112');
  assert.equal(p.style.get('--foreground'), 'rgb(1, 2, 3)');
  assert.equal(p.style.get('--secondary-foreground'), 'var(--x)');
  assert.equal(p.style.has('--primary'), false, 'url() values are rejected');
  assert.equal(p.style.has('--evil'), false, 'non-allowlisted tokens are rejected');
  assert.equal(p.style.has('--border'), false, ';{} values are rejected');

  // Invalid conversation ids are ignored.
  p.emitMessage({ source: p.win.parent, origin: ORIGIN, data: { type: 'AGY_DSH_SYNC', conversationId: '../bad', tokens: {} } });
  assert.equal(p.sidecar.conversationId, 'sess-next');

  // READY from the parent is not a valid host->iframe message.
  const before = p.posted.length;
  p.emitMessage({ source: p.win.parent, origin: ORIGIN, data: { type: 'AGY_DSH_IFRAME_READY' } });
  assert.equal(p.posted.length, before);
});

test('preload: sidecar.fetch rewrites panel paths only; UI actions validate ids and file URIs', () => {
  const p = makePreloadEnv();
  assert.equal(p.sidecar.fetch('/api/swarm?etag=abc').then !== undefined, true);
  // Synchronous call triggers fetch; inspect captured URLs (await microtasks not needed for sync push).
  p.sidecar.fetch('/api/swarm?etag=abc');
  p.sidecar.fetch('/narrator_bootstrap.js');
  p.sidecar.fetch('/api/frame?path=x');
  p.sidecar.fetch('https://example.com/x');
  assert.deepEqual(p.fetches.map((f) => f.url), [
    `${BASE_PATH}/api/swarm?etag=abc`,
    `${BASE_PATH}/narrator_bootstrap.js`,
    `${BASE_PATH}/api/frame?path=x`,
    'https://example.com/x',
  ]);

  p.posted.length = 0;
  p.sidecar.ui.toggleConversation('child-worker-1');
  assert.equal(p.posted[0].msg.type, 'AGY_DSH_OPEN_SESSION');
  assert.equal(p.posted[0].msg.sessionId, 'child-worker-1');
  assert.equal(p.posted[0].targetOrigin, ORIGIN);
  p.posted.length = 0;
  p.sidecar.ui.toggleConversation('../evil');
  p.sidecar.ui.toggleConversation('');
  assert.equal(p.posted.length, 0);

  p.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: 'file:///C:/work/shot.png' });
  assert.equal(p.posted.length, 1);
  assert.equal(p.posted[0].msg.type, 'AGY_DSH_OPEN_AUX');
  assert.equal(p.posted[0].msg.tabType, 'fileView');
  assert.match(p.posted[0].msg.uri, /^file:\/\/\//);
  p.posted.length = 0;
  for (const uri of ['https://evil.example/x', 'file://evil-host/share/x.png', 'file://user@localhost/x.png', 'javascript:alert(1)', 'file:///C:/x.png']) {
    p.sidecar.ui.toggleAuxPane({ tabType: uri === 'file:///C:/x.png' ? 'other' : 'fileView', uri });
  }
  assert.equal(p.posted.length, 0, 'only file: with no remote host and tabType=fileView is posted');
});

test('preload: /api/swarm GETs are gated while hidden and coalesced while in flight', async () => {
  const p = makePreloadEnv({ hidden: true });
  let pResolve;
  const pPromise = p.sidecar.fetch('/api/swarm?conversationId=sess-init&etag=e1');
  await new Promise((r) => setImmediate(r));
  assert.equal(p.fetches.length, 0, 'hidden: native fetch not started yet');
  p.setHidden(false);
  await pPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(p.fetches.length, 1);

  // Coalesce identical concurrent swarm GETs.
  p.fetches.length = 0;
  const [a, b] = await Promise.all([
    p.sidecar.fetch('/api/swarm?conversationId=x&etag=y'),
    p.sidecar.fetch('/api/swarm?conversationId=x&etag=y'),
  ]);
  assert.equal(p.fetches.length, 1, 'same URL in flight -> one network request');
  assert.equal(a, b);
  await p.sidecar.fetch('/api/swarm?conversationId=x&etag=z');
  assert.equal(p.fetches.length, 2, 'different URL is not coalesced');

  // Non-swarm fetches never gated.
  p.setHidden(true);
  p.fetches.length = 0;
  await p.sidecar.fetch('/api/frame?path=x');
  assert.equal(p.fetches.length, 1, 'frame fetch is not gated');
});

test('preload falls back to targetOrigin * only when the page has an opaque origin', () => {
  const p = makePreloadEnv({ origin: 'null' });
  assert.equal(p.posted[0].targetOrigin, '*');
});

test('preload: a keep-mounted tab hidden behind another tab also pauses /api/swarm polling', async () => {
  const p = makePreloadEnv();
  assert.equal(p.observers.length, 1, 'preload observes whether its own document is on screen');
  assert.equal(p.observers[0].targets[0], p.document.documentElement);
  p.fetches.length = 0;

  p.setOnScreen(false);
  const pending = p.sidecar.fetch('/api/swarm?conversationId=sess-init&etag=off');
  await new Promise((r) => setImmediate(r));
  assert.equal(p.fetches.length, 0, 'off-screen tab: the native fetch is held back');

  p.setOnScreen(true);
  await pending;
  await new Promise((r) => setImmediate(r));
  assert.equal(p.fetches.length, 1, 'back on screen: the held request runs exactly once');

  // Frames and bootstrap are not polling; they are never gated.
  p.setOnScreen(false);
  await p.sidecar.fetch('/api/frame?path=x');
  assert.equal(p.fetches.length, 2);
});
