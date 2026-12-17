// Tests for the rewritten DSH client half (client.js) using a lightweight VM
// host: mock React hooks/refs, fake ObservableSnapshot sidebar, fake clock,
// fake fetch, fake frame + MutationObserver. No real browser or server needed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_SRC = readFileSync(join(ROOT, 'client.js'), 'utf8');
const ORIGIN = 'http://127.0.0.1:56917';
const BASE = '/api/agy-native-swarm';

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeHost() {
  const state = {
    sessionId: 'sess-001',
    tokens: {},
    htmlTokens: {},
    bodyDark: false,
    dsThemeSource: '',
    schemeDark: false,
    visibility: 'visible',
  };
  const timers = new Map();
  let nextTimer = 1;
  const host = {
    state, timers,
    fetchCalls: [], framePosted: [], openSessionCalls: [], openTabCalls: [], events: [],
    winListeners: {}, docListeners: {}, windowOpenCalls: [],
  };
  const bodyStyle = {
    fontFamily: 'Inter, sans-serif',
    getPropertyValue(name) { return state.tokens[name] != null ? state.tokens[name] : ''; },
  };
  const htmlStyle = {
    fontFamily: 'Georgia, serif',
    getPropertyValue(name) { return state.htmlTokens[name] != null ? state.htmlTokens[name] : ''; },
  };
  const mkEl = (kind) => ({
    nodeType: 1,
    dataset: kind === 'html'
      ? {
          get dsThemeSource() { return state.dsThemeSource; },
          set dsThemeSource(v) { state.dsThemeSource = v; },
          theme: undefined,
        }
      : { theme: undefined },
    classList: { contains() { return false; } },
    hasAttribute(name) {
      if (name === 'data-ds-dark-theme') return kind === 'body' && state.bodyDark;
      if (name === 'data-ds-theme-source') return kind === 'html' && Boolean(state.dsThemeSource);
      return false;
    },
  });
  const html = mkEl('html');
  const body = mkEl('body');
  const document = {
    documentElement: html,
    body,
    get visibilityState() { return state.visibility; },
    get hidden() { return state.visibility === 'hidden'; },
    addEventListener(type, fn) { (host.docListeners[type] || (host.docListeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      host.docListeners[type] = (host.docListeners[type] || []).filter((f) => f !== fn);
    },
  };
  class FakeMO {
    constructor(cb) { this.cb = cb; this.observed = []; this.disconnected = false; FakeMO.instances.push(this); }
    observe(target, opts) { this.observed.push({ target, opts }); }
    disconnect() { this.disconnected = true; }
  }
  FakeMO.instances = [];
  const win = {
    location: { origin: ORIGIN },
    __ModuleLoader__: { load(spec) { host.spec = spec; } },
    fetch: (url, init) => host.fetch(url, init),
    addEventListener(type, fn) { (host.winListeners[type] || (host.winListeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      host.winListeners[type] = (host.winListeners[type] || []).filter((f) => f !== fn);
    },
    getComputedStyle(el) { return el === body ? bodyStyle : htmlStyle; },
    matchMedia(q) {
      return {
        matches: q.includes('dark') ? state.schemeDark : false,
        addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
      };
    },
    MutationObserver: FakeMO,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    dispatchEvent(ev) { host.events.push(ev); return true; },
    open(...args) { host.windowOpenCalls.push(args); },
  };
  win.window = win;
  host.win = win;
  host.document = document;
  host.FakeMO = FakeMO;
  host.sidebarRight = {
    mounted: { getSnapshot: () => state.sessionId },
    openTab(kind) { host.openTabCalls.push(kind); },
  };
  host.fetch = async (url, init) => {
    host.fetchCalls.push({ url: String(url), init: init || {} });
    if (!host.handler) throw new Error('fetch not stubbed');
    return host.handler(String(url), init || {});
  };
  host.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  host.clearTimeout = (id) => { timers.delete(id); };
  host.emitWindow = (type, ev) => { for (const fn of (host.winListeners[type] || []).slice()) fn(ev); };
  host.emitDocument = (type) => { for (const fn of (host.docListeners[type] || []).slice()) fn({}); };
  host.runTimers = async (onlyId) => {
    const entries = [...timers.entries()].filter(([id]) => onlyId === undefined || id === onlyId);
    for (const [id, t] of entries) {
      if (timers.has(id)) timers.delete(id);
      t.fn();
      await flush();
    }
  };
  return host;
}

function makeReact(host) {
  const slots = [];
  let index = 0;
  let pendingRefs = [];
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const React = {
    createElement(type, props, ...children) {
      const vnode = { type, props: props || {}, children };
      if (props && props.ref && typeof props.ref === 'object') pendingRefs.push({ ref: props.ref, vnode });
      return vnode;
    },
    useRef(init) {
      const i = index++;
      if (!slots[i]) slots[i] = { current: init };
      return slots[i];
    },
    useCallback(fn, deps) {
      const i = index++;
      const s = slots[i];
      if (s && s.kind === 'cb' && sameDeps(s.deps, deps)) return s.fn;
      slots[i] = { kind: 'cb', fn, deps };
      return fn;
    },
    useEffect(fn, deps) {
      const i = index++;
      const s = slots[i];
      if (!s || s.kind !== 'effect') {
        slots[i] = { kind: 'effect', fn, deps, mounted: false, pending: true, cleanup: null };
      } else if (!sameDeps(s.deps, deps)) {
        s.fn = fn; s.deps = deps; s.pending = true;
      }
    },
  };
  host.fakeFrame = {
    contentWindow: {
      postMessage(msg, target) { host.framePosted.push({ msg, target }); },
    },
  };
  host.render = (component, props) => {
    index = 0;
    pendingRefs = [];
    const vnode = component(props);
    for (const p of pendingRefs) p.ref.current = p.vnode.type === 'iframe' ? host.fakeFrame : null;
    return vnode;
  };
  host.flushEffects = () => {
    for (const s of slots) {
      if (!s || s.kind !== 'effect' || !s.pending) continue;
      s.pending = false;
      s.mounted = true;
      const c = s.fn();
      s.cleanup = typeof c === 'function' ? c : null;
    }
  };
  host.unmountEffects = () => {
    for (const s of slots) {
      if (s && s.kind === 'effect' && s.mounted) {
        if (typeof s.cleanup === 'function') s.cleanup();
        s.mounted = false;
        s.pending = false;
        s.cleanup = null;
      }
    }
  };
  return React;
}

function loadClient() {
  const host = makeHost();
  host.React = makeReact(host);
  const sandbox = {
    window: host.win,
    document: host.document,
    location: host.win.location,
    console,
    fetch: host.fetch,
    setTimeout: host.setTimeout,
    clearTimeout: host.clearTimeout,
    URL,
    URLSearchParams,
    CustomEvent: host.win.CustomEvent,
  };
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' });
  const spec = host.spec;
  assert.ok(spec, 'window.__ModuleLoader__.load was called');
  assert.equal(spec.id, 'dsh-agy-native');
  const required = [];
  host.mod = spec.factory((name) => { required.push(name); return host.React; });
  assert.deepEqual(Array.from(required), ['react']);
  host.modRequireNames = required;
  return host;
}

function makeCtx(host, opts = {}) {
  const slotsInjected = [];
  const slotRegs = [];
  const scopes = [];
  const uiWorkspace = opts.uiWorkspace !== undefined ? opts.uiWorkspace : {
    openSession(...args) { host.openSessionCalls.push(Array.from(args)); },
  };
  const sidebarRight = opts.sidebarRight !== undefined ? opts.sidebarRight : host.sidebarRight;
  const sidebarRightTabs = opts.sidebarRightTabs !== undefined ? opts.sidebarRightTabs : {
    register(spec) { host.tabSpec = spec; return () => { host.disposeTypeCalled = (host.disposeTypeCalled || 0) + 1; }; },
  };
  const ctx = {
    slots: {
      inject(name, cb) { slotsInjected.push(name); return cb(); },
      register(meta, comp) { slotRegs.push({ meta, comp }); return () => {}; },
    },
    inject(deps, cb) {
      if (!Array.isArray(deps)) return;
      if (deps.includes('uiWorkspace')) {
        cb({ uiWorkspace, effect(fn, label) { const cleanup = fn(); scopes.push({ label, cleanup }); } });
      } else if (deps.includes('sidebarRightTabs')) {
        cb({ sidebarRight, sidebarRightTabs, effect(fn, label) { const cleanup = fn(); scopes.push({ label, cleanup }); } });
      }
    },
  };
  return { ctx, slotsInjected, slotRegs, scopes, uiWorkspace };
}

function probeHandler(host, probeFn, claimFn) {
  host.handler = async (url, init) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === BASE && u.searchParams.get('probe') === '1') {
      const out = typeof probeFn === 'function' ? probeFn(u, init) : probeFn;
      return { ok: true, status: 200, json: async () => out };
    }
    if (u.pathname === `${BASE}/api/open-claim`) {
      const out = typeof claimFn === 'function' ? claimFn(u, init) : (claimFn || { claimed: false });
      return { ok: true, status: 200, json: async () => out };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

function validTheme(overrides = {}) {
  const t = {};
  for (const k of [
    '--background', '--foreground', '--card', '--card-foreground', '--card-border', '--border',
    '--primary', '--primary-foreground', '--secondary', '--secondary-foreground', '--muted',
    '--muted-foreground', '--accent', '--accent-foreground', '--error', '--placeholder',
    '--code-foreground', '--ring', '--font-family', '--editor-font-family',
  ]) t[k] = `val-${k}`;
  return { ...t, ...overrides };
}

test('apply(): registers both slots, the tab type, real uiWorkspace and the probe loop', () => {
  const host = loadClient();
  const c = makeCtx(host);
  host.mod.apply(c.ctx);

  assert.deepEqual(Array.from(c.slotsInjected), ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']);
  assert.equal(c.slotRegs.length, 2);
  assert.equal(c.slotRegs[0].meta.name, 'sidebar.right.pane.tab');
  assert.equal(c.slotRegs[0].meta.key, 'agy-native-swarm');
  assert.equal(c.slotRegs[0].meta.registrant, 'dsh-agy-native');
  assert.equal(c.slotRegs[0].comp, host.mod.Panel);
  assert.equal(c.slotRegs[1].meta.name, 'sidebar.right.pane.tab.title');
  assert.equal(c.slotRegs[1].meta.key, 'agy-native-swarm');
  assert.equal(c.slotRegs[1].comp, host.mod.TabTitle);
  const injected = host.mod.inject;
  assert.deepEqual(Array.from(injected), ['slots']);

  const spec = host.tabSpec;
  assert.equal(spec.id, 'agy-native-swarm');
  assert.equal(spec.kind, 'agy-native-swarm');
  assert.equal(spec.priority, 'extension');
  assert.equal(spec.keepMounted, true);
  assert.equal(spec.title(), 'Swarm');

  // Timer loop scheduled, nothing fetched synchronously.
  assert.equal(host.timers.size, 1);
  assert.equal([...host.timers.values()][0].ms, 1200);
  assert.equal(host.fetchCalls.length, 0);
  assert.equal(host.openTabCalls.length, 0);

  // TabTitle renders a span with text.
  const title = host.mod.TabTitle();
  assert.equal(title.type, 'span');
  assert.ok(title.children.includes('Swarm'));
});

test('extractAgyThemeTokens reads DSH tokens from document.body and detects body[data-ds-dark-theme]', () => {
  const host = loadClient();
  const tokens = host.mod.extractAgyThemeTokens;
  const keys = [
    '--background', '--foreground', '--card', '--card-foreground', '--card-border', '--border',
    '--primary', '--primary-foreground', '--secondary', '--secondary-foreground', '--muted',
    '--muted-foreground', '--accent', '--accent-foreground', '--error', '--placeholder',
    '--code-foreground', '--ring', '--font-family', '--editor-font-family',
  ];

  // Light, no host variables -> sensible light fallbacks.
  let t = tokens();
  assert.deepEqual(Object.keys(t), keys);
  assert.equal(t['--background'], '#f7f7f8');
  assert.equal(t['--foreground'], '#1c1d1f');
  assert.equal(t['--primary'], '#007acc');
  assert.equal(t['--font-family'], 'Inter, sans-serif');
  assert.match(t['--editor-font-family'], /monospace/);

  // Body variables win over html-level duplicates (DSH declares --dsw-alias-* on body).
  host.state.tokens = {
    '--dsw-alias-bg-base': '#0a0b0c',
    '--dsw-alias-bg-layer-1': '#111214',
    '--dsw-alias-bg-layer-2': '#1a1b1e',
    '--dsw-alias-label-primary': '#eeeeee',
    '--dsw-alias-label-secondary': '#cccccc',
    '--dsw-alias-brand-primary': '#22c55e',
    '--dsw-alias-state-error-primary': '#dd3344',
    '--dsw-alias-border-l1': '#333333',
  };
  host.state.htmlTokens = {
    '--dsw-alias-bg-base': '#ffffff',
    '--dsh-font-family-mono': 'JetBrains Mono, monospace',
  };
  t = tokens();
  assert.equal(t['--background'], '#0a0b0c', 'body value is used, not html');
  assert.equal(t['--card'], '#111214');
  assert.equal(t['--secondary'], '#1a1b1e');
  assert.equal(t['--foreground'], '#eeeeee');
  assert.equal(t['--primary'], '#22c55e');
  assert.equal(t['--error'], '#dd3344');
  assert.equal(t['--editor-font-family'], 'JetBrains Mono, monospace');

  // data-ds-dark-theme on body -> dark fallbacks for anything not provided.
  host.state.tokens = {};
  host.state.htmlTokens = {};
  host.state.bodyDark = true;
  t = tokens();
  assert.equal(t['--background'], '#18191b');
  assert.equal(t['--foreground'], '#f2f3f5');
  assert.equal(t['--card'], '#202124');

  // Explicit light host marker wins over prefers-color-scheme.
  host.state.bodyDark = false;
  host.state.dsThemeSource = 'manual';
  host.state.schemeDark = true;
  t = tokens();
  assert.equal(t['--background'], '#f7f7f8');

  // No host marker at all -> prefers-color-scheme is the fallback.
  host.state.dsThemeSource = '';
  t = tokens();
  assert.equal(t['--background'], '#18191b');
});

test('Panel: iframe src, sandbox, sync on session/theme changes, strict message trust boundary', () => {
  const host = loadClient();
  host.state.tokens = validTheme({ '--dsw-alias-bg-base': '#121316', '--dsw-alias-label-primary': '#fafafa' });
  const c = makeCtx(host);
  host.mod.apply(c.ctx);

  const vnode = host.render(host.mod.Panel, { sessionId: 'conv-abc-123' });
  assert.equal(vnode.type, 'div');
  const iframe = vnode.children.find((ch) => ch && ch.type === 'iframe');
  assert.ok(iframe, 'iframe rendered');
  assert.equal(iframe.props.src, `${BASE}/ui?conversationId=conv-abc-123`);
  assert.equal(iframe.props.title, 'Antigravity Swarm Board');
  assert.match(iframe.props.sandbox, /allow-scripts/);
  assert.match(iframe.props.sandbox, /allow-same-origin/);
  assert.equal(iframe.props.referrerPolicy, 'no-referrer');

  host.flushEffects();
  assert.ok(host.framePosted.length >= 1, 'SYNC posted after mount');
  let last = host.framePosted[host.framePosted.length - 1];
  assert.equal(last.msg.type, 'AGY_DSH_SYNC');
  assert.equal(last.msg.conversationId, 'conv-abc-123');
  assert.equal(last.target, ORIGIN, 'targetOrigin is the concrete host origin');
  assert.equal(last.msg.tokens['--background'], '#121316');
  assert.equal(Object.keys(last.msg.tokens).length, 20);

  // Session prop change: src fixed to initial conversation, SYNC carries the new one.
  const before = host.framePosted.length;
  const vnode2 = host.render(host.mod.Panel, { sessionId: 'conv-def-456' });
  const iframe2 = vnode2.children.find((ch) => ch && ch.type === 'iframe');
  assert.equal(iframe2.props.src, `${BASE}/ui?conversationId=conv-abc-123`);
  assert.equal(iframe2.props.ref.current, host.fakeFrame, 'ref object kept across renders');
  host.flushEffects();
  assert.equal(host.framePosted.length, before + 1);
  last = host.framePosted[host.framePosted.length - 1];
  assert.equal(last.msg.conversationId, 'conv-def-456');

  // MutationObserver targets the real host attributes.
  assert.equal(host.FakeMO.instances.length, 1);
  const mo = host.FakeMO.instances[0];
  assert.equal(mo.observed.length, 2);
  const htmlObs = mo.observed.find((o) => o.target === host.document.documentElement);
  const bodyObs = mo.observed.find((o) => o.target === host.document.body);
  assert.ok(htmlObs.opts.attributeFilter.includes('data-ds-theme-source'));
  assert.ok(bodyObs.opts.attributeFilter.includes('data-ds-dark-theme'));

  // Theme switch: body gets data-ds-dark-theme -> observer fires -> SYNC with dark tokens.
  host.state.tokens = {};
  host.state.bodyDark = true;
  const beforeTheme = host.framePosted.length;
  mo.cb();
  assert.equal(host.framePosted.length, beforeTheme + 1);
  last = host.framePosted[host.framePosted.length - 1];
  assert.equal(last.msg.tokens['--background'], '#18191b');

  // Host -> iframe: only same-source + same-origin + valid schema is trusted.
  host.state.bodyDark = false;
  const frameWin = host.fakeFrame.contentWindow;
  const msg = (data, extra = {}) => ({ source: frameWin, origin: ORIGIN, data, ...extra });
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-good-01' }, { source: { not: 'frame' } }));
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-good-02' }, { origin: 'https://evil.example' }));
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-good-03' }, { source: null }));
  assert.equal(host.openSessionCalls.length, 0, 'forged source/origin/null-source ignored');

  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-good-01' }));
  assert.equal(host.openSessionCalls.length, 1, 'openSession called exactly once');
  assert.deepEqual(host.openSessionCalls[0], ['sess-good-01']);

  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: '../evil' }));
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: '' }));
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 42 }));
  assert.equal(host.openSessionCalls.length, 1, 'invalid session ids rejected');

  // Unknown message types are ignored.
  host.emitWindow('message', msg({ type: 'SOMETHING_ELSE', sessionId: 'sess-good-09' }));
  assert.equal(host.openSessionCalls.length, 1);

  // AGY_DSH_OPEN_AUX: never window.open; only validated file URIs are recorded.
  const beforeLax = host.events.length;
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_AUX', tabType: 'fileView', uri: 'https://evil.example/x' }));
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_AUX', tabType: 'fileView', uri: 'file://evil-host/share/x.png' }));
  assert.equal(host.windowOpenCalls.length, 0);
  assert.equal(host.events.filter((e) => e.type === 'dsh-agy-native:open-file').length, beforeLax);
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_AUX', tabType: 'fileView', uri: 'file:///C:/work/shot.png' }));
  assert.equal(host.windowOpenCalls.length, 0, 'AUX never calls window.open');
  const openEvents = host.events.filter((e) => e.type === 'dsh-agy-native:open-file');
  assert.equal(openEvents.length, 1);
  assert.match(openEvents[0].detail.uri, /^file:\/\/\//);
  assert.equal(openEvents[0].detail.tabType, 'fileView');
  assert.match(host.win.__agyNative.lastError, /no host file viewer/);

  // IFRAME_READY -> immediate SYNC.
  const beforeReady = host.framePosted.length;
  host.emitWindow('message', msg({ type: 'AGY_DSH_IFRAME_READY' }));
  assert.equal(host.framePosted.length, beforeReady + 1);
  assert.equal(host.framePosted[host.framePosted.length - 1].msg.type, 'AGY_DSH_SYNC');

  // Unmount: listener removed, observer disconnected, opener cleared.
  host.unmountEffects();
  assert.equal(mo.disconnected, true);
  const beforeAfterUnmount = host.openSessionCalls.length;
  host.emitWindow('message', msg({ type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-after-01' }));
  assert.equal(host.openSessionCalls.length, beforeAfterUnmount, 'no listener after unmount');

  for (const s of c.scopes) { try { s.cleanup(); } catch (e) { /* ignore */ } }
  assert.equal(host.timers.size, 0, 'timers cleared on cleanup');
  assert.equal(host.disposeTypeCalled, 1, 'tab type disposed on cleanup');
});

test('auto-open: never on head>0 alone; only an explicit openRequested claim opens the tab once', async () => {
  const host = loadClient();
  host.state.sessionId = 'sess-coord-001';
  let probe = { openRequested: false, pending: [], swarm: 'swarm-001', member: 'coordinator', openRequestId: null };
  probeHandler(host, () => probe, { claimed: true });
  const c = makeCtx(host);
  host.mod.apply(c.ctx);
  const diag = host.win.__agyNative;

  assert.equal(diag.readSessionId(), 'sess-coord-001', 'reads ObservableSnapshot.getSnapshot()');

  await diag.check();
  assert.equal(host.fetchCalls.length, 1);
  assert.equal(host.fetchCalls[0].url, `${BASE}?probe=1&sessionId=sess-coord-001`);
  assert.equal(host.fetchCalls[0].init.cache, 'no-store');
  assert.equal(host.openTabCalls.length, 0, 'swarm present but no explicit request -> no openTab');
  assert.equal(diag.opened, false);

  // Explicit one-shot request arrives -> probe true -> POST claim -> openTab once.
  probe = { openRequested: true, pending: ['swarm-001'], swarm: 'swarm-001', member: 'coordinator', openRequestId: 7 };
  let claimCalls = 0;
  host.handler = async (url, init) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === BASE && u.searchParams.get('probe') === '1') return { ok: true, status: 200, json: async () => probe };
    if (u.pathname === `${BASE}/api/open-claim`) {
      claimCalls += 1;
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(init.body), { conversationId: 'sess-coord-001' });
      return { ok: true, status: 200, json: async () => ({ claimed: true, swarm: 'swarm-001', member: 'coordinator' }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  await diag.check();
  assert.equal(claimCalls, 1);
  assert.equal(host.openTabCalls.length, 1);
  assert.deepEqual(host.openTabCalls[0], 'agy-native-swarm');
  assert.equal(diag.opened, true);
  assert.equal(diag.openedFor, 'sess-coord-001');
  assert.equal(diag.openedBy, 'probe');
  assert.equal(diag.claims, 1);

  // Same episode re-checked: probe only, no duplicate claim/openTab.
  const beforeCalls = host.fetchCalls.length;
  await diag.check();
  assert.equal(claimCalls, 1, 'no duplicate claim in the same episode');
  assert.equal(host.openTabCalls.length, 1, 'no duplicate openTab');
  assert.equal(host.fetchCalls.length - beforeCalls, 1, 'only the read-only probe');

  // Flag clears; a new explicit request episode is claimed but openTab is never repeated for the same session.
  probe = { openRequested: false, pending: [], swarm: 'swarm-001', member: 'coordinator', openRequestId: null };
  await diag.check();
  probe = { openRequested: true, pending: ['swarm-001'], swarm: 'swarm-001', member: 'coordinator', openRequestId: 8 };
  await diag.check();
  assert.equal(claimCalls, 2, 'new episode claimed');
  assert.equal(host.openTabCalls.length, 1, 'openTab still called only once for this session');
  assert.equal(diag.claims, 2);

  // Never polls /api/swarm (old head>0 heuristic is gone).
  assert.equal(host.fetchCalls.some((f) => f.url.includes('/api/swarm')), false);
});

test('auto-open: worker sessions never claim; missing getSnapshot means no probe at all; no legacy reads', async () => {
  const host = loadClient();
  host.state.sessionId = 'child-worker-001';
  const probe = { openRequested: true, pending: ['swarm-001'], swarm: 'swarm-001', member: 'lexer-1', openRequestId: 7 };
  let claimCalls = 0;
  host.handler = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === BASE) return { ok: true, status: 200, json: async () => probe };
    if (u.pathname === `${BASE}/api/open-claim`) { claimCalls += 1; return { ok: true, status: 200, json: async () => ({ claimed: true }) }; }
    throw new Error('unexpected');
  };
  const c = makeCtx(host);
  host.mod.apply(c.ctx);
  const diag = host.win.__agyNative;

  await diag.check();
  assert.equal(claimCalls, 0, 'worker session does not claim the coordinator open request');
  assert.equal(host.openTabCalls.length, 0);

  // ObservableSnapshot missing: old `.get()`, `.id`, `.sessionId`, `onScreen`, `activeSession` must not be used.
  const legacyBoxes = [
    { get: () => 'legacy-session-01' },
    { current: 'legacy-session-02', id: 'legacy-session-03', sessionId: 'legacy-session-04' },
  ];
  for (const box of legacyBoxes) {
    host.sidebarRight.mounted = box;
    assert.equal(diag.readSessionId(), '');
    const before = host.fetchCalls.length;
    await diag.check();
    assert.equal(host.fetchCalls.length, before, 'no fetch when the real getSnapshot API is absent');
    assert.equal(host.openTabCalls.length, 0);
  }

  // A snapshot returning an object with id is also NOT the contract (session ids are strings).
  host.sidebarRight.mounted = { getSnapshot: () => ({ id: 'legacy-session-05' }) };
  assert.equal(diag.readSessionId(), '');

  // getSnapshot throwing is contained.
  host.sidebarRight.mounted = { getSnapshot: () => { throw new Error('snapshot exploded'); } };
  assert.equal(diag.readSessionId(), '');
  assert.match(diag.lastError, /snapshot exploded/);
});

test('auto-open: losing the claim does not open; resets when flag clears; never spins on the same episode', async () => {
  const host = loadClient();
  host.state.sessionId = 'sess-coord-009';
  let probe = { openRequested: true, pending: ['swarm-009'], swarm: 'swarm-009', member: 'coordinator', openRequestId: 1 };
  let claimCalls = 0;
  let claimResponse = { claimed: false, reason: 'already_claimed' };
  host.handler = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === BASE) return { ok: true, status: 200, json: async () => probe };
    if (u.pathname === `${BASE}/api/open-claim`) { claimCalls += 1; return { ok: true, status: 200, json: async () => claimResponse }; }
    throw new Error('unexpected');
  };
  const c = makeCtx(host);
  host.mod.apply(c.ctx);
  const diag = host.win.__agyNative;

  await diag.check(); // probe true, claim false (another window won)
  assert.equal(claimCalls, 1);
  assert.equal(host.openTabCalls.length, 0, 'claim lost -> no openTab');
  await diag.check(); // same episode: no second claim
  assert.equal(claimCalls, 1);

  // Flag clears, then a new episode arrives in this window: claim now succeeds and opens once.
  probe = { openRequested: false, pending: [], swarm: 'swarm-009', member: 'coordinator', openRequestId: null };
  await diag.check();
  probe = { openRequested: true, pending: ['swarm-009'], swarm: 'swarm-009', member: 'coordinator', openRequestId: 2 };
  claimResponse = { claimed: true, swarm: 'swarm-009', member: 'coordinator' };
  await diag.check();
  assert.equal(claimCalls, 2);
  assert.equal(host.openTabCalls.length, 1);

  // Claim HTTP error: recorded, no open, no immediate retry.
  probe = { openRequested: false, pending: [], swarm: 'swarm-009', member: 'coordinator', openRequestId: null };
  await diag.check();
  probe = { openRequested: true, pending: ['swarm-009'], swarm: 'swarm-009', member: 'coordinator', openRequestId: 3 };
  host.handler = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === BASE) return { ok: true, status: 200, json: async () => probe };
    return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
  };
  await diag.check();
  assert.match(diag.lastError, /claim HTTP 500/);
  assert.equal(host.openTabCalls.length, 1);
});

