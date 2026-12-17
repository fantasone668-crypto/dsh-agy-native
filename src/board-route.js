/**
 * Authentic Antigravity `swarm_board` Sidecar Adapter for DSH.
 *
 * Serves AGY's untouched `swarm_board` static frontend (`index.html`, `styles.css`,
 * `hive.css`, `gif.js`, `hive.js`, `app.js`, `narrator_bootstrap.js`), injects
 * `/preload.js` (`window.sidecar` + DSH theme/session sync), and implements the
 * exact `/api/swarm` and `/api/frame` protocol from AGY's `main.mjs` + `channels.mjs`.
 *
 * DSH 0.3.0-rc.2 `connection.fetch.register(route)` takes one exact-pathname
 * `{ path, methods, requestBody, fetch }` route per URL (rpc.ts/rpc-host.ts).
 * `registerBoardRoute` therefore registers one route per panel URL below.
 *
 * @module dsh-agy-native/board-route
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeGet } from './host.js';
import {
  activeAt,
  ALL,
  channelMentions,
  channelOf,
  channelRegistry,
  channelsAt,
  controlOf,
  currentChannels,
  effectiveChannels,
  MAIN,
  memberView,
  mentionsOf,
  visibleUnread,
} from '../sidecar/channels.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIDECAR_DIR = resolvePath(__dirname, '..', 'sidecar');
export const BASE_PATH = '/api/agy-native-swarm';

const SAFE_ID_RE = /^[a-z0-9_-]{3,128}$/i;
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const VIEW_MAX_BYTES = 64 * 1024;
const STUCK_MS = 10 * 60 * 1000;
// Accepts POSIX absolute paths and Windows drive paths (forward or back slashes).
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?((?:[A-Za-z]:[\\/]|\/)[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;
const MAX_POSTED_FRAMES = 24;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BOARD_READ_BYTES = 4 * 1024 * 1024;
const MAX_RAW_FIELD_CHARS = 256 * 1024;
const MAX_ETAG_CHARS = 256;
const FRAME_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const VIEW_LISTS = ['attention', 'workstreams', 'milestones', 'risks'];
const MAX_FILE_ACTIONS = 64;
const URL_HOSTS = ['docs.google.com', 'github.com'];
const NOSNIFF = { 'X-Content-Type-Options': 'nosniff' };

/** The 20 host theme tokens the iframe accepts (must match client.js). */
export const THEME_TOKEN_NAMES = Object.freeze([
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--card-border',
  '--border',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--error',
  '--placeholder',
  '--code-foreground',
  '--ring',
  '--font-family',
  '--editor-font-family',
]);

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/hive.css': ['hive.css', 'text/css; charset=utf-8'],
  '/gif.js': ['gif.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/narrator_bootstrap.js': ['narrator_bootstrap.js', 'text/plain; charset=utf-8'],
};

function hashText(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex');
}

function statOf(filePath) {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, ctime: s.ctimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, ctime: 0, size: -1, ino: 0 };
  }
}

function statKey(s) {
  return `${s.size}:${s.mtime}:${s.ctime}:${s.ino}`;
}

const fileCache = new Map();
/**
 * Read a text file with a cache keyed by size+mtime+ctime+inode (NOT mtime:size
 * alone: a same-size rewrite within the same mtime tick still bumps ctime) and
 * expose a content SHA-1 for ETags.
 */
function readCached(filePath, maxBytes = Infinity) {
  const s = statOf(filePath);
  if (s.size < 0) {
    fileCache.delete(filePath);
    return { text: null, hash: '', ...s };
  }
  if (s.size > maxBytes) return { text: null, hash: '', tooLarge: true, ...s };
  const key = statKey(s);
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) return { text: hit.text, hash: hit.hash, ...s };
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    fileCache.delete(filePath);
    return { text: null, hash: '', ...s };
  }
  const hash = hashText(text);
  if (fileCache.size > 256) fileCache.clear();
  fileCache.set(filePath, { key, text, hash });
  return { text, hash, ...s };
}

/** Read the trailing `maxBytes` of a file (for oversized boards; drops a torn head line). */
function readTail(filePath, maxBytes) {
  const s = statOf(filePath);
  if (s.size < 0) return { text: null, hash: '', ...s };
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const len = Math.min(s.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const start = s.size - len;
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    const text = buf.subarray(0, off).toString('utf8');
    return { text, hash: hashText(text), truncated: s.size > maxBytes, ...s };
  } catch {
    return { text: null, hash: '', ...s };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function parseJsonSafe(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function parseBoard(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m === 'object') out.push(m);
    } catch {
      // Torn trailing line settles on the next poll; head must never regress because of it.
    }
  }
  return out;
}

function roleOf(name, m) {
  const r = typeof m?.role === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r || 'worker';
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== 'worker' && r !== 'coordinator') || ROLE_WORKER_RE.test(String(name ?? '')));
}

function narratorRank(name, m) {
  if (roleOf(name, m) !== 'narrator') return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster) {
  let live = null;
  let dead = null;
  for (const [name, m] of Object.entries(roster.members || {})) {
    if (!m || typeof m !== 'object') continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead)?.name || null;
}

function narratorStateOf(m) {
  if (!m) return 'absent';
  if (m.killed) return 'killed';
  if (m.failure) return 'paused';
  return m.status === 'waiting' ? 'waiting' : 'working';
}

