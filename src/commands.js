/**
 * Slash prompt commands plus the `/learn` and `/run-workflow` tool loops.
 *
 * - registerPromptCommands(commands) validates every definition, registers each
 *   command independently (a built-in name collision is skipped, never fatal),
 *   returns a disposer report, and is idempotent for the same commands service.
 * - /learn commits are sandboxed to the session workspace (and optional extra
 *   learn roots), reject unsafe/ambiguous paths, back up existing files, write
 *   atomically, verify the result, and serialize commits per root.
 * - /run-workflow runs each slice as its own child with a bounded worker pool,
 *   per-slice results/timeouts, per-root state, supersede/cancel semantics, and
 *   no fabricated success when the host gives us no completion signal.
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter as pathDelimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  safeGet,
  steerAgent,
  rootIdOf,
  spawnChild,
  stopChild,
} from './host.js';

// ---------------------------------------------------------------------------
// Slash prompt commands
// ---------------------------------------------------------------------------

export const PROMPT_COMMANDS = [
  {
    name: 'grill-me',
    hint: '<topic>',
    description: 'Stress-test a plan or design by interviewing you about it',
    required: true,
    build: (input) => `[agy /grill-me] Interview me about ${input}. Ask one question at a time, challenge assumptions and surface risks before we commit to an approach.`,
  },
  {
    name: 'btw',
    hint: '[side note]',
    description: 'Capture a side note as a lightweight aside without derailing the main task',
    required: false,
    build: (input) => `[agy /btw] Side note${input ? `: ${input}` : ''}. Acknowledge it briefly and keep it out of the main task unless it matters.`,
  },
  {
    // `plan` is taken by the built-in dsh-plan-mode plugin (DSH 0.3.0).
    name: 'plan-agy',
    hint: '<task>',
    description: 'Plan and execute a task with the agy workflow',
    required: true,
    build: (input) => `[agy /plan-agy] User wants to implement: ${input}. Interview the user to pin down scope, constraints, non-goals and success criteria; write the plan; then execute without asking again.`,
  },
  {
    name: 'verify',
    hint: '[target]',
    description: 'Verify a change with the strongest available evidence',
    required: false,
    build: (input) => `[agy /verify] Verify${input ? ` ${input}` : ' the current change'} with the strongest evidence available: run relevant tests, inspect actual output and report any gaps instead of assuming success.`,
  },
  {
    name: 'tdd',
    hint: '<behavior>',
    description: 'Implement a behavior test-first with red-green-refactor',
    required: true,
    build: (input) => `[agy /tdd] Build ${input} using TDD: write a failing test first, make it pass, then refactor. Show the actual test output at each step.`,
  },
  {
    name: 'code-review',
    hint: '[scope]',
    description: 'Review the current changes for correctness and regressions',
    required: false,
    build: (input) => `[agy /code-review] Review${input ? ` ${input}` : ' the current changes'} for correctness, edge cases and regressions. Report findings with file and line references; do not modify code unless asked.`,
  },
];

const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u;
const MAX_COMMAND_NAME_CHARS = 64;
const MAX_COMMAND_DESCRIPTION_CHARS = 300;
const MAX_COMMAND_HINT_CHARS = 160;
const MAX_COMMAND_INPUT_CHARS = 8000;

const TERMINAL_MEMBER_STATES = new Set(['done', 'failed', 'timeout', 'cancelled', 'unknown']);
const TERMINAL_OUTCOMES = new Set(['completed', 'completed with failures', 'failed', 'cancelled', 'superseded']);

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name || 'Error';
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}

function oneLine(value, max) {
  const flat = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function logWarn(ctx, message) {
  try {
    const logger = safeGet(ctx, 'logger');
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  } catch {
    // Logging must never break command registration or cleanup.
  }
}

function validateCommandDefinition(def) {
  if (!def || typeof def !== 'object') throw new Error('definition must be an object');
  const { name, description, input, handler } = def;
  if (typeof name !== 'string' || !COMMAND_NAME_PATTERN.test(name)) {
    throw new Error(`invalid command name "${String(name)}": expected /^[a-z][a-z0-9_-]*$/`);
  }
  if (name.length > MAX_COMMAND_NAME_CHARS) throw new Error(`invalid command name "${name}": longer than ${MAX_COMMAND_NAME_CHARS} characters`);
  if (typeof description !== 'string' || !description.trim()) throw new Error(`command "${name}" needs a non-empty description`);
  if (description.length > MAX_COMMAND_DESCRIPTION_CHARS) throw new Error(`command "${name}" description is longer than ${MAX_COMMAND_DESCRIPTION_CHARS} characters`);
  if (/[\r\n]/u.test(description)) throw new Error(`command "${name}" description must be a single line`);
  if (!input || typeof input !== 'object' || typeof input.hint !== 'string' || !input.hint.trim()) {
    throw new Error(`command "${name}" needs a non-empty input.hint`);
  }
  if (input.hint.length > MAX_COMMAND_HINT_CHARS) throw new Error(`command "${name}" hint is longer than ${MAX_COMMAND_HINT_CHARS} characters`);
  if (/[\r\n]/u.test(input.hint)) throw new Error(`command "${name}" hint must be a single line`);
  if (typeof handler !== 'function') throw new Error(`command "${name}" needs a handler function`);
  return { name, description: description.trim(), hint: input.hint.trim() };
}

function isValidCommandResult(result) {
  return Boolean(
    result
    && typeof result === 'object'
    && (result.kind === 'success' || result.kind === 'error')
    && typeof result.text === 'string'
    && result.text.trim(),
  );
}

function wrapCommandHandler(name, fn) {
  return (invocation) => {
    try {
      const result = fn(invocation ?? {});
      if (!isValidCommandResult(result)) {
        return { kind: 'error', text: `/${name} failed: handler returned an invalid result.` };
      }
      return result;
    } catch (error) {
      return { kind: 'error', text: `/${name} failed: ${errorMessage(error)}` };
    }
  };
}

function createPromptHandler(spec, createUserMessage) {
  return wrapCommandHandler(spec.name, (invocation) => {
    const rawInput = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
    if (spec.required && !rawInput) {
      return { kind: 'error', text: `/${spec.name} requires ${spec.hint}. Usage: /${spec.name} ${spec.hint}` };
    }
    if (rawInput.length > MAX_COMMAND_INPUT_CHARS) {
      return { kind: 'error', text: `/${spec.name}: input is too long (${rawInput.length} characters; limit ${MAX_COMMAND_INPUT_CHARS}). Usage: /${spec.name} ${spec.hint}` };
    }
    // Templates are fixed string builders: user input is inserted once as text,
    // never evaluated, re-parsed as a command, or recursively expanded.
    const text = spec.build(rawInput);
    if (typeof text !== 'string' || !text.trim()) {
      return { kind: 'error', text: `/${spec.name} requires ${spec.hint}. Usage: /${spec.name} ${spec.hint}` };
    }
    if (!steerAgent(createUserMessage, invocation.agent, text, `/${spec.name}`, { asUser: true })) {
      return { kind: 'error', text: `/${spec.name}: session cannot accept steered messages (no live agent/session).` };
    }
    return { kind: 'success', text: `/${spec.name} sent.` };
  });
}

// ---------------------------------------------------------------------------
// /learn limits, help, and path/filesystem helpers
// ---------------------------------------------------------------------------

export const LEARN_LIMITS = Object.freeze({
  maxRuleBytes: 8 * 1024,
  maxRuleLines: 64,
  maxFileBytes: 512 * 1024,
  maxPathChars: 512,
  maxSegmentChars: 240,
  maxSegments: 32,
  maxSectionChars: 160,
});

const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)(?:\.|$)/iu;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

const LEARN_USAGE = 'Usage: learn{action:"commit", rule:"...", target:"agents"|"skill"|"none", path:"relative/file.md", section:"## Rules"} — call learn{action:"help"} for all actions, limits and examples.';
const WORKFLOW_USAGE = 'Usage: run_workflow{action:"start", brief:"...", items:["..."]} — call run_workflow{action:"help"} for all options and limits.';

export const LEARN_HELP = [
  'LEARN HELP — propose, list or commit one durable rule at a time.',
  'Actions:',
  '  propose {rule, target?, path?, section?}  Record a proposal in memory; never writes. Wait for user approval.',
  '  commit  {rule, target?, path?, section?}  Insert the rule after approval; returns success only after a verified write.',
  '  list                                      Show this session\'s proposals and whether they were committed.',
  '  help                                      This text.',
  'Defaults: target "agents", path "AGENTS.md", section "## Rules". target "skill" requires a relative `path`.',
  'Where commits may write:',
  '  - The session workspace root, and any extra roots from the plugin option `learnRoots` or the',
  '    path-delimiter-separated environment variable DSH_AGY_LEARN_ROOTS (the roots are trusted configuration).',
  '  - An existing file is updated in the workspace if present there, otherwise in the first configured root that has it.',
  '  - New files (and new directories) are always created inside the workspace root.',
  'Path rules (all commits):',
  '  - `path` must be relative. Absolute paths, drive letters, UNC/device paths, colons/ADS names, "..",',
  '    segments ending in a dot or space, control characters, Windows reserved names (CON, PRN, AUX, NUL,',
  '    COM1-9, LPT1-9, ...) and symbolic links/junctions anywhere in the path are rejected.',
  '  - Backslash and forward-slash separators are both accepted and normalized; "a\\b.md" becomes "a/b.md".',
  `  - Limits: path <= ${LEARN_LIMITS.maxPathChars} chars; rule <= ${LEARN_LIMITS.maxRuleBytes} bytes and ${LEARN_LIMITS.maxRuleLines} lines; destination file <= ${LEARN_LIMITS.maxFileBytes} bytes.`,
  'Write safety:',
  '  - Existing files must be UTF-8 text without NUL/control bytes (BOM is preserved, UTF-16 is rejected); binary or invalid UTF-8 is refused.',
  '  - Existing targets are copied to "<name>.bak-<UTC timestamp>" in the same directory first; the backup is read back before use.',
  '  - Writes are atomic: a same-directory temp file is fsynced and renamed into place, then read back and compared. Commits are serialized per root.',
  '  - If the exact bullet already exists, nothing is written (reported as "Already present").',
  '  - On any failure nothing is reported as committed; error text explains the cause and names the backup if one was kept.',
  'Examples:',
  '  learn{action:"propose", rule:"Prefer node:test over Jest", target:"agents"}',
  '  learn{action:"commit", rule:"Use tabs in shell snippets", target:"skill", path:".agents/skills/demo/SKILL.md", section:"## Rules"}',
].join('\n');

function normalizeRule(raw) {
  if (typeof raw !== 'string') throw new Error('`rule` must be a non-empty string.');
  if (CONTROL_CHARS.test(raw)) throw new Error('`rule` contains control characters; refusing to write them.');
  const text = raw.replace(/\r\n?/gu, '\n').trim();
  if (!text) throw new Error('`rule` must be non-empty text.');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > LEARN_LIMITS.maxRuleBytes) throw new Error(`\`rule\` is too large (${bytes} bytes; limit ${LEARN_LIMITS.maxRuleBytes} bytes).`);
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length > LEARN_LIMITS.maxRuleLines) throw new Error(`\`rule\` has too many lines (${lines.length}; limit ${LEARN_LIMITS.maxRuleLines}).`);
  if (lines.length === 0) throw new Error('`rule` must contain at least one non-empty line.');
  return lines;
}

function normalizeSection(raw) {
  if (raw === undefined || raw === null) return '## Rules';
  if (typeof raw !== 'string') throw new Error('`section` must be a single-line heading string when provided.');
  const heading = raw.trim();
  if (!heading) throw new Error('`section` must not be empty when provided.');
  if (heading.length > LEARN_LIMITS.maxSectionChars) throw new Error(`\`section\` is too long (limit ${LEARN_LIMITS.maxSectionChars} characters).`);
  if (/[\r\n]/u.test(heading) || CONTROL_CHARS.test(heading)) throw new Error('`section` must be a single line without control characters.');
  return heading;
}

function normalizeTarget(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return 'agents';
  if (typeof raw !== 'string') throw new Error('`target` must be "agents", "skill" or "none".');
  const target = raw.trim().toLowerCase();
  if (target !== 'agents' && target !== 'skill' && target !== 'none') {
    throw new Error(`unknown target "${raw}". Valid targets: "agents", "skill", "none".`);
  }
  return target;
}

function parseRelativeLearnPath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('`path` must be a string.');
  const raw = rawPath.trim();
  if (!raw) throw new Error('`path` must be a non-empty relative file path.');
  if (raw.length > LEARN_LIMITS.maxPathChars) throw new Error(`\`path\` is too long (${raw.length} characters; limit ${LEARN_LIMITS.maxPathChars}).`);
  if (CONTROL_CHARS.test(raw)) throw new Error('`path` contains control characters.');
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/u.test(raw) || raw.includes(':') || isAbsolute(raw)) {
    throw new Error(`path "${raw}" must be a relative path inside the workspace (absolute, drive-letter, UNC, device and colon/ADS paths are not allowed).`);
  }
  if (/[\\/]$/u.test(raw)) throw new Error(`path "${raw}" must name a file, not a directory.`);
  const segments = [];
  for (const part of raw.split(/[\\/]+/u)) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`path "${raw}" must not contain ".." segments.`);
    if (part.length > LEARN_LIMITS.maxSegmentChars) throw new Error(`path segment "${part}" is too long (limit ${LEARN_LIMITS.maxSegmentChars} characters).`);
    if (/[<>"|?*]/u.test(part)) throw new Error(`path segment "${part}" contains characters that are not allowed in portable file names (< > " | ? *).`);
    if (/[. ]$/u.test(part)) throw new Error(`path segment "${part}" must not end with a dot or space.`);
    if (WINDOWS_RESERVED_SEGMENT.test(part)) throw new Error(`path segment "${part}" is a reserved Windows device name.`);
    segments.push(part);
    if (segments.length > LEARN_LIMITS.maxSegments) throw new Error(`path has too many segments (limit ${LEARN_LIMITS.maxSegments}).`);
  }
  if (segments.length === 0) throw new Error(`path "${raw}" does not name a file.`);
  return segments;
}

function parseLearnPathArgument(rawPath, target) {
  const hasPath = rawPath !== undefined && rawPath !== null;
  if (hasPath && typeof rawPath !== 'string') throw new Error('`path` must be a string when provided.');
  const isBlank = !hasPath || rawPath.trim() === '';
  if (isBlank) {
    if (target === 'skill') {
      throw new Error('target "skill" requires `path` naming a relative skill file, for example ".agents/skills/<name>/SKILL.md".');
    }
    if (hasPath) throw new Error('`path` must be a non-empty relative file path.');
    return ['AGENTS.md'];
  }
  return parseRelativeLearnPath(rawPath);
}

function canonicalKey(filePath) {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function isPathInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSameOrInside(root, candidate) {
  return canonicalKey(root) === canonicalKey(candidate) || isPathInside(root, candidate);
}

async function resolveRealDirectory(dir, label) {
  let real;
  try {
    real = await realpath(dir);
  } catch (error) {
    throw new Error(`${label} "${dir}" is not accessible: ${errorMessage(error)}`);
  }
  let info;
  try {
    info = await stat(real);
  } catch (error) {
    throw new Error(`${label} "${dir}" cannot be inspected: ${errorMessage(error)}`);
  }
  if (!info.isDirectory()) throw new Error(`${label} "${dir}" is not a directory.`);
  return real;
}

async function lstatOrNull(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw new Error(`cannot inspect "${filePath}": ${errorMessage(error)}`);
  }
}

/**
 * Walk root -> target without following links. Never reads file contents.
 * Returns { exists, unsafe? }; `exists` is true when any component exists, even
 * if the leaf is missing? No: only the full target counts as existing, but an
 * unsafe component anywhere is always reported so the commit is refused.
 */