test('probe loop: first tick, backoff on error, hidden pause and resume, cleanup', async () => {
  const host = loadClient();
  host.state.sessionId = 'sess-loop-001';
  let mode = 'ok';
  host.handler = async (url) => {
    if (mode === 'throw') throw new Error('network down');
    return { ok: true, status: 200, json: async () => ({ openRequested: false, pending: [], swarm: null, member: null }) };
  };
  const c = makeCtx(host);
  host.mod.apply(c.ctx);
  const diag = host.win.__agyNative;

  assert.equal(host.timers.size, 1);
  let timer = [...host.timers.values()][0];
  assert.equal(timer.ms, 1200, 'first probe after 1200ms');
  await host.runTimers();
  assert.equal(host.fetchCalls.length, 1, 'first tick probed');
  assert.equal(host.fetchCalls[0].url, `${BASE}?probe=1&sessionId=sess-loop-001`);
  assert.equal(host.timers.size, 1);
  assert.equal([...host.timers.values()][0].ms, 2500, 'steady interval 2500ms');

  // Hidden: tick does not fetch, next tick waits HIDDEN_INTERVAL_MS (6000).
  host.state.visibility = 'hidden';
  const beforeHidden = host.fetchCalls.length;
  await host.runTimers();
  assert.equal(host.fetchCalls.length, beforeHidden, 'no fetch while hidden');
  assert.equal([...host.timers.values()][0].ms, 6000);
  assert.equal(diag.schedule, 'hidden');

  // Back to visible: visibilitychange reschedules a quick check.
  host.state.visibility = 'visible';
  host.emitDocument('visibilitychange');
  assert.equal(host.timers.size, 1);
  assert.equal([...host.timers.values()][0].ms, 50);
  await host.runTimers();
  assert.equal(host.fetchCalls.length, beforeHidden + 1, 'immediate probe after becoming visible');

  // Error -> backoff (2500 * 2 = 5000), then success resets to 2500.
  mode = 'throw';
  await host.runTimers();
  assert.match(diag.lastError, /network down/);
  assert.equal([...host.timers.values()][0].ms, 5000, 'backoff after one failure');
  mode = 'ok';
  await host.runTimers();
  assert.equal([...host.timers.values()][0].ms, 2500, 'interval resets after success');

  // Cleanup stops everything.
  for (const s of c.scopes) s.cleanup();
  assert.equal(host.timers.size, 0);
  assert.equal(host.disposeTypeCalled, 1);
  assert.equal((host.docListeners.visibilitychange || []).length, 0);
});