function boardTimeMs(t) {
  const ms = t ? Date.parse(String(t).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** null/undefined/'' fall back; explicit 0 (or any finite number) is preserved. */
function seqOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const viewJsonCache = new Map();
function parseViewJson(id, f) {
  if (f.size < 0) {
    viewJsonCache.delete(id);
    return { json: null, mtime: 0, error: '' };
  }
  const key = f.tooLarge ? `too-large:${f.size}:${f.mtime}` : `${f.hash || 'none'}:${f.size}`;
  let c = viewJsonCache.get(id);
  if (!c || c.key !== key) {
    let parsed = null;
    let error = '';
    if (f.tooLarge) {
      error = 'too_large';
    } else {
      try {
        const v = JSON.parse(f.text ?? '');
        if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v;
        else error = 'invalid';
      } catch {
        error = 'invalid';
      }
    }
    c = { key, error, good: parsed ? { json: parsed, mtime: f.mtime } : c?.good || null };
    viewJsonCache.set(id, c);
  }
  return { json: c.good?.json || null, mtime: c.good?.mtime || 0, error: c.error };
}

function readView(id, dir) {
  const jf = readCached(join(dir, 'view.json'), VIEW_MAX_BYTES);
  const hf = readCached(join(dir, 'view.html'), VIEW_MAX_BYTES);
  const { json, mtime, error } = parseViewJson(id, jf);
  let htmlError = '';
  if (hf.tooLarge) htmlError = 'too_large';
  else if (hf.size >= 0 && !hf.text?.trim()) htmlError = 'empty';
  const jKey = jf.size < 0 ? 'none' : `${jf.hash || 'none'}:${jf.size}`;
  const hKey = hf.size < 0 ? 'none' : `${hf.hash || 'none'}:${hf.size}`;
  return {
    etag: `${dir}|${jKey}|${hKey}`,
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      dir,
      source: 'swarm',
      json,
      jsonMtime: mtime,
      jsonError: error,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? '' : `${dir}|${hKey}`,
      htmlMtime: hf.size < 0 ? 0 : hf.mtime,
      htmlError,
    },
    rawJson: jf.text || '',
  };
}

/**
 * Resolve a candidate absolute path inside one of `allowedRoots` after realpath.
 * Returns `{ ok: true, real, size }` or `{ ok: false, reason: 'bad'|'missing'|'forbidden' }`.
 */
function canonicalAllowedFile(target, allowedRoots) {
  if (typeof target !== 'string' || !target || target.length > 4096) return { ok: false, reason: 'bad' };
  if (/^[\\/]{2}/.test(target)) return { ok: false, reason: 'bad' }; // UNC / \\?\ device paths
  if (!isAbsolute(target)) return { ok: false, reason: 'bad' };
  if (/[%\0]/.test(target)) return { ok: false, reason: 'bad' };
  if (target.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return { ok: false, reason: 'bad' };
  let real;
  let st;
  try {
    real = realpathSync(target);
    st = statSync(real);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!st.isFile()) return { ok: false, reason: 'missing' };
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root) continue;
    let realRoot;
    try {
      realRoot = realpathSync(root);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    const prefix = fold(realRoot).endsWith(sep) ? fold(realRoot) : fold(realRoot) + sep;
    if (fold(real).startsWith(prefix)) return { ok: true, real, size: st.size };
  }
  return { ok: false, reason: 'forbidden' };
}

/** Member workspaces recorded by the host (isolated worktrees). Never the general cwd. */
function memberWorkspaceRoots(saved) {
  const roots = [];
  for (const m of Object.values(saved?.members || {})) {
    if (!m || typeof m !== 'object') continue;
    for (const cand of [m.workspace, m.workspaceMeta?.path]) {
      if (typeof cand === 'string' && cand && isAbsolute(cand) && !/^[\\/]{2}/.test(cand)) roots.push(cand);
    }
  }
  return roots;
}

/** Allowed roots: the swarm directory itself plus member workspaces from members.json. */
function allowedRootsFor(dir, saved) {
  return [dir, ...memberWorkspaceRoots(saved)];
}

function allowedFilesOf(allowedRoots, json) {
  const out = {};
  if (!json) return out;
  let seen = 0;
  for (const list of VIEW_LISTS) {
    if (!Array.isArray(json[list])) continue;
    for (const item of json[list]) {
      if (!Array.isArray(item?.actions)) continue;
      for (const a of item.actions) {
        if (a?.type !== 'file' || typeof a.target !== 'string' || Object.hasOwn(out, a.target)) continue;
        if (++seen > MAX_FILE_ACTIONS) return out;
        const canon = canonicalAllowedFile(a.target, allowedRoots);
        if (canon.ok) out[a.target] = pathToFileURL(canon.real).href;
      }
    }
  }
  return out;
}

function postedFrames(roster, msgs) {
  const out = new Map();
  for (const m of msgs) {
    const who = roster.members?.[m.agent];
    if (!who || who.role === 'coordinator' || isRoleWorker(m.agent, who)) continue;
    for (const g of String(m.text ?? '').matchAll(SHOT_RE)) {
      out.delete(g[1]);
      out.set(g[1], { path: g[1], seq: Number(m.seq) || 0, caption: String(g[2] || '').slice(0, 80) });
    }
  }
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

function isStuckMember(m, now) {
  return Boolean(!m.failure && m.status === 'working' && Number(m.transcriptMtime) > 0 && now - m.transcriptMtime > STUCK_MS);
}

function systemAttention(members, now) {
  const out = [];
  for (const m of members) {
    if (m.killed || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      out.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: last step failed (${m.failure.kind === 'quota' ? 'quota' : 'error'})`,
        detail: m.failure.text,
      });
    } else if (isStuckMember(m, now)) {
      out.push({
        id: `sys-${m.name}-stuck`,
        kind: 'stuck',
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: no progress, and not waiting on the board`,
        detail: '',
        since: m.transcriptMtime,
      });
    }
  }
  return out;
}

function channelAddressees(roster, names, msgs, channels) {
  if (!channels.length || !msgs.some((m) => String(m.text ?? '').includes('@#'))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map(
    names.map((n) => {
      const m = roster.members[n];
      const role = typeof m.role === 'string' ? m.role : '';
      const current = currentChannels(n, Array.isArray(m.channels) ? m.channels : null, msgs);
      return [n, channelsAt(n, current, msgs).map((set) => effectiveChannels(role, set, n))];
    }),
  );
  return (i, text) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN && active[i]?.(c));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)[i];
      return set.includes(ALL) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