async function inspectCandidate(rootReal, segments) {
  let cursor = rootReal;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index]);
    const info = await lstatOrNull(cursor);
    if (info === null) return { exists: false };
    const shown = segments.slice(0, index + 1).join('/');
    if (info.isSymbolicLink()) {
      return { exists: true, unsafe: `"${shown}" is a symbolic link or junction; following links is not allowed.` };
    }
    if (index < segments.length - 1) {
      if (!info.isDirectory()) return { exists: true, unsafe: `"${shown}" is not a directory.` };
    } else if (!info.isFile()) {
      return { exists: true, unsafe: `target "${shown}" exists but is not a regular file.` };
    }
  }
  return { exists: true };
}

/** Create missing parent directories one component at a time, refusing links. */
async function ensureSafeParent(rootReal, segments) {
  let cursor = rootReal;
  for (let index = 0; index < segments.length - 1; index += 1) {
    cursor = join(cursor, segments[index]);
    let info = await lstatOrNull(cursor);
    if (info === null) {
      try {
        await mkdir(cursor);
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw new Error(`could not create directory "${cursor}": ${errorMessage(error)}`);
      }
      info = await lstatOrNull(cursor);
      if (info === null) throw new Error(`could not create directory "${cursor}".`);
    }
    const shown = segments.slice(0, index + 1).join('/');
    if (info.isSymbolicLink()) throw new Error(`"${shown}" is a symbolic link or junction; following links is not allowed.`);
    if (!info.isDirectory()) throw new Error(`"${shown}" is not a directory.`);
  }
  let parentReal;
  try {
    parentReal = await realpath(cursor);
  } catch (error) {
    throw new Error(`could not resolve parent directory "${cursor}": ${errorMessage(error)}`);
  }
  return parentReal;
}