test('degrades honestly: missing sidebarRightTabs and missing uiWorkspace.openSession', () => {
  const host = loadClient();
  const c1 = makeCtx(host, { sidebarRightTabs: undefined });
  // makeCtx substitutes a default when undefined; pass an explicit broken object instead.
  const c1b = makeCtx(host, { sidebarRightTabs: {} });
  host.mod.apply(c1b.ctx);
  assert.equal(host.timers.size, 0, 'no loop without a tab registry');
  assert.equal(host.win.__agyNative.lastError, 'sidebarRightTabs unavailable');
  assert.equal(host.win.__agyNative.tabType, false);

  // uiWorkspace without openSession: clicking a member fails honestly.
  const host2 = loadClient();
  const c2 = makeCtx(host2, { uiWorkspace: {} });
  host2.mod.apply(c2.ctx);
  host2.render(host2.mod.Panel, { sessionId: 'conv-abc-123' });
  host2.flushEffects();
  host2.emitWindow('message', {
    source: host2.fakeFrame.contentWindow, origin: ORIGIN,
    data: { type: 'AGY_DSH_OPEN_SESSION', sessionId: 'sess-good-01' },
  });
  assert.equal(host2.openSessionCalls.length, 0);
  assert.match(host2.win.__agyNative.lastError, /uiWorkspace\.openSession unavailable/);
  for (const s of c2.scopes) s.cleanup();
});

test('validateAuxUri only accepts file: URIs without remote host or credentials', () => {
  const host = loadClient();
  const v = host.mod.validateAuxUri;
  assert.match(v('file:///C:/work/a.png', 'fileView'), /^file:/);
  assert.ok(v('file:///tmp/a.png', 'fileView'));
  assert.ok(v('file://localhost/C:/work/a.png', 'fileView'));
  assert.equal(v('https://example.com/a.png', 'fileView'), '');
  assert.equal(v('http://localhost/a.png', 'fileView'), '');
  assert.equal(v('javascript:alert(1)', 'fileView'), '');
  assert.equal(v('file://evil.example/share/a.png', 'fileView'), '');
  assert.equal(v('file://user@localhost/a.png', 'fileView'), '');
  assert.equal(v('file:///C:/work/a.png', 'other'), '');
  assert.equal(v('', 'fileView'), '');
  assert.equal(v(null, 'fileView'), '');
});