/** Lower-case channel names on both sides so "Frontend" and "frontend" merge into one. */
function mergeChannels(logChans, savedChannels) {
  const byName = new Map();
  for (const c of logChans) {
    const name = String(c?.name || c?.id || '').trim().toLowerCase();
    if (!name || name === MAIN) continue;
    const prev = byName.get(name);
    byName.set(name, { ...(prev || {}), ...c, name });
  }
  if (Array.isArray(savedChannels)) {
    for (const c of savedChannels) {
      const name = String(c?.name || c?.id || '').trim().toLowerCase();
      if (!name || name === MAIN) continue;
      const prev = byName.get(name);
      byName.set(name, {
        name,
        topic: typeof c.topic === 'string' ? c.topic : prev?.topic || '',
        created_by: typeof c.created_by === 'string' && c.created_by ? c.created_by : prev?.created_by || 'coordinator',
        archived: Boolean(c.archived ?? prev?.archived),
      });
    }
  }
  return [...byName.values()];
}

function unseenBy(snap, member) {
  const me = member && snap.channels ? snap.members.find((m) => m.name === member) : null;
  if (!me) return {};
  const { visible } = memberView(me.name, me.role, me.channels, snap.messages, snap.channels);
  return { unseen: snap.messages.filter((_, i) => !visible[i]).map((m) => m.seq) };
}

/**
 * Resolve any DSH session ID (coordinator OR spawned worker/narrator) to its
 * owning swarm ID and member name.
 */
export function resolveSwarmConversation(swarmRootDir, conv) {
  if (!conv || !SAFE_ID_RE.test(conv)) return { swarm: null, member: null, dir: null };
  const ownDir = join(swarmRootDir, conv);
  if (existsSync(join(ownDir, 'members.json')) || existsSync(join(ownDir, 'board.jsonl'))) {
    const saved = parseJsonSafe(readCached(join(ownDir, 'members.json')).text || '');
    const active = Boolean(saved?.enabled) || existsSync(join(ownDir, 'board.jsonl')) || Object.keys(saved?.members || {}).length > 0;
    if (active) {
      const matched = Object.entries(saved?.members || {}).find(
        ([, m]) => (m?.conversation_id || m?.sessionId) === conv,
      )?.[0];
      return { swarm: conv, member: matched || 'coordinator', dir: ownDir };
    }
  }

  let subdirs = [];
  try {
    subdirs = readdirSync(swarmRootDir);
  } catch {
    return { swarm: null, member: null, dir: null };
  }
  for (const id of subdirs) {
    if (!SAFE_ID_RE.test(id)) continue;
    const d = join(swarmRootDir, id);
    const saved = parseJsonSafe(readCached(join(d, 'members.json')).text || '');
    if (!saved?.members || typeof saved.members !== 'object') continue;
    for (const [mName, m] of Object.entries(saved.members)) {
      if ((m?.conversation_id || m?.sessionId) === conv) {
        return { swarm: id, member: mName, dir: d };
      }
    }
  }
  return { swarm: null, member: null, dir: null };
}

function liveStateOf(ctx, convId, fallbackState, killed) {
  if (killed || fallbackState === 'killed') return 'killed';
  const agentsSvc = safeGet(ctx, 'agents');
  if (convId && agentsSvc && typeof agentsSvc.get === 'function') {
    try {
      const live = agentsSvc.get(convId);
      if (live) return live.status === 'running' ? 'working' : 'waiting';
    } catch {
      // ignore lookup error
    }
  }
  return fallbackState === 'working' ? 'working' : 'waiting';
}

/** Bound a raw field and append a truncation marker so the Raw tab is honest about what it shows. */
function capRawField(text, tail = false) {
  const s = String(text ?? '');
  if (s.length <= MAX_RAW_FIELD_CHARS) return { text: s, truncated: false };
  const marker = tail
    ? `\n… [dsh-agy-native: truncated, showing the last ${MAX_RAW_FIELD_CHARS} chars of ${s.length}]`
    : `\n… [dsh-agy-native: truncated, showing the first ${MAX_RAW_FIELD_CHARS} chars of ${s.length}]`;
  const keep = Math.max(0, MAX_RAW_FIELD_CHARS - marker.length);
  return { text: (tail ? s.slice(-keep) : s.slice(0, keep)) + marker, truncated: true };
}

/**
 * Build an authentic AGY `swarm_board` snapshot for `dir` (`<swarmRootDir>/<swarmId>`).
 */