/** Serialize async work per key (promise-chain mutex). */
const lockTails = new Map();
async function withKeyLock(key, task) {
  const previous = lockTails.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const tail = previous.then(() => gate, () => gate);
  lockTails.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (lockTails.get(key) === tail) lockTails.delete(key);
  }
}

function decodeLearnText(buffer, displayPath) {
  if (buffer.length > LEARN_LIMITS.maxFileBytes) {
    throw new Error(`existing file "${displayPath}" is too large (${buffer.length} bytes; limit ${LEARN_LIMITS.maxFileBytes} bytes).`);
  }
  if (buffer.length >= 2
    && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) {
    throw new Error(`refusing to edit "${displayPath}": it looks like UTF-16 binary/text; only UTF-8 markdown is supported.`);
  }
  let offset = 0;
  let bom = false;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    offset = 3;
    bom = true;
  }
  const body = buffer.subarray(offset);
  if (body.includes(0)) throw new Error(`refusing to edit "${displayPath}": it is binary (contains NUL bytes).`);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    throw new Error(`refusing to edit "${displayPath}": content is not valid UTF-8 text.`);
  }
  if (CONTROL_CHARS.test(text)) {
    throw new Error(`refusing to edit "${displayPath}": it contains binary/control characters.`);
  }
  return { text, bom };
}

/**
 * Insert rule bullets after `heading` (or append a new section), preserving the
 * file's line-ending style and BOM. Duplicate detection is line-based so rules
 * are never inserted twice.
 */
function applyRuleToText(text, heading, ruleLines) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/u);
  const bullets = ruleLines.map((line) => `- ${line}`);
  const existing = new Set(lines.map((line) => line.trim()));
  if (bullets.every((bullet) => existing.has(bullet))) return { already: true, next: text };

  const headingIndex = lines.findIndex((line) => line.trim() === heading);
  if (headingIndex >= 0) {
    let insertAt = headingIndex + 1;
    if (insertAt < lines.length && lines[insertAt].trim() === '') insertAt += 1;
    lines.splice(insertAt, 0, ...bullets);
    let next = lines.join(eol);
    if (/\r?\n$/u.test(text) && !next.endsWith(eol)) next += eol;
    return { already: false, next };
  }

  const body = text.replace(/\s*$/u, '');
  const section = `${heading}${eol}${eol}${bullets.join(eol)}${eol}`;
  return { already: false, next: body ? `${body}${eol}${eol}${section}` : section };
}

async function readExistingRegularFile(finalPath) {
  let handle;
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  try {
    handle = await open(finalPath, flags);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    if (error && error.code === 'ELOOP') throw new Error(`refusing to edit "${finalPath}": it is a symbolic link.`);
    throw new Error(`could not open existing file "${finalPath}": ${errorMessage(error)}`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`refusing to edit "${finalPath}": target exists but is not a regular file.`);
    if (info.size > LEARN_LIMITS.maxFileBytes) {
      throw new Error(`existing file "${finalPath}" is too large (${info.size} bytes; limit ${LEARN_LIMITS.maxFileBytes} bytes).`);
    }
    const buffer = await handle.readFile();
    return { buffer, mode: info.mode & 0o777 };
  } catch (error) {
    if (error instanceof Error && /^(refusing|existing file)/u.test(error.message)) throw error;
    throw new Error(`could not read existing file "${finalPath}": ${errorMessage(error)}`);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function createVerifiedBackup(finalPath, originalBuffer) {
  const dir = dirname(finalPath);
  const base = basename(finalPath);
  const stamp = new Date().toISOString().replace(/[-:.]/gu, '');
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = join(dir, `${base}.bak-${stamp}${attempt === 0 ? '' : `-${attempt}`}`);
    try {
      await writeFile(candidate, originalBuffer, { flag: 'wx' });
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      throw new Error(`could not create backup "${candidate}": ${errorMessage(error)}`);
    }
    let check;
    try {
      check = await readFile(candidate);
    } catch (error) {
      throw new Error(`backup "${candidate}" could not be read back for verification: ${errorMessage(error)}`);
    }
    if (!check.equals(originalBuffer)) {
      throw new Error(`backup "${candidate}" does not match the original content; aborting commit.`);
    }
    return candidate;
  }
  throw new Error('could not allocate a unique backup file name after 1000 attempts.');
}

async function renameWithRetry(from, to) {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 2 || !error || !retryable.has(error.code)) throw error;
      await new Promise((resolveDelay) => { setTimeout(resolveDelay, 25 * (attempt + 1)); });
    }
  }
}

async function writeFileAtomically(finalPath, nextBuffer, mode) {
  const dir = dirname(finalPath);
  const base = basename(finalPath);
  const tmpPath = join(dir, `.${base}.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`);
  let handle = null;
  try {
    handle = await open(tmpPath, 'wx', mode ?? 0o666);
    await handle.writeFile(nextBuffer);
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithRetry(tmpPath, finalPath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
  let written;
  try {
    written = await readFile(finalPath);
  } catch (error) {
    throw new Error(`wrote "${finalPath}" but could not read it back for verification: ${errorMessage(error)}`);
  }
  if (!written.equals(nextBuffer)) {
    throw new Error(`verification failed after writing "${finalPath}": content read back does not match what was written.`);
  }
}

// ---------------------------------------------------------------------------
// /run-workflow limits, help, and parsing helpers
// ---------------------------------------------------------------------------

const WORKFLOW_DEFAULTS = Object.freeze({
  concurrency: 4,
  timeoutMs: 600_000,
  maxConcurrency: 8,
  maxItems: 32,
  maxBriefChars: 8000,
  maxItemChars: 4000,
  minTimeoutMs: 50,
  maxTimeoutMs: 1_800_000,
  supersedeGraceMs: 2000,
  cancelGraceMs: 2000,
  resultStoreChars: 20_000,
});

export const WORKFLOW_HELP = [
  'WORKFLOW HELP — run independent slices as separate child agents with bounded concurrency.',
  'Actions:',
  '  start {brief, items, name?, concurrency?, timeoutMs?, model?, wait?}  Queue a new batch for this root (replaces/supersedes any unfinished batch).',
  '  status                                                                 Show this root\'s latest batch: per-slice states, results/errors and summary counts.',
  '  cancel                                                                 Request cancellation of this root\'s unfinished batch.',
  '  help                                                                   This text.',
  'start options:',
  `  - brief: required non-empty instructions shared by every slice (<= ${WORKFLOW_DEFAULTS.maxBriefChars} chars).`,
  `  - items: required array of 1..${WORKFLOW_DEFAULTS.maxItems} non-empty strings (<= ${WORKFLOW_DEFAULTS.maxItemChars} chars each); every item gets its own child agent.`,
  '  - name: optional slice label prefix (default "slice" -> slice-1, slice-2, ...).',
  `  - concurrency: optional integer 1..${WORKFLOW_DEFAULTS.maxConcurrency} (default ${WORKFLOW_DEFAULTS.concurrency}); at most this many child agents run at once.`,
  `  - timeoutMs: optional per-slice timeout ${WORKFLOW_DEFAULTS.minTimeoutMs}..${WORKFLOW_DEFAULTS.maxTimeoutMs} ms (default ${WORKFLOW_DEFAULTS.timeoutMs}); the child is interrupted and marked "timeout".`,
  '  - model: optional provider/model route passed to spawnChild.',
  '  - wait: when true, wait for the batch to finish and return the final per-slice summary; otherwise start returns immediately and you poll status.',
  'State and outcomes:',
  '  - State is kept in memory per root agent; another root\'s status/start/cancel never touches this root\'s batch.',
  '  - Slice states: queued, working, done (only stopReason "completed"), failed, timeout, cancelled, unknown.',
  '  - A new start cancels the unfinished batch for the same root; late results from the old batch are ignored because status only reports the newest batch.',
  '  - If the host exposes no completion promise/event, the slice is reported "unknown" — never as success.',
  '  - Non-completed stopReasons (error, refusal, max-tokens, aborted, ...), rejected result promises, timeouts and spawn failures are reported per slice and counted in the summary.',
  '  - Per-slice timeouts are cleared when the slice settles (no lingering timers).',
  'Examples:',
  '  run_workflow{action:"start", brief:"Audit each module for unsafe path handling", items:["src/a.js","src/b.js","src/c.js"], concurrency:2}',
  '  run_workflow{action:"status"}',
  '  run_workflow{action:"start", brief:"Fix failing tests", items:["test/a.test.mjs"], wait:true}',
  '  run_workflow{action:"cancel"}',
].join('\n');

function isThenable(value) {
  return Boolean(value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function');
}

function abortReasonOf(signal) {
  const reason = signal && signal.reason;
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason;
  return { kind: 'cancelled', message: reason ? errorMessage(reason) : 'cancelled' };
}

/** Race a promise against an AbortSignal without leaving a listener behind. */
function raceWithSignal(value, signal) {
  if (signal.aborted) return Promise.reject(abortReasonOf(signal));
  if (!isThenable(value)) return Promise.resolve(value);
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn, result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(result);
    };
    const onAbort = () => finish(rejectPromise, abortReasonOf(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(value).then(
      (result) => finish(resolvePromise, result),
      (error) => finish(rejectPromise, error),
    );
  });
}

/** Resolve true if `promise` settles within `ms`; clears its timer either way. */
function settleWithin(promise, ms) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => done(false), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(() => done(true), () => done(true));
  });
}

