/**
 * DSH client half of dsh-agy-native.
 *
 * Registers the "Swarm" panel in the DSH right sidebar and bridges host theme
 * tokens + the active session id into the sandboxed sidecar iframe:
 *   - a `sidebar.right.pane.tab` slot + `.title` slot keyed by `agy-native-swarm`
 *   - a `sidebarRightTabs` tab type so the native right-sidebar can mount it
 *   - theme tokens read from `document.body` (DSH defines --dsw-alias-* there)
 *     and dark mode detected via `body[data-ds-dark-theme]`
 *   - explicit, claim-once auto-open driven by `/api/...?...&probe=1` and
 *     `POST /api/open-claim` (never by board head > 0, never mutating on GET)
 */
(function () {
  'use strict';

  var loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null;
  if (!loader || typeof loader.load !== 'function') return;

  var TAB_ID = 'agy-native-swarm';
  var TAB_KIND = 'agy-native-swarm';
  var BASE_PATH = '/api/agy-native-swarm';
  var SAFE_ID_RE = /^[a-z0-9_-]{3,128}$/i;
  var PROBE_FIRST_MS = 1200;
  var PROBE_INTERVAL_MS = 2500;
  var HIDDEN_INTERVAL_MS = 6000;
  var MAX_BACKOFF_MS = 15000;
  var TOKEN_VALUE_MAX = 300;
  var MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  var THEME_OBSERVED_ATTRS_HTML = ['class', 'style', 'data-theme', 'data-ds-theme-source'];
  var THEME_OBSERVED_ATTRS_BODY = ['class', 'style', 'data-theme', 'data-ds-dark-theme'];

  /** Module-level pointer to the host's real session opener (wired by apply). */
  var hostOpenConversation = null;

  function diagObj() {
    if (typeof window === 'undefined') return {};
    if (!window.__agyNative || typeof window.__agyNative !== 'object') window.__agyNative = {};
    return window.__agyNative;
  }

  function note(key, value) {
    diagObj()[key] = value;
  }

  function errText(error) {
    return String((error && error.message) || error || 'unknown error');
  }

  function readVar(style, name) {
    if (!style || typeof style.getPropertyValue !== 'function') return '';
    try {
      return String(style.getPropertyValue(name) || '').trim();
    } catch (e) {
      return '';
    }
  }

  /** Pick the first non-empty raw CSS value; names are DSH alias vars then fallbacks. */
  function pickVar(style, names, fallback) {
    for (var i = 0; i < names.length; i++) {
      var v = readVar(style, names[i]);
      if (v) return v;
    }
    return fallback;
  }

  function hasAttr(el, name) {
    return !!el && typeof el.hasAttribute === 'function' && el.hasAttribute(name);
  }

  /**
   * DSH 0.3.0-rc.2 sets `data-ds-dark-theme` on <body> and
   * `data-ds-theme-source` on <html>; older/other hosts may use `dark` class or
   * `data-theme="dark"`. Fall back to prefers-color-scheme only when the host
   * exposes no theme marker at all.
   */
  function detectDark(html, body) {
    if (hasAttr(body, 'data-ds-dark-theme')) return true;
    if (html && html.classList && typeof html.classList.contains === 'function' && html.classList.contains('dark')) return true;
    if (body && body.classList && typeof body.classList.contains === 'function' && body.classList.contains('dark')) return true;
    if (html && html.dataset && html.dataset.theme === 'dark') return true;
    if (body && body.dataset && body.dataset.theme === 'dark') return true;
    var marked = hasAttr(html, 'data-ds-theme-source') || hasAttr(body, 'data-ds-theme-source') ||
      !!(html && html.dataset && html.dataset.theme) || !!(body && body.dataset && body.dataset.theme);
    if (!marked) {
      try {
        if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) return true;
      } catch (e) {
        // ignore
      }
    }
    return false;
  }

  function readStyle(el) {
    try {
      if (el && typeof window.getComputedStyle === 'function') return window.getComputedStyle(el);
    } catch (e) {
      // ignore
    }
    return null;
  }

  /**
   * Read the DSH host theme as 20 iframe-side CSS custom properties.
   * --dsw-alias-* are declared on <body> in DSH's design-platform, so the
   * computed style must come from body (not documentElement).
   */
  function extractAgyThemeTokens() {
    var doc = typeof document !== 'undefined' ? document : null;
    var html = doc ? doc.documentElement : null;
    var body = doc ? doc.body : null;
    var bodyStyle = readStyle(body) || readStyle(html);
    var rootStyle = readStyle(html) || bodyStyle;
    var isDark = detectDark(html, body);

    var bg = pickVar(bodyStyle, ['--dsw-alias-bg-base', '--background'], isDark ? '#18191b' : '#f7f7f8');
    var card = pickVar(bodyStyle, ['--dsw-alias-bg-layer-1', '--card'], isDark ? '#202124' : '#ffffff');
    var secondary = pickVar(bodyStyle, ['--dsw-alias-bg-layer-2', '--secondary'], isDark ? '#26282b' : '#f0f1f3');
    var muted = pickVar(bodyStyle, ['--dsw-alias-bg-layer-2', '--muted'], secondary);
    var fg = pickVar(bodyStyle, ['--dsw-alias-label-primary', '--foreground'], isDark ? '#f2f3f5' : '#1c1d1f');
    var fg2 = pickVar(bodyStyle, ['--dsw-alias-label-secondary', '--secondary-foreground'], fg);
    var fgMuted = pickVar(bodyStyle, ['--dsw-alias-label-tertiary', '--dsw-alias-label-secondary', '--muted-foreground'], fg2);
    var placeholder = pickVar(bodyStyle, ['--dsw-alias-state-idle-primary', '--placeholder'], fgMuted);
    var border = pickVar(bodyStyle, ['--dsw-alias-border-l1', '--border'], isDark ? '#33363a' : '#d9dbe0');
    var cardBorder = pickVar(bodyStyle, ['--dsw-alias-border-l2', '--card-border'], border);
    var primary = pickVar(bodyStyle, ['--dsw-alias-brand-primary', '--primary'], '#007acc');
    var primaryFg = pickVar(bodyStyle, ['--dsw-alias-label-on-color', '--primary-foreground'], '#ffffff');
    var error = pickVar(bodyStyle, ['--dsw-alias-state-error-primary', '--error'], '#cb3d3d');
    var fontFamily = (bodyStyle && bodyStyle.fontFamily) || 'system-ui, -apple-system, "Segoe UI", sans-serif';
    var monoRaw = readVar(rootStyle, '--dsh-font-family-mono');
    var mono = monoRaw && monoRaw.length <= 200 && !/[;{}<>]|url\s*\(|expression\s*\(|@import/i.test(monoRaw)
      ? monoRaw
      : MONO_FALLBACK;

    return {
      '--background': bg,
      '--foreground': fg,
      '--card': card,
      '--card-foreground': fg,
      '--card-border': cardBorder,
      '--border': border,
      '--primary': primary,
      '--primary-foreground': primaryFg,
      '--secondary': secondary,
      '--secondary-foreground': fg2,
      '--muted': muted,
      '--muted-foreground': fgMuted,
      '--accent': secondary,
      '--accent-foreground': fg,
      '--error': error,
      '--placeholder': placeholder,
      '--code-foreground': fg,
      '--ring': primary,
      '--font-family': fontFamily,
      '--editor-font-family': mono,
    };
  }

  /** Only file: URIs with no remote host/credentials are accepted for AUX requests. */
  function validateAuxUri(uri, tabType) {
    if (tabType !== 'fileView') return '';
    if (typeof uri !== 'string' || !uri || uri.length > 4096) return '';
    try {
      var u = new URL(uri);
      if (u.protocol !== 'file:') return '';
      if (u.username || u.password || u.port) return '';
      if (u.hostname && u.hostname !== 'localhost') return '';
      return u.href;
    } catch (e) {
      return '';
    }
  }

  /** Send AGY_DSH_SYNC to the iframe with the current sessionId + theme tokens. */
  function pushSync(win, sessionId, extra) {
    if (!win || typeof win.postMessage !== 'function') return false;
    var tokens = extractAgyThemeTokens();
    try {
      var origin = (typeof window !== 'undefined' && window.location && window.location.origin) || '';
      win.postMessage({ type: 'AGY_DSH_SYNC', conversationId: typeof sessionId === 'string' ? sessionId : '', tokens: tokens }, origin || '*');
      var d = diagObj();
      d.themeSyncs = (d.themeSyncs || 0) + 1;
      d.lastSyncOrigin = origin || '*';
      d.lastSyncSession = typeof sessionId === 'string' ? sessionId : '';
      if (extra) note('state', extra);
      return true;
    } catch (e) {
      note('lastError', errText(e));
      return false;
    }
  }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function loaderLoad(spec) {
    loader.load(spec);
  }

  loaderLoad({
    id: 'dsh-agy-native',
    factory: function factory(require) {
      var React = require('react');
      if (!React || typeof React.createElement !== 'function') throw new Error('dsh-agy-native: React is unavailable');
      var useEffect = React.useEffect;
      var useRef = React.useRef;
      var useCallback = React.useCallback;
      var createElement = React.createElement;

      function AgySwarmPanel(props) {
        var sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : '';
        var iframeRef = useRef(null);
        var initialConvRef = useRef(sessionId);
        var sessionRef = useRef(sessionId);
        sessionRef.current = sessionId;

        var syncIframe = useCallback(function () {
          var frame = iframeRef.current;
          var win = frame && frame.contentWindow;
          if (!win) return;
          pushSync(win, sessionRef.current || '', 'synced');
        }, []);

        // Re-send whenever the host's active session changes (src stays fixed).
        useEffect(function () {
          syncIframe();
        }, [sessionId, syncIframe]);

        useEffect(function () {
          function onMessage(ev) {
            var frame = iframeRef.current;
            if (!frame || !frame.contentWindow) return;
            // Strict same-window + same-origin verification: no wildcard trust.
            if (!ev || ev.source !== frame.contentWindow) return;
            var origin = (typeof window !== 'undefined' && window.location && window.location.origin) || '';
            if (origin && ev.origin !== origin) return;
            var data = ev.data;
            if (!isPlainObject(data)) return;

            if (data.type === 'AGY_DSH_IFRAME_READY') {
              syncIframe();
              return;
            }
            if (data.type === 'AGY_DSH_OPEN_SESSION') {
              var id = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
              if (!SAFE_ID_RE.test(id)) {
                note('lastError', 'rejected session id from iframe');
                return;
              }
              if (typeof hostOpenConversation === 'function') {
                try {
                  hostOpenConversation(id);
                  note('lastOpenSession', id);
                } catch (e) {
                  note('lastError', errText(e));
                }
              } else {
                note('lastError', 'uiWorkspace.openSession unavailable');
              }
              return;
            }
            if (data.type === 'AGY_DSH_OPEN_AUX') {
              // DSH 0.3.0-rc.2 exposes no host file-viewer seam. Validate the
              // request, record it for diagnostics, and never window.open() an
              // arbitrary URI from the iframe. A host integration may listen for
              // the 'dsh-agy-native:open-file' CustomEvent to open it natively.
              var uri = validateAuxUri(data.uri, data.tabType);
              if (!uri) {
                note('lastError', 'rejected aux uri');
                note('lastAuxRejected', String(data.uri || '').slice(0, 120));
                return;
              }
              var d = diagObj();
              d.lastAux = { uri: uri, at: Date.now() };
              d.auxRequests = (d.auxRequests || 0) + 1;
              try {
                if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                  window.dispatchEvent(new CustomEvent('dsh-agy-native:open-file', { detail: { uri: uri, tabType: 'fileView' } }));
                }
              } catch (e) {
                // standalone/no-DOM environments: diagnostic record is enough
              }
              note('lastError', 'no host file viewer; file open request recorded only');
              return;
            }
          }

          window.addEventListener('message', onMessage);

          var observer = null;
          var MO = typeof window.MutationObserver === 'function' ? window.MutationObserver : (typeof MutationObserver === 'function' ? MutationObserver : null);
          if (MO) {
            try {
              observer = new MO(function () { syncIframe(); });
              var targetHtml = document.documentElement;
              var targetBody = document.body;
              if (targetHtml && targetHtml.nodeType === 1) {
                observer.observe(targetHtml, { attributes: true, attributeFilter: THEME_OBSERVED_ATTRS_HTML.slice() });
              }
              if (targetBody && targetBody.nodeType === 1) {
                observer.observe(targetBody, { attributes: true, attributeFilter: THEME_OBSERVED_ATTRS_BODY.slice() });
              }
            } catch (e) {
              observer = null;
            }
          }

          var mql = null;
          var onScheme = null;
          try {
            if (typeof window.matchMedia === 'function') {
              mql = window.matchMedia('(prefers-color-scheme: dark)');
              onScheme = function () { syncIframe(); };
              if (mql && typeof mql.addEventListener === 'function') mql.addEventListener('change', onScheme);
              else if (mql && typeof mql.addListener === 'function') mql.addListener(onScheme);
            }
          } catch (e) {
            mql = null;
            onScheme = null;
          }

          return function () {
            try { window.removeEventListener('message', onMessage); } catch (e) { /* ignore */ }
            if (observer) { try { observer.disconnect(); } catch (e) { /* ignore */ } }
            if (mql && onScheme) {
              try {
                if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onScheme);
                else if (typeof mql.removeListener === 'function') mql.removeListener(onScheme);
              } catch (e) { /* ignore */ }
            }
          };
        }, [syncIframe]);

        var initial = initialConvRef.current || '';
        var src = initial
          ? BASE_PATH + '/ui?conversationId=' + encodeURIComponent(initial)
          : BASE_PATH + '/ui';
        return createElement('div', { style: { width: '100%', height: '100%', display: 'flex', overflow: 'hidden' } },
          createElement('iframe', {
            ref: iframeRef,
            title: 'Antigravity Swarm Board',
            src: src,
            onLoad: syncIframe,
            sandbox: 'allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox',
            referrerPolicy: 'no-referrer',
            style: { flex: '1 1 auto', width: '100%', height: '100%', border: '0', display: 'block', background: 'transparent' },
          })
        );
      }

      function TabTitle() {
        return createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          createElement('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
            createElement('path', { d: 'M8 1.5 13.5 4.8v6.4L8 14.5 2.5 11.2V4.8L8 1.5Z', stroke: 'currentColor', strokeWidth: 1.3 }),
            createElement('circle', { cx: 8, cy: 8, r: 2.2, fill: 'currentColor' })
          ),
          'Swarm'
        );
      }

      /**
       * Read the active DSH session id from the right-sidebar controller.
       * `sidebarRight.mounted` is an ObservableSnapshot (getSnapshot()), NOT a
       * function and NOT a value with `.id`; call `.getSnapshot()` first.
       */
      function readSessionId(sidebar, sidebarRight) {
        var candidates = [];
        if (sidebar) candidates.push(sidebar.mounted);
        if (sidebarRight) candidates.push(sidebarRight.mounted);
        for (var i = 0; i < candidates.length; i++) {
          var source = candidates[i];
          var value;
          try {
            if (source && typeof source.getSnapshot === 'function') value = source.getSnapshot();
            else if (typeof source === 'function') value = source();
            else value = source;
          } catch (e) {
            note('lastError', errText(e));
            continue;
          }
          // ObservableSnapshot.getSnapshot() returns SessionId (a string) or
          // undefined. Never interpret the snapshot object itself or any plain
          // object with .id/.sessionId as a session id.
          if (typeof value === 'string' && SAFE_ID_RE.test(value)) return value;
        }
        return '';
      }

      function apply(ctx) {
        var diag = diagObj();
        var defaults = {
          tabType: false, opened: false, openedBy: '', openedFor: '', polls: 0, probes: 0,
          claims: 0, lastError: '', themeSyncs: 0, schedule: 'idle', bodies: 0,
        };
        for (var k in defaults) {
          if (Object.prototype.hasOwnProperty.call(defaults, k) && diag[k] === undefined) diag[k] = defaults[k];
        }
        diag.bodies = (diag.bodies || 0) + 1;

        // 1) Sidebar tab slot + title slot (key must equal the tab type id).
        try {
          ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register({
              name: 'sidebar.right.pane.tab',
              key: TAB_ID,
              registrant: 'dsh-agy-native',
              inject: function (sessionId) { return { sessionId: sessionId }; },
            }, AgySwarmPanel);
          });
          ctx.slots.inject('sidebar.right.pane.tab.title', function () {
            return ctx.slots.register({
              name: 'sidebar.right.pane.tab.title',
              key: TAB_ID,
              registrant: 'dsh-agy-native',
            }, TabTitle);
          });
        } catch (e) {
          note('lastError', 'slot registration: ' + errText(e));
        }

        // 2) Real host session opener. `uiWorkspace.openSession(sessionId)` is
        //    the 0.3.0-rc.2 API; call it exactly once per validated request.
        try {
          if (ctx.inject && typeof ctx.inject === 'function') {
            ctx.inject(['uiWorkspace'], function (wCtx) {
              var ws = wCtx && wCtx.uiWorkspace;
              if (!ws || typeof ws.openSession !== 'function') {
                note('lastError', 'uiWorkspace.openSession unavailable');
                return;
              }
              hostOpenConversation = function (targetId) {
                ws.openSession(targetId);
              };
              if (typeof wCtx.effect === 'function') {
                wCtx.effect(function () {
                  return function () { hostOpenConversation = null; };
                }, 'agy-native: swarm conversation opener');
              }
            });
          }
        } catch (e) {
          note('lastError', 'uiWorkspace inject: ' + errText(e));
        }

        // 3) Right-sidebar tab type + explicit one-shot auto-open.
        try {
          if (ctx.inject && typeof ctx.inject === 'function') {
            ctx.inject(['sidebarRight', 'sidebarRightTabs'], function (sCtx) {
              var sidebar = sCtx && sCtx.sidebarRight;
              var tabs = sCtx && sCtx.sidebarRightTabs;
              if (!tabs || typeof tabs.register !== 'function') {
                note('lastError', 'sidebarRightTabs unavailable');
                return;
              }
              note('tabType', true);
              var disposeType = tabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                title: function () { return 'Swarm'; },
                priority: 'extension',
                keepMounted: true,
              });

              var openedEpisode = '';
              var stopped = false;
              var timer = null;
              var checking = false;
              var failures = 0;
              var delay = PROBE_FIRST_MS;
              var openedKeys = Object.create(null);

              function openTabOnce(sid) {
                var key = sid || TAB_KIND;
                if (openedKeys[key]) return false;
                if (!sidebar || typeof sidebar.openTab !== 'function') {
                  note('lastError', 'sidebarRight.openTab unavailable');
                  return false;
                }
                sidebar.openTab(TAB_KIND);
                openedKeys[key] = true;
                note('opened', true);
                note('openedBy', 'probe');
                note('openedFor', sid);
                return true;
              }

              async function tryOpen() {
                if (stopped) return;
                var sid = readSessionId(sidebar, sCtx.sidebarRight);
                if (!sid) {
                  note('schedule', 'waiting-for-session');
                  delay = PROBE_INTERVAL_MS;
                  return;
                }
                diag.probes = (diag.probes || 0) + 1;
                var res = await fetch(BASE_PATH + '?probe=1&sessionId=' + encodeURIComponent(sid), { cache: 'no-store' });
                diag.polls = (diag.polls || 0) + 1;
                if (!res || !res.ok) {
                  failures += 1;
                  delay = Math.min(MAX_BACKOFF_MS, PROBE_INTERVAL_MS * Math.pow(2, Math.min(failures, 3)));
                  note('lastError', 'probe HTTP ' + (res ? res.status : 'none'));
                  return;
                }
                var data = await res.json();
                failures = 0;
                delay = PROBE_INTERVAL_MS;
                note('probe', data && typeof data === 'object' ? {
                  openRequested: data.openRequested === true,
                  swarm: data.swarm || null,
                  member: data.member || null,
                } : null);

                var requested = !!(data && data.openRequested === true);
                if (!requested) {
                  if (openedEpisode.indexOf(sid + ':') === 0) openedEpisode = '';
                  note('schedule', 'idle');
                  return;
                }
                // Only the coordinator's session drives the panel auto-open.
                if (data.member && data.member !== 'coordinator') {
                  note('schedule', 'not-coordinator');
                  return;
                }
                var episodeKey = sid + ':' + (data.openRequestId !== undefined && data.openRequestId !== null ? String(data.openRequestId) : 'boolean');
                if (openedEpisode === episodeKey) return;

                var claimRes = await fetch(BASE_PATH + '/api/open-claim', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ conversationId: sid }),
                  cache: 'no-store',
                });
                if (!claimRes || !claimRes.ok) {
                  note('lastError', 'claim HTTP ' + (claimRes ? claimRes.status : 'none'));
                  openedEpisode = episodeKey;
                  return;
                }
                var claim = await claimRes.json();
                note('claim', claim && typeof claim === 'object' ? claim : null);
                if (!claim || claim.claimed !== true) {
                  // Already claimed by another window/tab: don't spin; wait for reset.
                  openedEpisode = episodeKey;
                  return;
                }
                diag.claims = (diag.claims || 0) + 1;
                if (openedKeys[sid]) {
                  // This window already opened the tab for this session once;
                  // never call openTab again for the same session.
                  openedEpisode = episodeKey;
                  note('schedule', 'already-open');
                  return;
                }
                if (openTabOnce(sid)) {
                  openedEpisode = episodeKey;
                  note('schedule', 'opened');
                } else {
                  // Claim consumed but no way to open: don't spin on the same episode.
                  openedEpisode = episodeKey;
                }
              }

              function onVisibility() {
                if (stopped) return;
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
                if (timer) {
                  try { clearTimeout(timer); } catch (e) { /* ignore */ }
                  timer = setTimeout(loop, 50);
                }
              }

              function loop() {
                if (stopped) return;
                timer = null;
                var hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
                if (hidden) {
                  note('schedule', 'hidden');
                } else if (!checking) {
                  checking = true;
                  Promise.resolve().then(tryOpen).catch(function (error) {
                    failures += 1;
                    delay = Math.min(MAX_BACKOFF_MS, PROBE_INTERVAL_MS * Math.pow(2, Math.min(failures, 3)));
                    note('lastError', errText(error));
                  }).then(function () {
                    checking = false;
                    if (!stopped) {
                      timer = setTimeout(loop, delay);
                    }
                  });
                  return;
                }
                timer = setTimeout(loop, hidden ? HIDDEN_INTERVAL_MS : delay);
              }

              // Expose a manual check for tests/diagnostics (same code path as the loop).
              diag.check = function () { return tryOpen(); };
              diag.readSessionId = function () { return readSessionId(sidebar, sCtx.sidebarRight); };

              if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', onVisibility);
              }
              timer = setTimeout(loop, PROBE_FIRST_MS);

              if (typeof sCtx.effect === 'function') {
                sCtx.effect(function () {
                  return function () {
                    stopped = true;
                    if (timer) {
                      try { clearTimeout(timer); } catch (e) { /* ignore */ }
                      timer = null;
                    }
                    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                      try { document.removeEventListener('visibilitychange', onVisibility); } catch (e) { /* ignore */ }
                    }
                    try { if (typeof disposeType === 'function') disposeType(); } catch (e) { /* ignore */ }
                  };
                }, 'agy-native: swarm tab auto-open');
              }
            });
          }
        } catch (e) {
          note('lastError', 'sidebarRightTabs inject: ' + errText(e));
        }
      }

      return {
        inject: ['slots'],
        Panel: AgySwarmPanel,
        TabTitle: TabTitle,
        extractAgyThemeTokens: extractAgyThemeTokens,
        validateAuxUri: validateAuxUri,
        apply: apply,
      };
    },
  });
})();