export function buildAgSnapshot(dir, swarmId, { ctx = null, allowedRoots = null, now = Date.now() } = {}) {
  const membersFile = readCached(join(dir, 'members.json'));
  const boardPath = join(dir, 'board.jsonl');
  let boardFile = readCached(boardPath, MAX_BOARD_READ_BYTES);
  let boardTruncated = false;
  if (boardFile.tooLarge) {
    boardTruncated = true;
    const tail = readTail(boardPath, MAX_BOARD_READ_BYTES);
    let text = tail.text || '';
    const nl = text.indexOf('\n');
    if (nl >= 0) text = text.slice(nl + 1); // drop the torn first line of the tail window
    boardFile = { ...boardFile, ...tail, tooLarge: false, text, hash: hashText(text) };
  }
  const boardText = boardFile.text || '';
  const saved = parseJsonSafe(membersFile.text || '') || { title: '', members: {}, channels: [] };
  const msgs = parseBoard(boardText);

  // Head must be monotonic even when the trailing line is torn, seq gaps exist, or the tail was windowed.
  let lastSeq = 0;
  let maxSeq = 0;
  for (const m of msgs) {
    const s = Number(m?.seq);
    if (Number.isFinite(s) && s > 0) {
      lastSeq = s;
      if (s > maxSeq) maxSeq = s;
    }
  }
  const savedSeq = Number(saved.seq);
  const head = Math.max(lastSeq, maxSeq, Number.isFinite(savedSeq) ? savedSeq : 0, 0);

  // Ensure coordinator is always represented in roster.members so AGY's
  // mentionsOf(), Members tab, and Honeycomb Hive hub work identically to AGY Go boards.
  const normalizedMembers = {};
  const coordSaved = saved.members?.coordinator;
  normalizedMembers.coordinator = {
    ...(coordSaved && typeof coordSaved === 'object' ? coordSaved : {}),
    name: 'coordinator',
    conversation_id: coordSaved?.conversation_id || coordSaved?.sessionId || swarmId,
    role: 'coordinator',
    killed: false,
    last_read_seq: seqOr(coordSaved?.last_read_seq ?? coordSaved?.lastReadSeq, head),
    channels: ['*'],
  };

  for (const [n, m] of Object.entries(saved.members || {})) {
    if (!m || typeof m !== 'object' || n === 'coordinator') continue;
    const convId = m.conversation_id || m.sessionId || '';
    normalizedMembers[n] = {
      ...m,
      name: n,
      conversation_id: convId,
      last_read_seq: seqOr(m.last_read_seq ?? m.lastReadSeq, 0),
      killed: Boolean(m.killed || m.state === 'killed'),
      workspace_mode: m.workspace_mode || m.workspaceMode || '',
      workspace: m.workspace || m.workspaceMeta?.path || '',
    };
  }

  const roster = { title: saved.title || '', members: normalizedMembers };
  const names = Object.keys(roster.members);
  const liveStatuses = new Map(
    names.map((n) => {
      const m = roster.members[n];
      return [n, liveStateOf(ctx, m.conversation_id, m.state || m.status, m.killed)];
    }),
  );
  const liveKey = names.map((n) => `${n}:${liveStatuses.get(n)}:${roster.members[n].activity || ''}`).join(',');

  const nowMs = Number.isFinite(now) ? now : Date.now();
  const vf = readView(swarmId, dir);
  const posted = postedFrames(roster, msgs);
  const pf = readCached(join(dir, 'plan.json'), VIEW_MAX_BYTES);
  let plan = null;
  if (pf.size >= 0 && !pf.tooLarge) {
    const parsedPlan = parseJsonSafe(pf.text || '');
    if (parsedPlan && !Array.isArray(parsedPlan)) plan = parsedPlan;
  }

  const roots = allowedRoots || allowedRootsFor(dir, saved);
  const allowedFiles = allowedFilesOf(roots, vf.view.json);

  const posts = new Map();
  const edges = new Map();
  const channels = mergeChannels(channelRegistry(msgs), Array.isArray(saved.channels) ? saved.channels : []);
  const byChannel = channelAddressees(roster, names, msgs, channels);

  const messages = msgs.map((m, i) => {
    const seq = Number(m.seq) || 0;
    const agent = String(m.agent ?? '');
    const text = String(m.text ?? '');
    const time = m.time || '';
    const ts = boardTimeMs(time);
    const channel = channelOf(m);
    const control = controlOf(m);
    const chanFields = { ...(channel !== MAIN ? { channel } : {}), ...(control ? { control } : {}) };
    if (control) return { seq, agent, text, time, ts, mentions: [], all: false, ...chanFields };

    const { mentions, all } = mentionsOf(text, names);
    const ch = byChannel ? byChannel(i, text) : null;
    const viaChannel = ch ? ch.members.filter((n) => n !== agent && !mentions.includes(n)) : [];
    const chanMentionFields = ch?.channels.length ? { channel_mentions: ch.channels, via_channel: viaChannel } : {};

    const p = posts.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    posts.set(agent, { posts: p.posts + 1, lastPostSeq: seq, lastPostTime: time, lastPostTs: ts });

    if (!isRoleWorker(agent, roster.members[agent])) {
      const direct = new Set([...mentions, ...viaChannel]);
      const targets = new Set(all ? names : mentions);
      for (const n of direct) targets.add(n);
      targets.delete(agent);
      for (const to of targets) {
        if (isRoleWorker(to, roster.members[to])) continue;
        const key = `${agent}\0${to}`;
        const e = edges.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
        e.count += 1;
        if (direct.has(to)) e.direct += 1;
        else e.viaAll += 1;
        edges.set(key, e);
      }
    }
    return { seq, agent, text, time, ts, mentions, all, ...chanFields, ...chanMentionFields };
  });

  const members = names.map((name) => {
    const m = roster.members[name];
    const last = Number(m.last_read_seq) || 0;
    const role = roleOf(name, m);
    const status = liveStatuses.get(name) || 'waiting';
    let unread = Math.max(0, head - last);
    let chanFields = {};
    if (channels.length) {
      const storedRole = typeof m.role === 'string' ? m.role : '';
      const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      unread = visibleUnread(name, storedRole, current, msgs, last, channels);
      chanFields = { channels: effectiveChannels(storedRole, current, name).filter((c) => typeof c === 'string') };
    }
    return {
      name,
      conversation_id: m.conversation_id || '',
      model: m.model || '',
      role,
      wake_mode: status === 'waiting' ? 'mentions' : 'working',
      status,
      wait_since: Number(m.wait_since) || 0,
      last_read_seq: last,
      unread,
      last_nudged_seq: Number(m.last_nudged_seq) || 0,
      last_park_blocked_seq: Number(m.last_park_blocked_seq) || 0,
      killed: Boolean(m.killed),
      steps: Number(m.steps) || 0,
      activity: status === 'working' ? String(m.activity || '') : '',
      activityKind: m.activityKind || (m.activity ? 'tool' : ''),
      replied: Boolean(m.replied),
      replyAsk: String(m.replyAsk || ''),
      narrator: narratorRank(name, m) >= 0,
      roleWorker: isRoleWorker(name, m),
      failure: m.failure || null,
      transcriptMtime: Number(m.transcriptMtime) || 0,
      ...(m.workspace_mode && m.workspace_mode !== 'inherit' ? { workspace_mode: m.workspace_mode } : {}),
      ...(m.workspace ? { workspace: m.workspace } : {}),
      ...(posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null }),
      ...chanFields,
    };
  });

  members.sort(
    (a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name),
  );

  const narratorName = pickNarrator(roster);
  const nm = narratorName ? members.find((m) => m.name === narratorName) : null;
  const narratorState = narratorStateOf(nm);

  // Time-derived stuck attention is part of the ETag so a crossing invalidates `unchanged`.
  const stuckBits = members.map((m) => (isStuckMember(m, nowMs) ? '1' : '0')).join('');
  const sourceKey = `${membersFile.hash || 'none'}:${membersFile.size}|${boardFile.hash || 'none'}:${boardFile.size}|${saved.seq ?? ''}`;
  const planKey = pf.size >= 0 ? `${pf.hash || 'none'}:${pf.size}` : '-';
  const etagSeed = [sourceKey, roster.title, liveKey, vf.etag, planKey, Object.keys(allowedFiles).join('\0'), stuckBits].join('|');
  const etag = `s1-${hashText(etagSeed)}`;

  const rawMembers = capRawField(membersFile.text || '', false);
  const rawBoard = capRawField(boardText, true);
  const rawView = capRawField(vf.rawJson || '', false);

  return {
    id: swarmId,
    title: roster.title,
    dir,
    etag,
    head,
    members,
    messages,
    ...(channels.length ? { channels } : {}),
    edges: [...edges.values()],
    narrator: nm
      ? {
          name: nm.name,
          conversation_id: nm.conversation_id,
          state: narratorState,
          reason: nm.failure?.kind || '',
          detail: nm.failure?.text || '',
          last_read_seq: nm.last_read_seq,
          transcriptMtime: nm.transcriptMtime,
        }
      : null,
    narratorState,
    view: vf.view,
    ...(plan ? { plan } : {}),
    ...(posted.length ? { frames: posted } : {}),
    builtinOverview: true,
    graphTab: true,
    rawTab: true,
    allowedFiles,
    urlHosts: URL_HOSTS,
    systemAttention: systemAttention(members, nowMs),
    ...(boardTruncated ? { boardTruncated: true } : {}),
    raw: {
      members: rawMembers.text,
      board: rawBoard.text,
      view: rawView.text,
    },
    rawTruncated: { members: rawMembers.truncated, board: boardTruncated || rawBoard.truncated, view: rawView.truncated },
  };
}