function extractOutputText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Interpret one child completion payload; only stopReason "completed" is success. */
function classifySubagentResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, text: '', stopReason: null, error: 'child returned no result object' };
  }
  const stopReason = typeof raw.stopReason === 'string' ? raw.stopReason : null;
  const text = extractOutputText(raw.output ?? raw.lastAssistantMessage);
  if (!stopReason) {
    return { ok: false, text, stopReason: null, error: 'child result did not include a stopReason; outcome cannot be verified' };
  }
  if (stopReason === 'completed') return { ok: true, text, stopReason, error: null };
  let diagnostic = '';
  if (raw.diagnostic !== undefined && raw.diagnostic !== null) {
    diagnostic = typeof raw.diagnostic === 'string' ? raw.diagnostic : errorMessage(raw.diagnostic);
  }
  const tail = diagnostic ? `: ${diagnostic}` : '';
  return { ok: false, text, stopReason, error: `child did not complete (stopReason "${stopReason}")${tail}` };
}

/** Find the host's completion promise on a subagent activation, if any. */
function resultPromiseOf(activation) {
  if (!activation || typeof activation !== 'object') return null;
  const candidates = [activation.result, activation.result && activation.result.promise, activation.completion, activation.done];
  for (const candidate of candidates) {
    try {
      if (isThenable(candidate)) return candidate;
    } catch {
      // Ignore throwing getters and keep looking.
    }
  }
  return null;
}

function slicePrompt(run, member) {
  return `Slice @${member.name} (${member.index + 1}/${run.total})\n\nInstructions:\n${run.brief}\n\nItem:\n${member.item}`;
}

// ---------------------------------------------------------------------------
// createLearnAndWorkflow
// ---------------------------------------------------------------------------

/**
 * @param {object} ctx plugin context (workingDirectory, subagents, agents, tools).
 * @param {object} deps host helpers from index.js:
 *   defineTool, createUserMessage, mount(feature, specs, prompt), unmount(feature).
 *   Optional: learnRoots (string | string[] | function(ctx, agent) => string[]),
 *   workflowConcurrency (1..8), workflowTimeoutMs (>= 10).
 */