/**
 * Backwards-compatible snapshot helper used by `test/suite.test.mjs`.
 * The swarm id is the directory name; the DSH session id is only metadata.
 */
export async function readBoardSnapshot(dir, sessionId) {
  const membersPath = join(dir, 'members.json');
  let saved = null;
  try {
    saved = JSON.parse(await readFile(membersPath, 'utf8'));
  } catch {
    // none yet
  }
  const snap = buildAgSnapshot(dir, basename(String(dir)));
  const active = Boolean(saved?.enabled) || snap.messages.length > 0 || Object.keys(saved?.members || {}).length > 0;
  return {
    sessionId,
    swarm: active,
    enabled: Boolean(saved?.enabled),
    ...snap,
  };
}

function renderIndexHtml() {
  const raw = readCached(join(SIDECAR_DIR, 'index.html')).text || '';
  return raw
    .replace('href="/styles.css"', `href="${BASE_PATH}/styles.css"`)
    .replace('href="/hive.css"', `href="${BASE_PATH}/hive.css"`)
    .replace('src="/preload.js"', `src="${BASE_PATH}/preload.js"`)
    .replace('src="/gif.js"', `src="${BASE_PATH}/gif.js"`)
    .replace('src="/hive.js"', `src="${BASE_PATH}/hive.js"`)
    .replace('src="/app.js"', `src="${BASE_PATH}/app.js"`);
}

function renderHiveJs() {
  const raw = readCached(join(SIDECAR_DIR, 'hive.js')).text || '';
  return raw.replaceAll('`/api/frame?', `\`${BASE_PATH}/api/frame?`);
}

/**
 * Preload injected before AGY's untouched app.js. It owns the DSH-side bridge:
 * - same-origin + source-checked AGY_DSH_SYNC (token allowlist, no url()/expression)
 * - explicit targetOrigin on every parent postMessage
 * - strict file:// validation for AGY_DSH_OPEN_AUX requests
 * - visibility-aware fetch gating and in-flight coalescing for `/api/swarm`
 */
export function renderPreloadJs() {
  return `(() => {
  const BASE = ${JSON.stringify(BASE_PATH)};
  const ORIGIN = window.location && window.location.origin && window.location.origin !== 'null' ? window.location.origin : '';
  const TARGET_ORIGIN = ORIGIN || '*';
  const ID_RE = /^[a-z0-9_-]{3,128}$/i;
  const TOKEN_ALLOW = new Set(${JSON.stringify([...THEME_TOKEN_NAMES])});
  const params = new URLSearchParams(location.search);
  const cleanId = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : '');
  let currentConv = cleanId(params.get('conversationId'));

  function rewriteUrl(input) {
    const s = String(input || '');
    if (s.startsWith('/api/swarm')) return BASE + s;
    if (s === '/narrator_bootstrap.js' || s.startsWith('/narrator_bootstrap.js?')) return BASE + s;
    if (s.startsWith('/api/frame')) return BASE + s;
    return s;
  }

  function unsafeValue(s) {
    if (s.length > 300) return true;
    if (/[;{}<>]/.test(s)) return true;
    if (s.indexOf('\\\\') !== -1) return true;
    if (/url\\s*\\(/i.test(s)) return true;
    if (/expression\\s*\\(/i.test(s)) return true;
    if (/@import|javascript:/i.test(s)) return true;
    return false;
  }

  function applyTokens(tokens) {
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return;
    const rootStyle = document.documentElement.style;
    for (const k of Object.keys(tokens)) {
      if (!TOKEN_ALLOW.has(k)) continue;
      const v = tokens[k];
      if (typeof v !== 'string') continue;
      const s = v.trim();
      if (!s || unsafeValue(s)) continue;
      rootStyle.setProperty(k, s);
    }
  }

  function postToHost(msg) {
    try {
      if (window.parent) window.parent.postMessage(msg, TARGET_ORIGIN);
    } catch {}
  }

  const nativeFetch = window.fetch.bind(window);
  const inFlight = new Map();
  let visibleWaiters = [];
  // document.visibilityState inside an iframe only reflects the *top-level*
  // page. A keep-mounted panel tab hidden behind another tab still reports
  // "visible", so also observe whether this document is actually on screen.
  let onScreen = true;
  function isHidden() { return Boolean(document.hidden) || onScreen === false; }
  function wakeVisible() {
    if (isHidden()) return;
    const waiters = visibleWaiters;
    visibleWaiters = [];
    for (const wake of waiters) { try { wake(); } catch {} }
  }
  try {
    if (typeof window.IntersectionObserver === 'function' && document.documentElement) {
      const io = new window.IntersectionObserver((entries) => {
        if (!entries || !entries.length) return;
        const last = entries[entries.length - 1];
        onScreen = last ? Boolean(last.isIntersecting) : true;
        wakeVisible();
      });
      io.observe(document.documentElement);
    }
  } catch {}

  // The untouched AGY app.js polls /api/swarm every 1.5-3s. Pause that polling
  // while the tab is hidden or off screen (the pending request resolves when
  // it becomes visible again), and coalesce identical concurrent GETs into one
  // network request.
  function gatedFetch(input, init) {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
    const method = String((init && init.method) || 'GET').toUpperCase();
    const isSwarmGet = method === 'GET' && url.startsWith(BASE + '/api/swarm?');
    if (!isSwarmGet) return nativeFetch(input, init);
    if (inFlight.has(url)) return inFlight.get(url);
    const run = () => {
      const entry = nativeFetch(input, init);
      inFlight.set(url, entry);
      const cleanup = () => { if (inFlight.get(url) === entry) inFlight.delete(url); };
      entry.then(cleanup, cleanup);
      return entry;
    };
    let pending;
    if (isHidden()) {
      pending = new Promise((resolve) => { visibleWaiters.push(() => resolve(run())); });
    } else {
      pending = run();
    }
    return pending;
  }

  if (window.fetch) window.fetch = gatedFetch;
  document.addEventListener('visibilitychange', wakeVisible);

  window.sidecar = {
    get conversationId() {
      return currentConv;
    },
    set conversationId(v) {
      currentConv = cleanId(String(v || ''));
    },
    fetch(path, init) {
      const rewritten = rewriteUrl(path);
      if (window.fetch) return window.fetch(rewritten, init);
      return nativeFetch(rewritten, init);
    },
    ui: {
      toggleConversation(convId) {
        const id = cleanId(String(convId || ''));
        if (!id) return;
        postToHost({ type: 'AGY_DSH_OPEN_SESSION', sessionId: id });
      },
      toggleAuxPane(opts) {
        try {
          if (!opts || typeof opts !== 'object' || opts.tabType !== 'fileView') return;
          if (typeof opts.uri !== 'string' || opts.uri.length > 4096) return;
          const u = new URL(opts.uri);
          if (u.protocol !== 'file:') return;
          if (u.username || u.password || u.port) return;
          if (u.hostname && u.hostname !== 'localhost') return;
          postToHost({ type: 'AGY_DSH_OPEN_AUX', tabType: 'fileView', uri: u.href });
        } catch {}
      },
    },
  };

  window.addEventListener('message', (ev) => {
    if (!ev || ev.source !== window.parent) return;
    if (ORIGIN && ev.origin !== ORIGIN) return;
    const data = ev.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    if (data.type !== 'AGY_DSH_SYNC') return;
    if (typeof data.conversationId === 'string') {
      if (data.conversationId === '') currentConv = '';
      else {
        const next = cleanId(data.conversationId);
        if (next) currentConv = next;
      }
    }
    if (data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)) applyTokens(data.tokens);
  });

  postToHost({ type: 'AGY_DSH_IFRAME_READY' });
})();
`;
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...NOSNIFF,
      ...extraHeaders,
    },
  });
}

function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse({ error: code, message }, status, extraHeaders);
}

function ifNoneMatchMatches(req, etag) {
  const raw = req?.headers?.get?.('if-none-match');
  if (!raw || !etag) return false;
  const bare = (v) => String(v).trim().replace(/^W\//, '');
  return raw.split(',').some((candidate) => {
    const c = candidate.trim();
    return c === '*' || bare(c) === bare(etag);
  });
}

function textResponse(req, body, contentType, { cacheControl = 'no-cache', etag = '', extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': contentType, 'Cache-Control': cacheControl, ...NOSNIFF };
  if (etag) headers.ETag = etag;
  for (const [k, v] of Object.entries(extraHeaders)) headers[k] = v;
  if (etag && ifNoneMatchMatches(req, etag)) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers });
}

function quotedHash(text) {
  return `"${hashText(text)}"`;
}