export function createLearnAndWorkflow(ctx, deps = {}) {
  const {
    defineTool,
    createUserMessage,
    mount,
    unmount,
  } = deps;

  const tools = safeGet(ctx, 'tools');
  const canDefineTools = Boolean(tools && typeof tools.register === 'function' && typeof defineTool === 'function');

  // ---- shared state -------------------------------------------------------
  const backgroundTasks = new WeakMap();
  const anonymousAgentKeys = new WeakMap();
  let anonymousAgentSequence = 0;

  function rootKeyOf(agent) {
    let id = '';
    try {
      id = rootIdOf(ctx, agent) || '';
    } catch {
      id = '';
    }
    if (id) return id;
    if (agent && typeof agent === 'object') {
      let key = anonymousAgentKeys.get(agent);
      if (!key) {
        anonymousAgentSequence += 1;
        key = `anonymous-${anonymousAgentSequence}`;
        anonymousAgentKeys.set(agent, key);
      }
      return key;
    }
    return 'anonymous-session';
  }

  async function workspaceRootOf(agent) {
    const wd = safeGet(ctx, 'workingDirectory');
    const tryValue = async (fn) => {
      try {
        const value = await fn();
        return typeof value === 'string' && value.trim() ? value.trim() : '';
      } catch {
        return '';
      }
    };
    let raw = '';
    // Current DSH (0.3.x) resolves workingDirectory.get(session); keep the
    // legacy agent argument as a fallback, as host.workspaceOf does.
    if (wd && typeof wd.get === 'function') {
      raw = await tryValue(() => wd.get(agent && agent.session));
      if (!raw) raw = await tryValue(() => wd.get(agent));
    }
    if (!raw && wd && typeof wd.current === 'function') raw = await tryValue(() => wd.current());
    if (!raw) raw = await tryValue(() => agent && agent.session && agent.session.header && agent.session.header.cwd);
    if (!raw) throw new Error('cannot determine a workspace root for this session; refusing to commit.');
    if (!isAbsolute(raw)) throw new Error(`workspace root "${raw}" is not an absolute directory path; refusing to commit.`);
    return resolve(raw);
  }

  // =========================================================================
  // /learn
  // =========================================================================

  const proposalsByRoot = new Map();

  function proposalListFor(rootKey) {
    let list = proposalsByRoot.get(rootKey);
    if (!list) {
      list = [];
      proposalsByRoot.set(rootKey, list);
    }
    return list;
  }

  async function configuredLearnRootDirs(agent) {
    let config = deps.learnRoots;
    if (typeof config === 'function') {
      try {
        config = await config(ctx, agent);
      } catch (error) {
        throw new Error(`could not read learnRoots configuration: ${errorMessage(error)}`);
      }
    }
    const entries = [];
    if (config !== undefined && config !== null) {
      if (typeof config === 'string') entries.push(config);
      else if (Array.isArray(config)) entries.push(...config);
      else throw new Error('learnRoots must be a directory path or an array of directory paths.');
    }
    if (typeof process.env.DSH_AGY_LEARN_ROOTS === 'string' && process.env.DSH_AGY_LEARN_ROOTS.trim()) {
      entries.push(...process.env.DSH_AGY_LEARN_ROOTS.split(pathDelimiter));
    }
    const dirs = [];
    for (const entry of entries) {
      if (typeof entry !== 'string' || !entry.trim()) throw new Error('learnRoots entries must be non-empty directory paths.');
      dirs.push(resolve(entry.trim()));
    }
    return dirs;
  }

  async function commitLearnRule(args, exec) {
    const ruleLines = normalizeRule(args.rule);
    const heading = normalizeSection(args.section);
    const target = normalizeTarget(args.target);
    if (target === 'none') {
      throw new Error('target "none" is record-only; nothing was written. Use target "agents" or "skill" (with a relative path) to commit.');
    }
    const segments = parseLearnPathArgument(args.path, target);
    const agent = exec && exec.agent;
    if (!agent) throw new Error('a live agent/session context is required.');

    const workspaceReal = await resolveRealDirectory(await workspaceRootOf(agent), 'workspace root');
    const roots = [workspaceReal];
    for (const configured of await configuredLearnRootDirs(agent)) {
      const real = await resolveRealDirectory(configured, 'configured learn root');
      if (!roots.some((root) => canonicalKey(root) === canonicalKey(real))) roots.push(real);
    }

    const rootKey = rootKeyOf(agent);
    const rootLock = `learn-root:${rootKey}\0${canonicalKey(workspaceReal)}`;
    const display = segments.join('/');

    return withKeyLock(rootLock, async () => {
      let chosenRoot = null;
      for (const root of roots) {
        const probe = await inspectCandidate(root, segments);
        if (probe.unsafe) throw new Error(`refusing path "${display}": ${probe.unsafe}`);
        if (probe.exists) {
          chosenRoot = root;
          break;
        }
      }
      if (!chosenRoot) chosenRoot = roots[0];

      const rootInfo = await lstatOrNull(chosenRoot);
      if (!rootInfo || !rootInfo.isDirectory()) throw new Error(`allowed root "${chosenRoot}" is not an accessible directory.`);

      const targetForLock = join(chosenRoot, ...segments);
      return withKeyLock(`learn-file:${canonicalKey(targetForLock)}`, async () => {
        // Re-check under the file lock; refuse links/unsafe leaves again.
        const probe = await inspectCandidate(chosenRoot, segments);
        if (probe.unsafe) throw new Error(`refusing path "${display}": ${probe.unsafe}`);

        const parentReal = await ensureSafeParent(chosenRoot, segments);
        if (!isSameOrInside(chosenRoot, parentReal)) {
          throw new Error(`refusing path "${display}": resolved parent directory escapes the allowed root.`);
        }
        const finalPath = join(parentReal, segments[segments.length - 1]);
        if (!isSameOrInside(chosenRoot, finalPath)) {
          throw new Error(`refusing path "${display}": resolved target escapes the allowed root.`);
        }

        const leaf = await lstatOrNull(finalPath);
        if (leaf) {
          if (leaf.isSymbolicLink()) throw new Error(`refusing path "${display}": "${finalPath}" is a symbolic link.`);
          if (!leaf.isFile()) throw new Error(`refusing path "${display}": target exists but is not a regular file.`);
        }

        const existing = leaf ? await readExistingRegularFile(finalPath) : null;
        const existingBuffer = existing ? existing.buffer : null;
        const decoded = existingBuffer ? decodeLearnText(existingBuffer, finalPath) : { text: '', bom: false };
        const { already, next } = applyRuleToText(decoded.text, heading, ruleLines);
        if (already) return { status: 'already', path: finalPath, backupPath: null, ruleLines };

        const nextText = `${decoded.bom ? '\uFEFF' : ''}${next}`;
        const nextBuffer = Buffer.from(nextText, 'utf8');
        if (nextBuffer.length > LEARN_LIMITS.maxFileBytes) {
          throw new Error(`resulting file "${finalPath}" would be too large (${nextBuffer.length} bytes; limit ${LEARN_LIMITS.maxFileBytes} bytes).`);
        }

        let backupPath = null;
        try {
          if (existingBuffer !== null) backupPath = await createVerifiedBackup(finalPath, existingBuffer);
          await writeFileAtomically(finalPath, nextBuffer, existing ? existing.mode : undefined);
        } catch (error) {
          const backupNote = backupPath ? ` (backup kept at "${backupPath}")` : '';
          throw new Error(`could not write "${finalPath}": ${errorMessage(error)}${backupNote}`);
        }
        return { status: 'committed', path: finalPath, backupPath, ruleLines };
      });
    });
  }

  function buildLearnSpecs() {
    if (!canDefineTools) return [];
    return [defineTool({
      name: 'learn',
      description: 'Propose, list, or commit a durable session rule into AGENTS.md or a skill markdown file after user approval. Commits are restricted to safe relative paths inside the session workspace (plus configured learn roots), back up existing files, and write atomically. Call with action:"help" for full rules, limits and examples.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['propose', 'commit', 'list', 'help'],
          description: 'propose (record only), commit (write after approval), list (show proposals), help (usage and safety limits).',
        },
        rule: { type: 'string', description: 'Durable rule text. Required for propose and commit; non-empty, <= 8 KiB and <= 64 lines. Each non-empty line is inserted as a markdown bullet.' },
        target: { type: 'string', enum: ['agents', 'skill', 'none'], description: 'Where the rule belongs: agents (default), skill (requires path) or none (record only).' },
        path: { type: 'string', description: 'Relative file path, e.g. "AGENTS.md" or ".agents/skills/demo/SKILL.md". Absolute paths, drive/UNC/device paths, "..", trailing dots/spaces, reserved Windows names, colons and symlinks are rejected. Defaults to AGENTS.md.' },
        section: { type: 'string', description: 'Single-line markdown heading to insert under or append (default "## Rules").' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: async (rawArgs, exec) => {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        try {
          switch (action) {
            case 'help':
              return LEARN_HELP;
            case 'list': {
              const list = proposalListFor(rootKeyOf(exec && exec.agent));
              if (list.length === 0) return '(none)';
              return list.map((entry, index) => `${index + 1}. [${entry.target}${entry.committed ? ' committed' : ''}] ${entry.rule}`).join('\n');
            }
            case 'propose': {
              const ruleLines = normalizeRule(args.rule);
              const rule = ruleLines.join('\n');
              const target = normalizeTarget(args.target);
              const heading = normalizeSection(args.section);
              const segments = parseLearnPathArgument(args.path, target);
              const path = segments.join('/');
              proposalListFor(rootKeyOf(exec && exec.agent)).push({ rule, target, path, section: heading, committed: false });
              const where = target === 'agents' && path === 'AGENTS.md' ? target : `${target} -> ${path}`;
              return `Proposed (${where}):\n${rule}\nWait for user approval before calling \`learn{action:"commit"}\`.`;
            }
            case 'commit': {
              const result = await commitLearnRule(args, exec);
              const rule = result.ruleLines.join('\n');
              const list = proposalListFor(rootKeyOf(exec && exec.agent));
              for (const entry of list) if (entry.rule === rule) entry.committed = true;
              if (result.status === 'already') return `Already present in ${result.path}; no changes written.`;
              const backupNote = result.backupPath ? ` Backup: ${result.backupPath}.` : ' (new file)';
              return `Committed to ${result.path}.${backupNote}`;
            }
            default:
              throw new Error(`unknown action "${action || '(missing)'}". Valid actions: propose, commit, list, help. ${LEARN_USAGE}`);
          }
        } catch (error) {
          throw new Error(`learn${action ? ` ${action}` : ''} failed: ${errorMessage(error)}`);
        }
      },
    })];
  }
  const learnSpecs = buildLearnSpecs();

  // =========================================================================
  // /run-workflow
  // =========================================================================

  const runsByRoot = new Map();
  const activeRuns = new Set();
  let runSequence = 0;

  const workflowDefaults = {
    concurrency: clampWorkflowOption(deps.workflowConcurrency, 1, WORKFLOW_DEFAULTS.maxConcurrency, WORKFLOW_DEFAULTS.concurrency),
    timeoutMs: clampWorkflowOption(deps.workflowTimeoutMs, 10, WORKFLOW_DEFAULTS.maxTimeoutMs, WORKFLOW_DEFAULTS.timeoutMs),
  };

  function pushWarning(run, message) {
    if (run.warnings.length < 20) run.warnings.push(oneLine(message, 400));
  }

  function countMemberStates(run) {
    const counts = { queued: 0, working: 0, done: 0, failed: 0, timeout: 0, cancelled: 0, unknown: 0 };
    for (const member of run.members) {
      if (Object.prototype.hasOwnProperty.call(counts, member.state)) counts[member.state] += 1;
    }
    return counts;
  }

  function finishMember(member, state, details = {}) {
    if (TERMINAL_MEMBER_STATES.has(member.state)) return false;
    member.state = state;
    if (Object.prototype.hasOwnProperty.call(details, 'result')) member.result = details.result ?? null;
    if (Object.prototype.hasOwnProperty.call(details, 'error')) member.error = details.error ?? null;
    if (Object.prototype.hasOwnProperty.call(details, 'stopReason')) member.stopReason = details.stopReason ?? null;
    member.finishedAt = Date.now();
    return true;
  }

  function stopMemberOnce(run, member) {
    if (member.stopPromise) return member.stopPromise;
    const activation = member.activation;
    const childId = member.sessionId;
    member.stopPromise = (async () => {
      if (childId) {
        try {
          stopChild(ctx, run.agent, childId);
        } catch (error) {
          pushWarning(run, `could not interrupt @${member.name}: ${errorMessage(error)}`);
        }
      }
      if (activation && typeof activation.dispose === 'function') {
        try {
          await activation.dispose();
        } catch (error) {
          pushWarning(run, `could not dispose @${member.name}: ${errorMessage(error)}`);
        }
      }
    })();
    return member.stopPromise;
  }

  function requestCancel(run, reason) {
    if (!run || run.finished || run.cancelled) return false;
    const kind = reason && typeof reason.kind === 'string' ? reason.kind : 'cancelled';
    const message = reason && reason.message ? String(reason.message) : 'cancelled';
    run.cancelled = true;
    run.cancelKind = kind;
    run.cancelReason = { kind, message };
    for (const member of run.members) {
      if (member.state === 'queued') {
        finishMember(member, 'cancelled', { error: message });
      } else if (member.state === 'working') {
        const controller = member.controller;
        if (controller && !controller.signal.aborted) {
          try {
            controller.abort({ kind: 'cancelled', message });
          } catch {
            // AbortController.abort does not throw in practice; keep cancelling the rest.
          }
        }
        void stopMemberOnce(run, member);
      }
    }
    return true;
  }

  function finalizeRun(run) {
    if (run.finished) return;
    for (const member of run.members) {
      if (member.state === 'queued') {
        finishMember(member, 'cancelled', {
          error: run.cancelled ? (run.cancelReason ? run.cancelReason.message : 'cancelled') : 'batch finished before this slice started',
        });
      }
    }
    for (const disposeEvent of [...run.eventDisposers]) {
      try { disposeEvent(); } catch { /* listener cleanup is best effort */ }
    }
    run.eventDisposers.clear();
    run.finished = true;
    run.finishedAt = Date.now();
    const counts = countMemberStates(run);
    if (run.cancelKind === 'superseded') run.outcome = 'superseded';
    else if (run.cancelled) run.outcome = 'cancelled';
    else if (counts.done === run.total) run.outcome = 'completed';
    else if (counts.done === 0) run.outcome = counts.failed + counts.timeout + counts.unknown > 0 ? 'failed' : 'cancelled';
    else run.outcome = 'completed with failures';
    activeRuns.delete(run);
  }

  function applySubagentResult(run, member, raw) {
    const verdict = classifySubagentResult(raw);
    if (verdict.ok) {
      finishMember(member, 'done', { result: (verdict.text || '').slice(0, WORKFLOW_DEFAULTS.resultStoreChars), error: null, stopReason: verdict.stopReason });
    } else {
      finishMember(member, 'failed', {
        result: verdict.text ? verdict.text.slice(0, WORKFLOW_DEFAULTS.resultStoreChars) : null,
        error: verdict.error,
        stopReason: verdict.stopReason,
      });
    }
  }

  function observeSubagentEnd(run, childId) {
    const on = ctx && typeof ctx.on === 'function' ? ctx.on.bind(ctx) : null;
    if (!on) return null;
    let settle;
    let settled = false;
    const promise = new Promise((resolvePromise) => { settle = resolvePromise; });
    let unsubscribe = null;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      try {
        if (typeof unsubscribe === 'function') unsubscribe();
        else if (unsubscribe && typeof unsubscribe.dispose === 'function') unsubscribe.dispose();
      } catch {
        // Removing an event listener is best effort.
      }
    };
    const handler = (payload) => {
      if (settled) return;
      const id = payload && (payload.id ?? payload.childId ?? payload.targetId);
      if (id !== childId) return;
      settled = true;
      dispose();
      settle(payload);
    };
    try {
      unsubscribe = on('subagent/end', handler);
    } catch {
      return null;
    }
    if (typeof unsubscribe !== 'function' && !(unsubscribe && typeof unsubscribe.dispose === 'function')) {
      // Without an unsubscribe handle this fallback would leak listeners; do not use it.
      return null;
    }
    run.eventDisposers.add(dispose);
    return {
      promise,
      dispose: () => {
        dispose();
        run.eventDisposers.delete(dispose);
      },
    };
  }

  async function runMember(run, member) {
    if (run.cancelled) {
      finishMember(member, 'cancelled', { error: run.cancelReason ? run.cancelReason.message : 'cancelled' });
      return;
    }
    member.state = 'working';
    member.startedAt = Date.now();
    const controller = new AbortController();
    member.controller = controller;
    const timeoutMs = run.timeoutMs;
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort({ kind: 'timeout', message: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let activation = null;
    let eventCleanup = null;
    try {
      const signal = controller.signal;
      const spawnPromise = Promise.resolve().then(() => spawnChild(ctx, {
        parent: run.agent,
        label: `${member.name} (${member.index + 1}/${run.total})`,
        text: slicePrompt(run, member),
        model: run.model,
        signal,
      }));
      try {
        activation = await raceWithSignal(spawnPromise, signal);
      } catch (error) {
        if (signal.aborted) {
          // If the host's spawn resolves after we gave up waiting, stop that late child.
          spawnPromise.then((late) => {
            if (!late) return;
            const lateId = typeof late === 'object' ? (late.childId ?? late.id ?? late.sessionId ?? null) : null;
            void stopMemberOnce(run, { name: member.name, activation: late, sessionId: lateId, stopPromise: null });
          }, () => {});
        }
        throw error;
      }
      if (signal.aborted) throw abortReasonOf(signal);
      member.activation = activation;

      const childId = activation && typeof activation === 'object' ? (activation.childId ?? activation.id ?? activation.sessionId) : null;
      if (typeof childId !== 'string' || !childId) {
        if (activation && typeof activation.dispose === 'function') await activation.dispose().catch(() => {});
        finishMember(member, 'failed', { error: 'spawnChild returned no child id; the slice was not started' });
        return;
      }
      member.sessionId = childId;

      const resultPromise = resultPromiseOf(activation);
      if (resultPromise) {
        let raw;
        try {
          raw = await raceWithSignal(resultPromise, signal);
        } catch (error) {
          if (signal.aborted) throw abortReasonOf(signal);
          throw new Error(`child result failed: ${errorMessage(error)}`);
        }
        if (signal.aborted) throw abortReasonOf(signal);
        applySubagentResult(run, member, raw);
        return;
      }

      const eventPromise = observeSubagentEnd(run, childId);
      if (eventPromise) {
        eventCleanup = eventPromise.dispose;
        let raw;
        try {
          raw = await raceWithSignal(eventPromise.promise, signal);
        } catch (error) {
          if (signal.aborted) throw abortReasonOf(signal);
          throw error;
        }
        if (signal.aborted) throw abortReasonOf(signal);
        applySubagentResult(run, member, raw);
        return;
      }

      finishMember(member, 'unknown', {
        error: 'host returned no completion handle; the slice was dispatched but its outcome cannot be verified',
      });
    } catch (error) {
      if (controller.signal.aborted) {
        const reason = abortReasonOf(controller.signal);
        if (member.activation) void stopMemberOnce(run, member);
        if (reason.kind === 'timeout') finishMember(member, 'timeout', { error: reason.message || `timed out after ${timeoutMs}ms` });
        else finishMember(member, 'cancelled', { error: reason.message || 'cancelled' });
      } else {
        finishMember(member, 'failed', { error: errorMessage(error) });
        if (member.activation) void stopMemberOnce(run, member);
      }
    } finally {
      clearTimeout(timer);
      if (eventCleanup) {
        try { eventCleanup(); } catch { /* ignore */ }
        run.eventDisposers.delete(eventCleanup);
      }
      const leftoverActivation = member.activation;
      member.controller = null;
      member.activation = null;
      // Normal completion or "unknown": release the activation handle here.
      // Timeout/cancel paths already own disposal through stopMemberOnce().
      if (leftoverActivation && typeof leftoverActivation.dispose === 'function' && !member.stopPromise) {
        try {
          void Promise.resolve(leftoverActivation.dispose()).catch((error) => {
            pushWarning(run, `could not dispose @${member.name}: ${errorMessage(error)}`);
          });
        } catch (error) {
          pushWarning(run, `could not dispose @${member.name}: ${errorMessage(error)}`);
        }
      }
      if (member.state === 'working' || member.state === 'queued') {
        finishMember(member, 'failed', { error: 'internal error: slice settled without an outcome' });
      }
      if (!member.finishedAt) member.finishedAt = Date.now();
    }
  }

  async function runPool(run) {
    let nextIndex = 0;
    const worker = async () => {
      while (!run.cancelled) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= run.members.length) return;
        const member = run.members[index];
        try {
          await runMember(run, member);
        } catch (error) {
          finishMember(member, 'failed', { error: `internal error while running slice: ${errorMessage(error)}` });
          if (member.activation) void stopMemberOnce(run, member);
        }
      }
    };
    const workerCount = Math.max(1, Math.min(run.concurrency, run.members.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  function launchRun(run) {
    const task = (async () => {
      try {
        await runPool(run);
      } catch (error) {
        pushWarning(run, `runner error: ${errorMessage(error)}`);
        for (const member of run.members) {
          if (member.state === 'queued' || member.state === 'working') {
            finishMember(member, 'failed', { error: `workflow runner error: ${errorMessage(error)}` });
          }
        }
      } finally {
        finalizeRun(run);
        run.resolveDone(run);
      }
    })();
    task.catch(() => {});
    backgroundTasks.set(run, task);
  }

  function formatMemberLine(member) {
    const item = oneLine(member.item, 80);
    let tail = '';
    if (member.state === 'done') tail = ` -> ${oneLine(member.result || '(no output)', 320)}`;
    else if (TERMINAL_MEMBER_STATES.has(member.state)) tail = ` -> ${oneLine(member.error || member.state, 320)}`;
    return `@${member.name} [${member.state}] ${item}${tail}`;
  }

  function buildRunStatus(run) {
    const counts = countMemberStates(run);
    const slices = `${run.total} slice${run.total === 1 ? '' : 's'}`;
    let header;
    if (!run.finished) {
      const phase = run.cancelled ? 'cancelling' : 'running';
      header = `Workflow ${run.id} ${phase}: ${counts.done}/${run.total} done, ${counts.working} working, ${counts.queued} queued, ${counts.failed} failed, ${counts.timeout} timed out, ${counts.cancelled} cancelled, ${counts.unknown} unknown.`;
    } else {
      const outcome = TERMINAL_OUTCOMES.has(run.outcome) ? run.outcome : 'finished';
      const reason = run.cancelReason && run.cancelReason.message ? ` (${oneLine(run.cancelReason.message, 200)})` : '';
      header = `Workflow ${run.id} ${outcome}: ${slices} — ${counts.done} done, ${counts.failed} failed, ${counts.timeout} timed out, ${counts.cancelled} cancelled, ${counts.unknown} unknown.${reason}`;
    }
    const lines = run.members.map(formatMemberLine);
    if (run.warnings.length > 0) lines.push(`Warnings: ${run.warnings.join('; ')}`);
    return [header, ...lines].join('\n');
  }

  function clampWorkflowOption(value, min, max, fallback) {
    if (!Number.isInteger(value) || value < min || value > max) return fallback;
    return value;
  }

  function parseWorkflowStartArgs(args) {
    const brief = typeof args.brief === 'string' ? args.brief.trim() : '';
    if (!brief) throw new Error('`brief` is required and must be non-empty text.');
    if (brief.length > WORKFLOW_DEFAULTS.maxBriefChars) {
      throw new Error(`\`brief\` is too long (${brief.length} characters; limit ${WORKFLOW_DEFAULTS.maxBriefChars}).`);
    }
    if (!Array.isArray(args.items)) throw new Error('`items` is required and must be an array of non-empty strings.');
    if (args.items.length === 0) throw new Error('`items` must contain at least one item.');
    if (args.items.length > WORKFLOW_DEFAULTS.maxItems) {
      throw new Error(`too many items (${args.items.length}; limit ${WORKFLOW_DEFAULTS.maxItems}).`);
    }
    const items = [];
    for (let index = 0; index < args.items.length; index += 1) {
      const raw = args.items[index];
      if (typeof raw !== 'string') throw new Error(`items[${index}] must be a string.`);
      const item = raw.trim();
      if (!item) throw new Error(`items[${index}] is empty; every item must be non-empty text.`);
      if (item.length > WORKFLOW_DEFAULTS.maxItemChars) {
        throw new Error(`items[${index}] is too long (${item.length} characters; limit ${WORKFLOW_DEFAULTS.maxItemChars}).`);
      }
      items.push(item);
    }

    let base = 'slice';
    if (args.name !== undefined && args.name !== null) {
      if (typeof args.name !== 'string') throw new Error('`name` must be a string when provided.');
      base = args.name.toLowerCase().replace(/[^a-z0-9-]/gu, '').slice(0, 24).replace(/^-+|-+$/gu, '') || 'slice';
    }

    let concurrency = workflowDefaults.concurrency;
    if (args.concurrency !== undefined && args.concurrency !== null) {
      if (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > WORKFLOW_DEFAULTS.maxConcurrency) {
        throw new Error(`\`concurrency\` must be an integer between 1 and ${WORKFLOW_DEFAULTS.maxConcurrency}.`);
      }
      concurrency = args.concurrency;
    }

    let timeoutMs = workflowDefaults.timeoutMs;
    if (args.timeoutMs !== undefined && args.timeoutMs !== null) {
      if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < WORKFLOW_DEFAULTS.minTimeoutMs || args.timeoutMs > WORKFLOW_DEFAULTS.maxTimeoutMs) {
        throw new Error(`\`timeoutMs\` must be an integer between ${WORKFLOW_DEFAULTS.minTimeoutMs} and ${WORKFLOW_DEFAULTS.maxTimeoutMs} milliseconds.`);
      }
      timeoutMs = args.timeoutMs;
    }

    let model;
    if (args.model !== undefined && args.model !== null) {
      if (typeof args.model !== 'string') throw new Error('`model` must be a string when provided.');
      model = args.model.trim() || undefined;
      if (model && model.length > 200) throw new Error('`model` is too long (limit 200 characters).');
    }

    return { brief, items, base, concurrency, timeoutMs, model };
  }

  async function startWorkflow(args, exec) {
    const agent = exec && exec.agent;
    if (!agent) throw new Error('a live agent/session context is required.');
    if (exec.signal && exec.signal.aborted) throw new Error('the tool call was already aborted; nothing was started.');
    const parsed = parseWorkflowStartArgs(args);
    const key = rootKeyOf(agent);

    // Serialize start per root so two concurrent starts cannot both replace the
    // same previous run and leave one of them running unmanaged.
    const launched = await withKeyLock(`workflow-start:${key}`, async () => {
      const nextId = `wf-${runSequence + 1}`;
      const previous = runsByRoot.get(key);
      let note = '';
      if (previous && !previous.finished) {
        requestCancel(previous, { kind: 'superseded', message: `superseded by workflow ${nextId}` });
        await settleWithin(previous.done, WORKFLOW_DEFAULTS.supersedeGraceMs);
        note = `Superseded workflow ${previous.id}.\n`;
      }
      runSequence += 1;
      const id = `wf-${runSequence}`;

      let resolveDone;
      const done = new Promise((resolvePromise) => { resolveDone = resolvePromise; });
      const run = {
        id,
        seq: runSequence,
        key,
        agent,
        brief: parsed.brief,
        model: parsed.model,
        base: parsed.base,
        concurrency: parsed.concurrency,
        timeoutMs: parsed.timeoutMs,
        total: parsed.items.length,
        members: parsed.items.map((item, index) => ({
          index,
          name: `${parsed.base}-${index + 1}`,
          item,
          state: 'queued',
          result: null,
          error: null,
          stopReason: null,
          sessionId: null,
          activation: null,
          controller: null,
          stopPromise: null,
          startedAt: null,
          finishedAt: null,
        })),
        cancelled: false,
        cancelKind: null,
        cancelReason: null,
        finished: false,
        outcome: null,
        warnings: [],
        eventDisposers: new Set(),
        startedAt: Date.now(),
        finishedAt: null,
        done,
        resolveDone,
      };
      runsByRoot.set(key, run);
      activeRuns.add(run);
      launchRun(run);
      return { run, supersededNote: note };
    });
    const { run, supersededNote } = launched;

    if (args.wait === true) {
      const signal = exec.signal;
      let onAbort = null;
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => requestCancel(run, { kind: 'cancelled', message: 'tool call cancelled while waiting' });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        await run.done;
      } finally {
        if (onAbort && signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      }
      return buildRunStatus(run);
    }

    const memberList = run.members.map((member) => `@${member.name}`).join(', ');
    return `${supersededNote}Queued ${run.total} slice${run.total === 1 ? '' : 's'} in workflow ${run.id} (concurrency ${run.concurrency}, per-slice timeout ${run.timeoutMs}ms): ${memberList}.\nPoll with run_workflow{action:"status"} for per-slice results and the final summary.`;
  }

  async function runWorkflowAction(action, args, exec) {
    switch (action) {
      case 'help':
        return WORKFLOW_HELP;
      case 'start':
        return startWorkflow(args, exec);
      case 'status': {
        const run = runsByRoot.get(rootKeyOf(exec && exec.agent));
        return run ? buildRunStatus(run) : '(no batch running)';
      }
      case 'cancel': {
        const run = runsByRoot.get(rootKeyOf(exec && exec.agent));
        if (!run) return '(no batch running)';
        if (run.finished) return `Workflow ${run.id} already finished (${run.outcome}); nothing to cancel.`;
        const alreadyCancelled = run.cancelled;
        if (!alreadyCancelled) requestCancel(run, { kind: 'cancelled', message: 'cancelled by user' });
        const finished = await settleWithin(run.done, WORKFLOW_DEFAULTS.cancelGraceMs);
        const lead = alreadyCancelled
          ? `Cancellation was already requested for workflow ${run.id}.`
          : `Cancellation requested for workflow ${run.id}.`;
        const tail = finished ? '' : ' It is still unwinding; poll status.';
        return `${lead}${tail}\n${buildRunStatus(run)}`;
      }
      default:
        throw new Error(`unknown action "${action || '(missing)'}". Valid actions: start, status, cancel, help. ${WORKFLOW_USAGE}`);
    }
  }

  function buildWorkflowSpecs() {
    if (!canDefineTools) return [];
    return [defineTool({
      name: 'run_workflow',
      description: 'Run independent task slices as separate child agents with bounded concurrency, per-slice results and a final summary. State is isolated per root. Actions: start, status, cancel, help. Call with action:"help" for options, limits and state semantics.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['start', 'status', 'cancel', 'help'],
          description: 'start a batch, inspect this root\'s latest batch, cancel it, or show usage and limits.',
        },
        brief: { type: 'string', description: 'Shared instructions for every slice (required for start; <= 8000 chars).' },
        items: { type: 'array', items: { type: 'string' }, description: 'Required for start: 1..32 non-empty slice items; each becomes its own child agent.' },
        name: { type: 'string', description: 'Optional label prefix for slices (default "slice" -> slice-1, slice-2, ...).' },
        concurrency: { type: 'integer', description: 'Maximum children running at once (1..8; default 4).' },
        timeoutMs: { type: 'integer', description: 'Per-slice timeout in milliseconds (50..1800000; default 600000). Timed-out children are interrupted.' },
        model: { type: 'string', description: 'Optional provider/model route passed to spawnChild.' },
        wait: { type: 'boolean', description: 'When true, wait for completion and return the final per-slice summary; otherwise return immediately and poll with status.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: async (rawArgs, exec) => {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        try {
          return await runWorkflowAction(action, args, exec ?? {});
        } catch (error) {
          throw new Error(`run_workflow${action ? ` ${action}` : ''} failed: ${errorMessage(error)}`);
        }
      },
    })];
  }
  const workflowSpecs = buildWorkflowSpecs();

  // =========================================================================
  // Prompt command registration (idempotent, collision-tolerant, disposable)
  // =========================================================================

  let activeRegistration = null;

  function disposeRegistration(registration) {
    if (!registration || registration.disposed) return;
    registration.disposed = true;
    for (const entry of [...registration.entries].reverse()) {
      try {
        if (typeof entry.effectHandle === 'function') entry.effectHandle();
        else if (entry.effectHandle && typeof entry.effectHandle.dispose === 'function') entry.effectHandle.dispose();
      } catch (error) {
        logWarn(ctx, `dsh-agy-native: command "${entry.name}" cleanup failed: ${errorMessage(error)}`);
      }
      try {
        entry.cleanup();
      } catch (error) {
        logWarn(ctx, `dsh-agy-native: command "${entry.name}" disposer failed: ${errorMessage(error)}`);
      }
    }
    registration.entries.clear();
    if (activeRegistration === registration) activeRegistration = null;
  }

  function registerLearnHandler() {
    return wrapCommandHandler('learn', (invocation) => {
      const rawInput = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
      if (/^(?:help|--help|-h)$/iu.test(rawInput)) return { kind: 'success', text: LEARN_HELP };
      if (rawInput.length > MAX_COMMAND_INPUT_CHARS) {
        return { kind: 'error', text: `/learn: focus is too long (${rawInput.length} characters; limit ${MAX_COMMAND_INPUT_CHARS}). Usage: /learn [focus]` };
      }
      if (!canDefineTools || learnSpecs.length === 0) {
        return { kind: 'error', text: '/learn: the learn tool is unavailable in this host (defineTool/tools.register missing).' };
      }
      if (typeof mount !== 'function') return { kind: 'error', text: '/learn: tool mounting is unavailable in this host.' };
      mount('learn', learnSpecs, null);
      const text = `[agy /learn] Extract durable preferences${rawInput ? ` (${rawInput})` : ''}. Call the \`learn\` tool with action:"propose", show the proposed rule to the user, and wait for the user's approval before calling action:"commit". Commits are limited to safe relative paths inside this workspace; call learn{action:"help"} for the rules.`;
      if (!steerAgent(createUserMessage, invocation.agent, text, '/learn', { asUser: true })) {
        if (typeof unmount === 'function') unmount('learn');
        return { kind: 'error', text: '/learn: session cannot accept steered messages (no live agent/session); tool mount rolled back.' };
      }
      return { kind: 'success', text: 'Learn active.' };
    });
  }

  function registerWorkflowHandler() {
    return wrapCommandHandler('run-workflow', (invocation) => {
      const rawInput = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
      if (/^(?:help|--help|-h)$/iu.test(rawInput)) return { kind: 'success', text: WORKFLOW_HELP };
      if (!rawInput) {
        return { kind: 'error', text: '/run-workflow requires <batch task>. Usage: /run-workflow <batch task> — e.g. /run-workflow fix each failing test file in parallel' };
      }
      if (rawInput.length > MAX_COMMAND_INPUT_CHARS) {
        return { kind: 'error', text: `/run-workflow: input is too long (${rawInput.length} characters; limit ${MAX_COMMAND_INPUT_CHARS}). Usage: /run-workflow <batch task>` };
      }
      if (!canDefineTools || workflowSpecs.length === 0) {
        return { kind: 'error', text: '/run-workflow: the run_workflow tool is unavailable in this host (defineTool/tools.register missing).' };
      }
      if (typeof mount !== 'function') return { kind: 'error', text: '/run-workflow: tool mounting is unavailable in this host.' };
      mount('batch', workflowSpecs, null);
      const text = `[agy /run-workflow] Split the work into independent items and call \`run_workflow{action:"start", brief:"...", items:[...]}\`, then show the per-item results and summary: ${rawInput}`;
      if (!steerAgent(createUserMessage, invocation.agent, text, '/run-workflow', { asUser: true })) {
        if (typeof unmount === 'function') unmount('batch');
        return { kind: 'error', text: '/run-workflow: session cannot accept steered messages (no live agent/session); tool mount rolled back.' };
      }
      return { kind: 'success', text: 'Workflow active.' };
    });
  }

  function buildCommandDefinitions() {
    const definitions = PROMPT_COMMANDS.map((spec) => ({
      name: spec.name,
      description: spec.description,
      input: { hint: spec.hint },
      required: spec.required,
      handler: createPromptHandler(spec, createUserMessage),
    }));
    definitions.push(
      {
        name: 'learn',
        description: 'Learn a durable preference or rule and commit it safely into AGENTS.md or a skill file',
        input: { hint: '[focus] | help' },
        handler: registerLearnHandler(),
      },
      {
        name: 'run-workflow',
        description: 'Run independent task slices as separate child agents in parallel and summarise each result',
        input: { hint: '<batch task> | help' },
        handler: registerWorkflowHandler(),
      },
    );
    for (const definition of definitions) {
      const checked = validateCommandDefinition(definition);
      definition.name = checked.name;
      definition.description = checked.description;
      definition.input = { hint: checked.hint };
      delete definition.required;
    }
    return definitions;
  }
  const commandDefinitions = buildCommandDefinitions();

  /**
   * Register every prompt command once per commands service. Idempotent for the
   * same service; a colliding name is skipped and reported in `skipped`, never
   * fatal. Returns { registered, skipped, dispose }.
   */
  function registerPromptCommands(commands) {
    if (!commands || typeof commands.register !== 'function') {
      throw new TypeError('registerPromptCommands(commands): commands.register must be a function');
    }
    if (activeRegistration && activeRegistration.commands === commands) {
      return activeRegistration.report;
    }
    if (activeRegistration) disposeRegistration(activeRegistration);

    const registration = {
      commands,
      entries: new Set(),
      disposed: false,
      report: null,
    };
    const registered = [];
    const skipped = [];

    for (const definition of commandDefinitions) {
      const name = definition.name;
      const handler = definition.handler;
      let rawDisposer = null;
      try {
        validateCommandDefinition(definition);
        rawDisposer = commands.register({
          name,
          description: definition.description,
          input: { hint: definition.input.hint },
          handler: (...handlerArgs) => handler(...handlerArgs),
        });
      } catch (error) {
        const reason = errorMessage(error);
        skipped.push({ name, reason });
        logWarn(ctx, `dsh-agy-native: skipped prompt command /${name}: ${reason}`);
        continue;
      }

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          if (typeof rawDisposer === 'function') rawDisposer();
          else if (rawDisposer && typeof rawDisposer.dispose === 'function') rawDisposer.dispose();
        } catch (error) {
          logWarn(ctx, `dsh-agy-native: /${name} disposer threw: ${errorMessage(error)}`);
        }
        for (const entry of [...registration.entries]) {
          if (entry.name === name) registration.entries.delete(entry);
        }
      };
      const entry = { name, cleanup, effectHandle: null };
      registration.entries.add(entry);
      registered.push(name);
      if (typeof ctx.effect === 'function') {
        try {
          const handle = ctx.effect(() => cleanup);
          entry.effectHandle = typeof handle === 'function' || (handle && typeof handle.dispose === 'function') ? handle : null;
        } catch (error) {
          logWarn(ctx, `dsh-agy-native: could not attach lifecycle cleanup for /${name}: ${errorMessage(error)}`);
        }
      }
    }

    const report = {
      registered,
      skipped,
      dispose: () => disposeRegistration(registration),
    };
    registration.report = report;
    if (registration.entries.size > 0) activeRegistration = registration;
    return report;
  }

  function disposePromptCommands() {
    if (!activeRegistration) return false;
    disposeRegistration(activeRegistration);
    return true;
  }

  // =========================================================================
  // Plugin lifecycle: cancel active runs if the host disposes this scope.
  // =========================================================================

  async function dispose() {
    disposePromptCommands();
    const runs = [...activeRuns];
    for (const run of runs) requestCancel(run, { kind: 'cancelled', message: 'plugin disposed' });
    if (runs.length > 0) {
      await Promise.all(runs.map((run) => settleWithin(run.done, WORKFLOW_DEFAULTS.supersedeGraceMs)));
    }
    if (typeof unmount === 'function') {
      for (const feature of ['learn', 'batch']) {
        try {
          unmount(feature);
        } catch (error) {
          logWarn(ctx, `dsh-agy-native: could not unmount "${feature}" while disposing: ${errorMessage(error)}`);
        }
      }
    }
    activeRuns.clear();
    runsByRoot.clear();
    proposalsByRoot.clear();
    return runs.length;
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => { void dispose(); });
    } catch (error) {
      logWarn(ctx, `dsh-agy-native: could not attach commands lifecycle cleanup: ${errorMessage(error)}`);
    }
  }

  return { registerPromptCommands, disposePromptCommands, dispose };
}