/** Exact-pathname DSH Fetch routes owned by this plugin (DSH 0.3.0-rc.2 contract). */
export function boardFetchRouteSpecs() {
  return [
    { path: BASE_PATH, methods: ['GET'] },
    { path: `${BASE_PATH}/probe`, methods: ['GET'] },
    { path: `${BASE_PATH}/ui`, methods: ['GET'] },
    { path: `${BASE_PATH}/index.html`, methods: ['GET'] },
    { path: `${BASE_PATH}/preload.js`, methods: ['GET'] },
    { path: `${BASE_PATH}/hive.js`, methods: ['GET'] },
    ...Object.keys(STATIC_ASSETS).map((sub) => ({ path: `${BASE_PATH}${sub}`, methods: ['GET'] })),
    { path: `${BASE_PATH}/api/swarm`, methods: ['GET'] },
    { path: `${BASE_PATH}/api/frame`, methods: ['GET'] },
    { path: `${BASE_PATH}/api/open-claim`, methods: ['POST'] },
  ].map((spec) => ({ path: spec.path, methods: [...spec.methods], requestBody: 'buffered' }));
}

/**
 * Create the HTTP request handler. `registerBoardRoute` wraps one handler in
 * exact-pathname routes; tests may call it directly.
 */
export function createBoardFetchHandler(ctx, swarmRootDir, { now = () => Date.now() } = {}) {
  // One-shot open requests are claimed in memory. GET never mutates anything,
  // and members.json is never rewritten here (swarm.js owns that file).
  const openEpisodes = new Map();

  const readMembers = (dir) => parseJsonSafe(readCached(join(dir, 'members.json')).text || '') || {};

  return async (req) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return undefined;
    }
    const p = url.pathname;
    if (p !== BASE_PATH && !p.startsWith(`${BASE_PATH}/`)) return undefined;

    const sub = p.slice(BASE_PATH.length) || '/';
    const method = String(req.method || 'GET').toUpperCase();
    if (sub === '/api/open-claim') {
      if (method !== 'POST') return errorResponse(405, 'method_not_allowed', 'use POST for open-claim', { Allow: 'POST' });
    } else if (method !== 'GET') {
      return errorResponse(405, 'method_not_allowed', 'only GET is supported', { Allow: 'GET' });
    }

    // 0. Atomic in-memory claim of an explicit /swarm open request.
    if (sub === '/api/open-claim') {
      let body = null;
      try {
        body = await req.json();
      } catch {
        return errorResponse(400, 'invalid_json', 'request body must be a JSON object');
      }
      const sid = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
      if (!sid) return errorResponse(400, 'missing_conversation_id', 'conversationId is required');
      if (!SAFE_ID_RE.test(sid)) return errorResponse(400, 'invalid_conversation_id', 'conversationId is malformed');
      const { swarm, member, dir } = resolveSwarmConversation(swarmRootDir, sid);
      if (!swarm || !dir) return jsonResponse({ claimed: false, reason: 'no_swarm', swarm: null, member: null });
      if (member !== 'coordinator') {
        return jsonResponse({ claimed: false, reason: 'not_coordinator', swarm, member });
      }
      const saved = readMembers(dir);
      if (saved.openRequested !== true) {
        openEpisodes.delete(swarm);
        return jsonResponse({ claimed: false, reason: 'not_requested', swarm, member });
      }
      const tag = saved.openRequestId !== undefined && saved.openRequestId !== null ? String(saved.openRequestId) : 'boolean';
      let episode = openEpisodes.get(swarm);
      if (!episode || episode.tag !== tag) {
        episode = { tag, claimed: false };
        openEpisodes.set(swarm, episode);
      }
      if (episode.claimed) return jsonResponse({ claimed: false, reason: 'already_claimed', swarm, member });
      episode.claimed = true; // atomic: no await below this point before responding
      return jsonResponse({ claimed: true, swarm, member });
    }

    // 1. Index HTML + read-only auto-open probe: GET ?probe=1[&sessionId=...]
    if (sub === '/' || sub === '/probe') {
      const sessionId = (url.searchParams.get('sessionId') ?? url.searchParams.get('conversationId') ?? '').trim();
      const wantsProbe = sub === '/probe' || url.searchParams.get('probe') === '1';
      if (wantsProbe) {
        if (!sessionId) return errorResponse(400, 'missing_conversation_id', 'sessionId is required for probe');
        if (!SAFE_ID_RE.test(sessionId)) {
          return errorResponse(400, 'invalid_conversation_id', 'sessionId is malformed');
        }
        const { swarm, member, dir } = resolveSwarmConversation(swarmRootDir, sessionId);
        if (!swarm || !dir) {
          return jsonResponse({ openRequested: false, pending: [], swarm: null, member: null, openRequestId: null });
        }
        const saved = readMembers(dir);
        const open = saved.openRequested === true;
        return jsonResponse({
          openRequested: open,
          pending: open ? [swarm] : [],
          swarm,
          member,
          openRequestId: open ? saved.openRequestId ?? null : null,
        });
      }
      if (sessionId) {
        if (!SAFE_ID_RE.test(sessionId)) {
          return errorResponse(400, 'invalid_conversation_id', 'sessionId is malformed');
        }
        const { swarm, dir } = resolveSwarmConversation(swarmRootDir, sessionId);
        return jsonResponse(await readBoardSnapshot(dir || join(swarmRootDir, sessionId), swarm || sessionId));
      }
      const html = renderIndexHtml();
      return textResponse(req, html, 'text/html; charset=utf-8', { etag: quotedHash(html) });
    }

    // 2. Native AGY HTML & Sidecar static assets
    if (sub === '/ui' || sub === '/index.html') {
      const html = renderIndexHtml();
      return textResponse(req, html, 'text/html; charset=utf-8', { etag: quotedHash(html) });
    }
    if (sub === '/preload.js') {
      const js = renderPreloadJs();
      return textResponse(req, js, 'application/javascript; charset=utf-8', { etag: quotedHash(js) });
    }
    if (sub === '/hive.js') {
      const js = renderHiveJs();
      return textResponse(req, js, 'application/javascript; charset=utf-8', { etag: quotedHash(js) });
    }
    if (Object.hasOwn(STATIC_ASSETS, sub)) {
      const [fileName, contentType] = STATIC_ASSETS[sub];
      const f = readCached(join(SIDECAR_DIR, fileName));
      if (f.text == null) return errorResponse(404, 'not_found', 'asset not found');
      return textResponse(req, f.text, contentType, { etag: `"${f.hash}"` });
    }

    // 3. Native AGY `/api/swarm` polling endpoint
    if (sub === '/api/swarm') {
      const conv = (url.searchParams.get('conversationId') ?? '').trim();
      if (!conv) return errorResponse(400, 'missing_conversation_id', 'conversationId is required');
      if (!SAFE_ID_RE.test(conv)) return errorResponse(400, 'invalid_conversation_id', 'conversationId is malformed');
      const rawEtag = url.searchParams.get('etag') ?? '';
      const reqEtag = rawEtag && rawEtag.length <= MAX_ETAG_CHARS ? rawEtag : '';
      const { swarm, member, dir } = resolveSwarmConversation(swarmRootDir, conv);
      if (!swarm || !dir) return jsonResponse({ conversationId: conv, swarm: null, member: null });
      const snap = buildAgSnapshot(dir, swarm, { ctx, now: now() });
      const etag = `r1-${hashText(`${swarm}|${member || ''}|${snap.etag}`)}`;
      if (reqEtag && reqEtag === etag) {
        return jsonResponse({ conversationId: conv, swarm, member, unchanged: true, etag });
      }
      return jsonResponse({ conversationId: conv, swarm, member, ...snap, ...unseenBy(snap, member), etag });
    }

    // 4. Native AGY `/api/frame` Progress Reel screenshot endpoint
    if (sub === '/api/frame') {
      const fail = (status, code, message) => errorResponse(status, code, message);
      const conv = (url.searchParams.get('conversationId') ?? '').trim();
      const target = url.searchParams.get('path') ?? '';
      if (!conv) return fail(400, 'missing_conversation_id', 'conversationId is required');
      if (!SAFE_ID_RE.test(conv)) return fail(400, 'invalid_conversation_id', 'conversationId is malformed');
      if (!target) return fail(400, 'missing_path', 'path is required');
      const { swarm, dir } = resolveSwarmConversation(swarmRootDir, conv);
      if (!swarm || !dir) return fail(404, 'not_found', 'frame not found');

      const vf = readView(swarm, dir).view?.json;
      const frames = Array.isArray(vf?.reel?.frames) ? vf.reel.frames : [];
      let listed = frames.some((f) => f && f.path === target);
      if (!listed && !frames.length) {
        const saved = readMembers(dir);
        const msgs = parseBoard(readCached(join(dir, 'board.jsonl')).text);
        listed = postedFrames({ ...saved, members: saved.members || {} }, msgs).some((f) => f.path === target);
      }
      if (!listed) return fail(404, 'not_found', 'frame not found');

      const ext = (target.match(/\.[a-z]+$/i)?.[0] || '').toLowerCase();
      const contentType = FRAME_EXT[ext];
      if (!contentType) return fail(415, 'unsupported_media_type', 'frame must be a png, jpg, jpeg or webp image');

      const saved = readMembers(dir);
      const canon = canonicalAllowedFile(target, allowedRootsFor(dir, saved));
      if (!canon.ok) {
        if (canon.reason === 'forbidden') return fail(403, 'forbidden', 'frame is outside the allowed workspace roots');
        if (canon.reason === 'missing') return fail(404, 'not_found', 'frame not found');
        return fail(400, 'bad_request', 'invalid frame path');
      }
      if (canon.size > MAX_FRAME_BYTES) return fail(413, 'payload_too_large', 'frame is larger than 8 MiB');
      try {
        const st = statSync(canon.real);
        if (st.size > MAX_FRAME_BYTES) return fail(413, 'payload_too_large', 'frame is larger than 8 MiB');
        const etag = `"f-${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}-${Math.trunc(st.ctimeMs).toString(16)}"`;
        const headers = { 'Content-Type': contentType, 'Cache-Control': 'private, no-cache', ETag: etag, ...NOSNIFF };
        if (ifNoneMatchMatches(req, etag)) return new Response(null, { status: 304, headers });
        return new Response(readFileSync(canon.real), { status: 200, headers });
      } catch {
        return fail(404, 'not_found', 'frame not found');
      }
    }

    return errorResponse(404, 'not_found', 'unknown panel path');
  };
}

/**
 * Register the panel on DSH's shared API channel: one exact Fetch route per
 * pathname, each with the 0.3.0-rc.2 `ConnectionFetchRoute` shape.
 */
export function registerBoardRoute(ctx, swarmDir) {
  const handler = createBoardFetchHandler(ctx, swarmDir);
  ctx.inject?.(['connection'], (cCtx) => {
    const fetchSvc = cCtx.connection?.fetch;
    if (!fetchSvc || typeof fetchSvc.register !== 'function') return;

    const registerAll = () => {
      const disposers = [];
      try {
        for (const spec of boardFetchRouteSpecs()) {
          disposers.push(
            fetchSvc.register({
              path: spec.path,
              methods: spec.methods,
              requestBody: spec.requestBody,
              // A registered route's fetch must always resolve to a Response, even if
              // a future refactor makes the handler pass through an unknown path.
              fetch: async (request) => {
                const res = await handler(request);
                return res instanceof Response ? res : errorResponse(404, 'not_found', 'unknown panel path');
              },
            }),
          );
        }
      } catch (error) {
        for (const dispose of disposers) {
          try {
            const pending = dispose?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch {
            // rollback best-effort
          }
        }
        throw error;
      }
      return () => {
        for (const dispose of disposers) {
          try {
            const pending = dispose?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch {
            // disposed
          }
        }
      };
    };

    if (typeof cCtx.effect === 'function') cCtx.effect(registerAll, 'agy-native: board fetch routes');
    else registerAll();
  });
}
