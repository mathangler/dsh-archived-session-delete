/**
 * archived-session-delete — transport-free, platform-neutral business logic.
 *
 * This module owns the deletion semantics and never touches `req`/`res`. It is
 * deliberately separated from `index.js` so the rules can be unit-tested in
 * plain Node, and so the HTTP adapter stays a thin, auditable shim.
 *
 * PLATFORM NEUTRALITY (why this file uses `node:fs` rather than a shell):
 * the previous revision built PowerShell scripts and ran them through
 * `ctx.shell`. That seam is NOT a PowerShell seam — `@deepseek-ai/dsh-shell` is
 * an "abstract bash executor", and the host composes exactly one provider:
 *
 *   - win32                     -> `pwsh -NoProfile -Command <script>`
 *   - darwin / linux (and rest) -> `bash -c <script>`
 *
 * So on macOS and Linux the PowerShell text was handed to bash, which answered
 * `bash: =: command not found` / `syntax error near unexpected token '('` and
 * exited non-zero; every operation failed with "could not locate the session on
 * disk". The path construction had the same bug in miniature: a hardcoded
 * `'\\'` joiner produced `~/.dsh\sessions` on POSIX, which is a legal (and
 * useless) filename, not a directory.
 *
 * Node's own filesystem API is the same on all three platforms, needs no
 * shell, no external binary, no quoting rules and no JSON round-trip, so it is
 * the only implementation here. Paths are built with `node:path`, which picks
 * the separator from the runtime platform.
 *
 * What a delete removes, matching the `clean-dsh-sessions` skill for one
 * session:
 *   1. the session data directory   <dshHome>/sessions/<project-dir>/<id>/
 *   2. its projcache record         <dshHome>/storages/session_projcache/sessions/<id>.json*
 *   3. its index entries            global.archivedSessionIds and
 *                                   tables.workspaces[*].sessionIds
 *
 * Index pruning goes through the live `workspaceRegistry` rather than editing
 * `workspace.json`: the running Host keeps that file in memory and rewrites it
 * wholesale on its next mutation, so a direct file edit is silently reverted.
 *
 * @module dsh-archived-session-delete/host-core
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
// A namespace import, not a named one: `createZstdDecompress` only exists on
// newer runtimes, and a named import of a missing export fails at module load
// time instead of letting the caller fall through to "lineage unknown".
import * as nodeZlib from 'node:zlib';
import { scanLogFiles } from './log-scan.js';

/** Session ids are opaque, but only this alphabet is ever accepted. */
const SAFE_ID = /^[A-Za-z0-9_$.-]+$/;

/** How many session directories are sized at once; I/O bound, modest pool. */
const SCAN_CONCURRENCY = 8;

/** How many unreferenced attachment metadata reads run at once. */
const ATTACHMENT_META_CONCURRENCY = 8;

/**
 * How much of a session log may be read while hunting for its header record.
 * A header is a few hundred bytes; the cap only stops a corrupt or unexpected
 * file from streaming megabytes through the decompressor.
 */
const MAX_HEADER_BYTES = 64 * 1024;

/** Recursive-remove retries: Windows AV/indexers transiently lock directories. */
const RM_MAX_RETRIES = 3;
const RM_RETRY_DELAY_MS = 100;
/** Wait for a disposed live session's persistence writer to release its claim. */
const NATIVE_DETACH_WAIT_MS = 3000;
const NATIVE_DETACH_POLL_MS = 40;

/** Attachment cleanup refuses to touch anything younger than this. */
const CLEANUP_STALE_MS = 24 * 60 * 60 * 1000;

/** A spill directory is named after the first 12 hex digits of sha256(id). */
const SPILL_SESSION_RE = /^session-([0-9a-f]{12})$/;

/** A content-addressed attachment digest. */
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** Any session-log version this runtime can read. */
const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

/** The four independent file-cleanup categories. */
const CLEANUP_CATEGORIES = Object.freeze(['spill', 'projcache', 'attachments', 'staging']);

/**
 * DSH's on-disk session-directory encoding (dsh-session-persistence-jsonl).
 *
 * Session ids are arbitrary branded strings, so the persistence backend encodes
 * every code unit outside `[A-Za-z0-9._-]` as `~XXXX`. A session named
 * `team:alpha` therefore lives in `team~003Aalpha`, not in a directory called
 * `team:alpha`. Both directions are total and injective over UTF-16 code units.
 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('invalid session id');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = raw[i];
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/**
 * Decode one session directory name back to its logical id, or null when the
 * name is not valid DSH encoding. Unknown names are never treated as sessions.
 */
function decodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '~') {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else if (/^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      return null;
    }
  }
  return out === '' ? null : out;
}

/** Whether a session directory is the JSONL backend's in-flight deletion residue. */
function isDeletionResidueName(name) {
  return typeof name === 'string' && name.indexOf('~deleting-') !== -1;
}

/** Normalize a JSON field that may be absent, a string, or an array. */
function toList(value) {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

/** The `code` of a Node system error, or an empty string. */
function errorCode(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
}

/**
 * Budgets for the in-process reference caches. Entries are whole log or spill
 * files; the hash budget bounds the total distinct digests held in memory.
 */
export const CACHE_LIMITS = Object.freeze({ maxEntries: 512, maxHashes: 100000 });

/**
 * Create a small LRU cache bounded by entry count and total hash count.
 * Values are shaped `{ hashes: string[], spillHashes?: string[] }`.
 *
 * Map insertion order doubles as the LRU order: `get` moves an entry to the
 * newest position, and `set`/`get` evict the oldest entries until both budgets
 * fit. A single value larger than the hash budget evicts itself, which is
 * preferable to pinning an unbounded result in memory.
 *
 * @param limits - `{ maxEntries, maxHashes }`.
 * @returns `{ get, set, prune, size, hashCount }`.
 */
export function createBoundedCache(limits) {
  const maxEntries = limits !== null && limits !== undefined && Number.isFinite(limits.maxEntries) ? limits.maxEntries : 0;
  const maxHashes = limits !== null && limits !== undefined && Number.isFinite(limits.maxHashes) ? limits.maxHashes : 0;
  const entries = new Map();
  let hashes = 0;
  const countOf = function (value) {
    const own = Array.isArray(value.hashes) ? value.hashes.length : 0;
    const spill = Array.isArray(value.spillHashes) ? value.spillHashes.length : 0;
    return own + spill;
  };
  const evictUntilWithinLimits = function () {
    for (const key of entries.keys()) {
      if (entries.size <= maxEntries && hashes <= maxHashes) break;
      hashes -= countOf(entries.get(key));
      entries.delete(key);
    }
  };
  return {
    get: function (key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set: function (key, value) {
      if (entries.has(key)) {
        hashes -= countOf(entries.get(key));
        entries.delete(key);
      }
      entries.set(key, value);
      hashes += countOf(value);
      evictUntilWithinLimits();
    },
    prune: function (keepKeys) {
      for (const key of [...entries.keys()]) {
        if (keepKeys !== undefined && keepKeys !== null && keepKeys.has(key)) continue;
        hashes -= countOf(entries.get(key));
        entries.delete(key);
      }
    },
    size: function () { return entries.size; },
    hashCount: function () { return hashes; },
  };
}

/** Filesystem error codes passed through to the client for localization. */
const KNOWN_FS_FAILURE_CODES = new Set([
  'EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'ENOTEMPTY', 'EMFILE', 'ENOSPC', 'EROFS', 'EEXIST',
]);

/**
 * Stable code for a host refusal message. Unknown messages return undefined so
 * the client can show the raw text instead of inventing a meaning.
 * @param value - message string or error-like object.
 * @returns a code such as `unsupported-backend`, or undefined.
 */
function failureCode(value) {
  const message = value !== null && value !== undefined && typeof value === 'object' && typeof value.message === 'string'
    ? value.message
    : (value === null || value === undefined ? '' : String(value));
  if (/cannot delete running session/.test(message) || /: session is running/.test(message)) return 'session-running';
  if (/is not the JSONL layout|is not in the JSONL layout|native session deletion is unsupported/.test(message)) return 'unsupported-backend';
  if (/session persistence capabilities|could not list stored sessions/.test(message)) return 'persistence-unavailable';
  if (/has no readable log|session log .* disappeared|could not read a session log|session-log scanner returned no result|could not read session /.test(message)) return 'session-log-unreadable';
  if (/could not read live session|live session state is not readable/.test(message)) return 'live-session-unreadable';
  if (/cannot decode session directory name/.test(message)) return 'session-dir-invalid';
  if (/referenced spill/.test(message)) {
    if (/non-regular|not a regular file|changed while scanning/.test(message)) return 'referenced-spill-unsafe';
    return 'referenced-spill-unreadable';
  }
  if (/lineage is unavailable/.test(message)) return 'lineage-unavailable';
  if (/^projection cache eviction failed/.test(message)) return 'cache-evict-failed';
  if (/^delete failed/.test(message)) return 'delete-failed';
  if (/^refusing to delete outside/.test(message)) return 'path-refused';
  if (/the operation was cancelled/.test(message)) return 'cancelled';
  const raw = value !== null && value !== undefined && typeof value === 'object' ? errorCode(value) : '';
  return KNOWN_FS_FAILURE_CODES.has(raw) ? raw : undefined;
}

/**
 * Convert a caught failure or message into the fields the client needs: a
 * stable code when one is known, and the raw message always.
 * @param value - caught Error, message string, or an already shaped failure.
 */
function failureFields(value) {
  if (value !== null && value !== undefined && typeof value === 'object' && typeof value.error === 'string') {
    const code = typeof value.code === 'string' && value.code !== '' ? value.code : failureCode(value.error);
    return code === undefined ? { error: value.error } : { code: code, error: value.error };
  }
  const text = String(value !== null && value !== undefined && typeof value === 'object' && typeof value.message === 'string'
    ? value.message
    : value);
  const code = failureCode(value);
  return code === undefined ? { error: text } : { code: code, error: text };
}

/** An Error signalling a cancelled read-only request. */
function abortError() {
  const error = new Error('the operation was cancelled');
  error.name = 'AbortError';
  error.code = 'cancelled';
  return error;
}

/** Throw an AbortError when the request's signal has been aborted. */
function throwIfAborted(signal) {
  if (signal !== undefined && signal !== null && signal.aborted === true) throw abortError();
}

/** Whether a caught error is a cancellation. */
function isAbortError(error) {
  return error !== null && error !== undefined && typeof error === 'object' && error.name === 'AbortError';
}

/**
 * Build the method map over the live runtime.
 *
 * @param ctx - the plugin's Cordis context (used only through optional reads).
 * @param options - injected collaborators.
 * @param options.dshHome - absolute DSH home directory, or a `() => string`
 *   resolver. A resolver is honoured per call, so a changed `$DSH_HOME` is
 *   picked up without a restart.
 * @param options.emitRemoved - optional `(sessionId) => void`, the platform's
 *   `api-session/removed` announcement.
 * @param options.tmpdir - optional OS temp directory override for read-only
 *   discovery of prior default spill roots; defaults to `os.tmpdir()`.
 * @returns the method map keyed by endpoint name.
 */
export function createHandlers(ctx, options) {
  const settings = options === null || options === undefined ? {} : options;
  const emitRemoved = settings.emitRemoved;
  const configuredHome = settings.dshHome;
  const homeOf = typeof configuredHome === 'function' ? configuredHome : function () { return configuredHome; };
  const configuredTmp = settings.tmpdir;
  const tempOf = typeof configuredTmp === 'function'
    ? configuredTmp
    : function () { return configuredTmp === undefined ? tmpdir() : configuredTmp; };
  /** Test seam for simulating filesystem removal failures; production uses rm. */
  const removeImpl = typeof settings.rm === 'function' ? settings.rm : rm;

  /**
   * In-memory per-log reference cache for attachment and spill reachability scans.
   * Keyed by absolute log path; an entry is reused only when size, mtime, ctime
   * and inode all still match. DSH logs are append-only, so any normal change
   * invalidates the entry. Rejected/corrupt logs are never cached.
   */
  const attachmentLogCache = createBoundedCache(CACHE_LIMITS);

  /** Per-file cache for attachment references found in referenced spill files. */
  const spillReferenceCache = createBoundedCache(CACHE_LIMITS);

  /** Ids recently announced as removed (dedupe RPC + workspace/session-deleted). */
  const recentlyAnnouncedRemovals = new Map();

  /** Monotonic token for stale-preview detection; bumped by deletes and cleanup. */
  let cleanupRevision = 0;
  function bumpCleanupRevision() {
    cleanupRevision += 1;
    return cleanupRevision;
  }

  /** The DSH home, absolute and normalized, resolved per call. */
  function dshHome() {
    const value = homeOf();
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('the DSH home directory could not be resolved');
    }
    return resolve(value);
  }

  /** `<dshHome>/sessions`, using this platform's separator. */
  function sessionsRoot() {
    return join(dshHome(), 'sessions');
  }

  /** `<dshHome>/storages/session_projcache/sessions`. */
  function cacheRoot() {
    return join(dshHome(), 'storages', 'session_projcache', 'sessions');
  }

  /**
   * The durable attachment root. The active LocalAttachmentStore exposes its
   * configured root; older or test contexts fall back to the default layout.
   */
  function attachmentsRoot() {
    const attachments = ctx.get('attachments');
    if (attachments !== undefined && attachments !== null && typeof attachments.root === 'string' && attachments.root !== '') {
      return resolve(attachments.root);
    }
    return join(dshHome(), 'attachments', 'v1');
  }

  /** The workspace registry, read optionally so a composition without it degrades. */
  function registry() {
    return ctx.get('workspaceRegistry');
  }

  /**
   * The session-persistence service when it exposes the modern deletion API.
   * Older DSH runtimes have only create/open/stat/list and keep the legacy
   * filesystem deletion path; a missing/partial service never disables delete.
   */
  function modernPersistence() {
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || persistence === null) return undefined;
    if (typeof persistence.list !== 'function') return undefined;
    if (typeof persistence.capabilities !== 'function') return undefined;
    if (typeof persistence.reserveDeletion !== 'function') return undefined;
    return persistence;
  }

  /**
   * Read DSH 0.4.1-alpha.2's `workspaceRegistry.canDeleteSessions` capability.
   *
   * `undefined` means an older runtime (or an unusable getter): keep the old
   * behaviour. A boolean also identifies a runtime whose Session Controller
   * broadcasts `api-session/removed` for `workspace/session-deleted` itself —
   * the getter arrived together with that broadcast in alpha.2 — so the plugin
   * does not announce a second time there. Older runtimes still rely on the
   * plugin's own announcement.
   *
   * @param reg - the optional workspace registry.
   * @returns `true`/`false` when the runtime exposes the capability, else `undefined`.
   */
  function sessionDeleteCapability(reg) {
    if (reg === undefined || reg === null) return undefined;
    try {
      const value = reg.canDeleteSessions;
      return typeof value === 'boolean' ? value : undefined;
    } catch (error) {
      return undefined;
    }
  }

  /** Native SessionAlreadyOwnedError (write-handle or cross-process lock conflict). */
  function isAlreadyOwnedError(error) {
    if (error === null || typeof error !== 'object') return false;
    if (error.name === 'SessionAlreadyOwnedError') return true;
    return /already owned by an active write handle/i.test(String(error.message || ''));
  }

  /**
   * Membership set for the registry-global pin set, which DSH `0.1.7` added
   * alongside `archivedSessionIds`.
   *
   * A pin is a second way an id can outlive its session, so the delete clears
   * it for the same reason it clears the archive entry. Runtimes older than
   * `0.1.7` expose no such property; a missing or non-array value degrades to
   * "nothing is pinned" rather than throwing, so one package covers both
   * without gating on a version string.
   */
  function pinnedIds(reg) {
    const pinned = {};
    const list = reg.pinnedSessionIds;
    if (!Array.isArray(list)) return pinned;
    for (const id of list) pinned[String(id)] = true;
    return pinned;
  }

  /**
   * Whether one session is still live in this host process.
   *
   * `sessionQuery.listSessions()` merges the live store into its result, so a
   * session that was activated in this process keeps being listed after its
   * files are gone. `delete` now asks the store to forget each session it
   * removed (see {@link forgetLive}), which is what a restart used to be needed
   * for; this probe is then the verification that it worked. It still reports
   * `true` when the forget was skipped or unavailable, and the caller says so.
   *
   * @param id - the session to probe.
   * @returns whether the id is present in the live store.
   */
  function isLive(id) {
    const store = ctx.get('sessions');
    if (store === undefined) return false;
    try {
      return store.get(id) !== undefined;
    } catch (error) {
      return false;
    }
  }

  /**
   * Evict one projection-cache record through its owning storage domain.
   *
   * The projection cache is WRITE-BEHIND: the record lives in the domain's
   * in-memory table and the `<id>.json` file is only its durable image. Deleting
   * the file alone — which is what this module used to do — left the record in
   * memory, so the next write-back (a 5 s checkpoint, a `turn/end`, or merely
   * the first cold read) recreated the file and the deletion silently came
   * undone. `KvTable.delete` drops both the record and the image, which is the
   * same "go through the live owner, not the file" rule the registry pruning
   * already follows.
   *
   * A cached record is a cache, not truth: failing to evict it is recoverable,
   * so every unavailable/degraded case returns `false` and the caller still
   * removes whatever files remain.
   *
   * @param id - the session whose record to evict.
   * @returns whether the domain reported removing a record.
   */
  async function evictProjectionRecordStatus(id) {
    const facility = ctx.get('storageDomain');
    if (facility === undefined || facility === null || typeof facility.get !== 'function') {
      return { status: 'unavailable' };
    }
    let domain;
    try {
      domain = facility.get('session_projcache');
    } catch (error) {
      return { status: 'failed', error: String(error && error.message ? error.message : error) };
    }
    if (domain === undefined || domain === null || typeof domain.table !== 'function') return { status: 'unavailable' };
    try {
      const removed = await domain.table('sessions').delete(id);
      return removed === true ? { status: 'evicted' } : { status: 'absent' };
    } catch (error) {
      return { status: 'failed', error: String(error && error.message ? error.message : error) };
    }
  }

  /**
   * Evict several projection-cache records in one domain write slot when the
   * table supports `deleteMany`. Returns per-id outcomes for records selected
   * in memory, or `null` when the caller must fall back to per-record deletes.
   * A rejected batch falls back as well so individual failures stay reportable.
   */
  async function evictProjectionRecordsBatch(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return new Map();
    const facility = ctx.get('storageDomain');
    if (facility === undefined || facility === null || typeof facility.get !== 'function') return null;
    let table;
    try {
      const domain = facility.get('session_projcache');
      if (domain === undefined || domain === null || typeof domain.table !== 'function') return null;
      table = domain.table('sessions');
    } catch (error) {
      return null;
    }
    if (table === undefined || table === null
      || typeof table.deleteMany !== 'function' || typeof table.keys !== 'function') return null;
    const present = new Set();
    try {
      for (const raw of table.keys()) present.add(String(raw));
    } catch (error) {
      return null;
    }
    const outcomes = new Map();
    const seen = new Set();
    const batchIds = [];
    for (const raw of ids) {
      const id = String(raw);
      if (seen.has(id)) continue;
      seen.add(id);
      if (present.has(id)) batchIds.push(id);
      else outcomes.set(id, { status: 'absent' });
    }
    if (batchIds.length === 0) return outcomes;
    let removed = 0;
    try {
      removed = await table.deleteMany(batchIds);
    } catch (error) {
      return null;
    }
    if (removed === batchIds.length) {
      for (const id of batchIds) outcomes.set(id, { status: 'evicted' });
    } else if (typeof table.get === 'function') {
      try {
        for (const id of batchIds) {
          if (table.get(id) === undefined) outcomes.set(id, { status: 'evicted' });
        }
      } catch (error) {
        return null;
      }
    }
    return outcomes;
  }

  /** Boolean compatibility wrapper used by the session-delete sweep. */
  async function evictProjectionRecord(id) {
    return (await evictProjectionRecordStatus(id)).status === 'evicted';
  }

  /**
   * Read the FIRST JSON record of one session log without reading the log.
   *
   * Session logs are line-delimited JSON and the immutable header is the first
   * record. A log can be many megabytes, so this stops at the first newline and
   * destroys the streams: at most `MAX_HEADER_BYTES` is ever pulled per session.
   *
   * @param file - absolute path to the session log.
   * @param compressed - whether the file is zstd-framed.
   * @returns the first record as text, or undefined when it cannot be read.
   */
  async function firstRecord(file, compressed) {
    const streams = [];
    try {
      const raw = createReadStream(file);
      streams.push(raw);
      let source = raw;
      if (compressed) {
        // zstd reached node:zlib in 22.15/23.8. An older runtime simply cannot
        // read a compressed log, which the caller treats as unknown lineage.
        if (typeof nodeZlib.createZstdDecompress !== 'function') return undefined;
        const inflate = nodeZlib.createZstdDecompress();
        streams.push(inflate);
        // Forward source-stream failures into the decompressor; otherwise a
        // read error on `raw` has no 'error' listener and crashes the host.
        raw.on('error', function (error) {
          if (!inflate.destroyed) inflate.destroy(error);
        });
        source = raw.pipe(inflate);
      }
      return await new Promise(function (settle, fail) {
        let buffered = '';
        let closed = false;
        const finish = function (value) {
          if (closed) return;
          closed = true;
          for (const stream of streams) stream.destroy();
          settle(value);
        };
        source.on('data', function (chunk) {
          buffered += chunk.toString('utf8');
          const newline = buffered.indexOf('\n');
          if (newline !== -1) {
            finish(buffered.slice(0, newline));
            return;
          }
          if (buffered.length > MAX_HEADER_BYTES) finish(undefined);
        });
        source.on('error', function (error) {
          if (closed) return;
          closed = true;
          for (const stream of streams) stream.destroy();
          fail(error);
        });
        source.on('end', function () {
          finish(buffered.trim() === '' ? undefined : buffered);
        });
      });
    } catch (error) {
      for (const stream of streams) stream.destroy();
      return undefined;
    }
  }

  /**
   * The newest session log inside one session directory.
   * @param dir - absolute session directory.
   * @returns its name and whether it is zstd-framed, or undefined.
   */
  async function newestLog(dir) {
    let best;
    for (const entry of await readEntries(dir, true)) {
      if (!entry.isFile()) continue;
      // Versioned logs are the current shape; a bare `session.jsonl` is the
      // older one and is still accepted, ranked below every versioned file.
      const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/u.exec(entry.name);
      if (match === null) continue;
      const version = match[1] === undefined ? -1 : Number(match[1]);
      if (best === undefined || version > best.version) {
        best = { version: version, name: entry.name, compressed: match[2] !== undefined };
      }
    }
    return best === undefined ? undefined : { name: best.name, compressed: best.compressed };
  }

  /**
   * Header of every stored session, keyed by id.
   *
   * Lineage (`origin` and `parentSession`) lives in the header record at the
   * start of each session log, so the logs are read first. Only when nothing on
   * disk can be parsed does this consult the live `sessionPersistence` service,
   * and even then only if its snapshots actually carry lineage — see the note
   * inside.
   *
   * A result of `source: 'none'` means parentage is UNKNOWN. Callers must treat
   * that as "cannot classify": the destructive orphan list refuses to answer
   * rather than presenting every child as an orphan.
   *
   * @param knownDirs - optional session directories already enumerated by the
   *   caller for this request; avoids a second two-level readdir.
   * @param signal - optional AbortSignal for a cancellable read-only scan.
   * @returns `{ headers, source }`, where `headers` maps id to SessionHeader.
   */
  async function readLineage(knownDirs, signal) {
    throwIfAborted(signal);
    // `present` is collected separately from parsed headers and deliberately
    // so: WHETHER A SESSION EXISTS is answered by its directory (plus pending
    // sessions reported by persistence), not by whether its log parsed. Using
    // header presence for existence listed a child as an orphan whenever its
    // parent's log was merely unreadable.
    //
    // Modern runtimes (0.3.0-rc.4+, including 0.4 alpha) expose normalized
    // logical headers through sessionPersistence.list(). Trust those headers
    // only when the service has the modern deletion API; older snapshots lacked
    // lineage fields, which made every subagent child look like a root. Disk
    // headers remain the fallback and the fail-closed census for sessions the
    // native listing omits (for example an unreadable/corrupt log).
    const dirs = Array.isArray(knownDirs) ? knownDirs : await listSessionDirs(signal);
    const present = new Set();
    for (const entry of dirs) present.add(entry.id);

    const headers = new Map();
    let readable = 0;
    let source = 'disk';
    const persistence = modernPersistence();
    if (persistence !== undefined) {
      try {
        throwIfAborted(signal);
        const snapshots = await persistence.list();
        throwIfAborted(signal);
        if (Array.isArray(snapshots)) {
          for (const snapshot of snapshots) {
            const header = snapshot === null || snapshot === undefined ? undefined : snapshot.header;
            if (header === null || header === undefined) continue;
            if (typeof header.id !== 'string' || header.id === '') continue;
            headers.set(header.id, header);
            present.add(header.id);
            readable += 1;
          }
          if (headers.size > 0) source = 'persistence';
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        // Fall back to the raw headers below; a failing listing must not turn
        // every healthy session into an unknown lineage.
      }
    }

    // Read raw headers ONLY for disk sessions the native listing did not cover
    // (or for every session on older runtimes). The pool is bounded because
    // these are file handles, not CPU work.
    const pendingDirs = dirs.filter(function (entry) { return !headers.has(entry.id); });
    let nextDir = 0;
    const readHeader = async function () {
      for (;;) {
        const index = nextDir;
        nextDir += 1;
        if (index >= pendingDirs.length) return;
        throwIfAborted(signal);
        const entry = pendingDirs[index];
        const log = await newestLog(entry.dir);
        if (log === undefined) continue;
        const record = await firstRecord(join(entry.dir, log.name), log.compressed);
        if (record === undefined) continue;
        let parsed;
        try {
          parsed = JSON.parse(record);
        } catch (error) {
          continue;
        }
        if (parsed === null || parsed === undefined) continue;
        // Newer formats wrap the header; older ones carry it inline.
        const header = parsed.header === undefined ? parsed : parsed.header;
        if (header === null || header === undefined) continue;
        const id = typeof header.id === 'string' && header.id !== '' ? header.id : entry.id;
        if (!headers.has(id)) {
          headers.set(id, header);
          readable += 1;
        }
      }
    };
    const readers = [];
    const width = Math.min(SCAN_CONCURRENCY, pendingDirs.length);
    for (let i = 0; i < width; i += 1) readers.push(readHeader());
    await Promise.all(readers);
    throwIfAborted(signal);
    if (readable > 0) return { headers: headers, present: present, source: source, childrenOf: indexChildren(headers) };

    // Nothing on disk could be parsed and no modern persistence service was
    // available. On an older runtime, use its live service only when the
    // snapshots actually carry lineage data; a header set without `origin`
    // cannot tell a subagent child from an orphan.
    const legacyPersistence = ctx.get('sessionPersistence');
    if (persistence === undefined && legacyPersistence !== undefined && typeof legacyPersistence.list === 'function') {
      try {
        throwIfAborted(signal);
        const snapshots = await legacyPersistence.list();
        throwIfAborted(signal);
        if (Array.isArray(snapshots)) {
          const fromService = new Map();
          let withLineage = 0;
          for (const snapshot of snapshots) {
            const header = snapshot === null || snapshot === undefined ? undefined : snapshot.header;
            if (header === null || header === undefined) continue;
            if (typeof header.id !== 'string' || header.id === '') continue;
            fromService.set(header.id, header);
            present.add(header.id);
            if (header.origin !== undefined || header.parentSession !== undefined) withLineage += 1;
          }
          if (withLineage > 0) return { headers: fromService, present: present, source: 'persistence', childrenOf: indexChildren(fromService) };
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        // Fall through to "unknown" below; the caller decides what to do.
      }
    }
    return { headers: headers, present: present, source: 'none', childrenOf: indexChildren(headers) };
  }

  /** Whether one header marks its session as a subagent child. */
  function isSubagentHeader(header) {
    return header !== null && header !== undefined && header.origin === 'subagent';
  }

  /**
   * Sessions that belong to their parent's deletion family: subagent children
   * and side conversations. Ordinary forks and rewind children stay independent.
   */
  function isOwnedDescendantHeader(header) {
    return header !== null && header !== undefined && (header.origin === 'subagent' || header.origin === 'side');
  }

  /**
   * Parent -> subagent children, built ONCE per lineage read.
   *
   * `descendantsOf` used to rebuild this map on every call, and the orphan scan
   * calls it once per candidate: ~40 candidates over 130 headers meant scanning
   * every header forty times for the same index.
   *
   * @param headers - the lineage map.
   * @returns a Map from parent id to its `origin: 'subagent'` children.
   */
  function indexChildren(headers) {
    const childrenOf = new Map();
    for (const [childId, header] of headers) {
      if (!isOwnedDescendantHeader(header)) continue;
      const parent = header.parentSession;
      if (typeof parent !== 'string' || parent === '') continue;
      const bucket = childrenOf.get(parent);
      if (bucket === undefined) childrenOf.set(parent, [childId]);
      else bucket.push(childId);
    }
    return childrenOf;
  }

  /**
   * Whether a session stands on its own in the list.
   *
   * A session is a ROOT when it is not a subagent, or when its parent session no
   * longer exists. This mirrors the platform's own ancestry rule
   * (`dsh-subagent`'s `headerAncestors`): only records marked
   * `origin: 'subagent'` participate, so an ordinary fork that kept a
   * `parentSession` is a root in its own right and never rides along with the
   * session it was forked from.
   *
   * "No longer exists" is answered by DIRECTORY presence (`lineage.present`),
   * not by whether the parent's header parsed. A parent whose log is merely
   * unreadable still exists, and offering its child as an orphan would invite
   * deleting a child of a live session.
   *
   * @param lineage - `{ headers, present }` from {@link readLineage}.
   * @param id - the session to classify.
   * @returns whether it is a root.
   */
  function isRoot(lineage, id) {
    const header = lineage.headers.get(id);
    // Unknown lineage is never a root. A corrupt/missing header could belong
    // to a healthy session's subagent child, so withhold it rather than offer
    // it for a destructive delete.
    if (header === undefined || header === null) return false;
    if (!isOwnedDescendantHeader(header)) return true;
    const parent = header.parentSession;
    if (typeof parent !== 'string' || parent === '') return true;
    return !lineage.present.has(parent);
  }

  /**
   * Every session that must disappear together with `id`: its subagent subtree.
   *
   * Walks DOWN `origin: 'subagent'` links only. An ordinary fork is never
   * collected even when its header still names a parent, because deleting the
   * session someone forked from must not delete the fork.
   *
   * @param childrenOf - the parent -> subagent-children index from the lineage.
   * @param id - the session being deleted.
   * @returns the descendants, parents of a level before their children.
   */
  function descendantsOf(childrenOf, id) {
    const out = [];
    const seen = new Set([id]);
    const stack = [id];
    while (stack.length > 0) {
      const current = stack.pop();
      const children = childrenOf.get(current);
      if (children === undefined) continue;
      for (const child of children) {
        if (seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        stack.push(child);
      }
    }
    return out;
  }

  /**
   * Whether `target` is STRICTLY inside the DSH home.
   *
   * Defence in depth, not the primary fence: every path this module removes is
   * already constructed from the DSH home plus a validated id or a scanned
   * directory name. It exists so that a future edit, or an unexpected symlink
   * in the scan, can never widen a delete beyond the data directory the plugin
   * claims to own. `path.relative` is used instead of a string prefix test
   * because it is case- and separator-correct on Windows.
   *
   * @param target - a path to test.
   * @returns whether removal of `target` is in scope for this plugin.
   */
  function insideHome(target) {
    return insideRoot(dshHome(), target);
  }

  /**
   * Whether `target` is STRICTLY inside `root`.
   *
   * Used by both the session delete (root = DSH home) and the file cleanup
   * (roots = the OS temp spill roots, attachment store, staging directory).
   * `path.relative` is case- and separator-correct on every platform.
   *
   * @param root - allowed boundary directory.
   * @param target - candidate absolute path.
   * @returns whether removal of `target` stays beneath `root`.
   */
  function insideRoot(root, target) {
    let rel;
    try {
      rel = relative(resolve(root), resolve(target));
    } catch (error) {
      return false;
    }
    if (rel === '') return false;
    if (isAbsolute(rel)) return false;
    return rel !== '..' && rel.indexOf('..' + sep) !== 0;
  }

  /**
   * Read one directory, treating "does not exist" as "empty".
   *
   * The `tolerant` flag encodes the rule this module follows: read-only
   * DISCOVERY degrades (an unreadable subtree is skipped so one bad directory
   * cannot block the whole orphan scan), while anything feeding a MUTATION
   * stays strict — a delete must fail loudly rather than silently do nothing
   * because the sessions root could not be listed.
   *
   * @param dir - absolute directory path.
   * @param tolerant - skip an unreadable directory instead of throwing.
   * @returns its `Dirent` entries, or an empty list.
   */
  async function readEntries(dir, tolerant) {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      if (tolerant) return [];
      throw new Error('could not read ' + dir + ': ' + (error && error.message ? error.message : error));
    }
  }

  /**
   * `stat` that follows symlinks, reporting absence instead of throwing.
   * @param path - absolute path.
   * @returns the `Stats`, or null when nothing is there.
   */
  async function statOrNull(path) {
    try {
      return await stat(path);
    } catch (error) {
      return null;
    }
  }

  /**
   * Recursive byte size of one session directory.
   *
   * Symlinked directories are counted as links, never traversed: a session
   * directory must not be able to make the scan walk the whole filesystem.
   *
   * @param root - absolute directory path.
   * @param signal - optional AbortSignal checked between entries.
   * @returns `{ bytes, files, mtimeMs }`, with `mtimeMs` the newest regular
   *   file modification time beneath it (0 when there are no files).
   */
  async function treeStats(root, signal) {
    let total = 0;
    let files = 0;
    let mtimeMs = 0;
    const stack = [root];
    while (stack.length > 0) {
      throwIfAborted(signal);
      const dir = stack.pop();
      const entries = await readEntries(dir, true);
      for (const entry of entries) {
        throwIfAborted(signal);
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await statOrNull(full);
        if (info !== null && info.isFile()) {
          total += info.size;
          files += 1;
          if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs;
        }
      }
    }
    return { bytes: total, files: files, mtimeMs: mtimeMs };
  }

  /** Recursive byte size of one directory; thin compatibility wrapper. */
  async function treeSize(root) {
    return (await treeStats(root)).bytes;
  }

  /**
   * Locate one session's on-disk artifacts.
   * @param id - validated session id.
   * @returns the data paths and projcache files that belong to it.
   */
  async function locate(id) {
    const dirs = [];
    const dirName = encodeSegment(id);
    for (const project of await readEntries(sessionsRoot())) {
      if (!project.isDirectory()) continue;
      const candidate = join(sessionsRoot(), project.name, dirName);
      if ((await statOrNull(candidate)) !== null) dirs.push(candidate);
    }

    const cache = [];
    const cacheDir = cacheRoot();
    for (const entry of await readEntries(cacheDir)) {
      if (!entry.name.startsWith(id + '.json')) continue;
      if (!entry.isFile()) continue;
      cache.push(join(cacheDir, entry.name));
    }

    return { dirs: dirs, cache: cache };
  }

  /**
   * One pass over the session roots and the cache root, indexed by session id.
   *
   * `locate(id)` re-reads every project directory per call, and a cascade walks
   * several ids. The delete reads this index ONCE for the whole cascade; the
   * post-dispose sweep still calls `locate(id)` fresh, because what it hunts for
   * is exactly the paths that did not exist when this index was built.
   *
   * @returns a Map from session id to `{ dirs, cache }`.
   */
  async function locateAll() {
    const index = new Map();
    const bucket = function (id) {
      let entry = index.get(id);
      if (entry === undefined) {
        entry = { dirs: [], cache: [] };
        index.set(id, entry);
      }
      return entry;
    };
    for (const item of await listSessionDirs()) bucket(item.id).dirs.push(item.dir);
    const cacheDir = cacheRoot();
    for (const entry of await readEntries(cacheDir)) {
      if (!entry.isFile()) continue;
      const at = entry.name.indexOf('.json');
      if (at <= 0) continue;
      bucket(entry.name.slice(0, at)).cache.push(join(cacheDir, entry.name));
    }
    return index;
  }

  /**
   * Every session directory on disk, with no sizing work.
   * @returns one `{ id, dir }` entry per session directory found.
   */
  async function listSessionDirs(signal) {
    throwIfAborted(signal);
    const dirs = [];
    for (const entry of await readEntries(sessionsRoot(), true)) {
      throwIfAborted(signal);
      if (!entry.isDirectory()) continue;
      const projectDir = join(sessionsRoot(), entry.name);
      for (const child of await readEntries(projectDir, true)) {
        throwIfAborted(signal);
        if (!child.isDirectory()) continue;
        if (isDeletionResidueName(child.name)) continue;
        const id = decodeSegment(child.name);
        if (id === null) continue;
        dirs.push({ id: id, dir: join(projectDir, child.name) });
      }
    }
    return dirs;
  }

  /**
   * Every session directory on disk, with its size and newest file mtime.
   * @param knownDirs - optional directory listing already done by the caller.
   * @param signal - optional AbortSignal checked between directories.
   * @returns one `{ id, dir, bytes, mtimeMs }` entry per session directory found.
   */
  async function scanSessions(knownDirs, signal) {
    const found = Array.isArray(knownDirs) ? knownDirs : await listSessionDirs(signal);

    const out = new Array(found.length);
    let next = 0;
    async function worker() {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= found.length) return;
        throwIfAborted(signal);
        const item = found[index];
        // `dir` stays internal: the route strips it before answering, because an
        // absolute host path is not something the browser needs.
        const stats = await treeStats(item.dir, signal);
        out[index] = { id: item.id, dir: item.dir, bytes: stats.bytes, mtimeMs: stats.mtimeMs };
      }
    }
    const workers = [];
    const width = Math.min(SCAN_CONCURRENCY, found.length);
    for (let i = 0; i < width; i += 1) workers.push(worker());
    await Promise.all(workers);
    return out;
  }

  /** Ids the archive set currently hides. */
  function archivedIds() {
    const archived = {};
    const reg = registry();
    if (reg === undefined) return archived;
    for (const id of reg.archivedSessionIds) archived[String(id)] = true;
    return archived;
  }

  /** Ids accounted for by at least one workspace. */
  function accountedIds() {
    const accounted = {};
    const reg = registry();
    if (reg === undefined) return accounted;
    for (const workspace of reg.list()) {
      for (const id of workspace.sessionIds) accounted[String(id)] = true;
    }
    return accounted;
  }

  /**
   * Delete the given paths, reporting per-path failures instead of throwing
   * them away.
   * @param paths - absolute paths to remove recursively.
   * @returns how many were removed and the failures that were collected.
   */
  async function removePaths(paths) {
    let removed = 0;
    const failed = [];
    for (const target of paths) {
      const absolute = resolve(target);
      if (!insideHome(absolute)) {
        failed.push(absolute + ': refusing to delete outside the DSH home');
        continue;
      }
      const info = await statOrNull(absolute);
      if (info === null) continue;
      try {
        await removeImpl(absolute, {
          recursive: true,
          force: true,
          maxRetries: RM_MAX_RETRIES,
          retryDelay: RM_RETRY_DELAY_MS,
        });
        removed += 1;
      } catch (error) {
        failed.push(absolute + ': ' + (error && error.message ? error.message : String(error)));
      }
    }
    return { removed: removed, failed: failed };
  }

  /** Reject anything that is not one well-formed session id. */
  function requireId(args) {
    const raw = args !== null && args !== undefined && args.sessionId !== undefined ? String(args.sessionId) : '';
    // Session ids are arbitrary strings; DSH's encodeSegment neutralizes path
    // separators, dots and NUL before any filesystem use. Only the empty string
    // cannot be encoded.
    if (raw === '') throw new Error('invalid session id');
    return raw;
  }

  /**
   * Workspaces currently accounting one session. Modern registries expose the
   * direct `resolveBySession(id)` lookup, which avoids walking every workspace;
   * the filtered `sessionIds` check keeps the old "indexed member" semantics.
   */
  function workspacesOwning(reg, id) {
    if (typeof reg.resolveBySession === 'function') {
      try {
        const workspace = reg.resolveBySession(id);
        if (workspace !== undefined && workspace !== null && workspace.sessionIds.indexOf(id) !== -1) {
          return [workspace];
        }
        return [];
      } catch (error) {
        // Fall back to the list walk below.
      }
    }
    const found = [];
    for (const workspace of reg.list()) {
      if (workspace.sessionIds.indexOf(id) !== -1) found.push(workspace);
    }
    return found;
  }

  /** Titles of the workspaces accounting for one session. */
  function ownersOf(id) {
    const names = [];
    const reg = registry();
    if (reg === undefined) return names;
    for (const workspace of workspacesOwning(reg, id)) names.push(String(workspace.title));
    return names;
  }

  /**
   * Forget one session in the LIVE store, so a page refresh stops listing it.
   *
   * A restart clears this for free: the store starts empty and
   * `sessionQuery.listSessions()` merges the store into the persisted listing,
   * so a session whose files are gone simply stops existing. Deleting the files
   * alone leaves the store entry in place, which is why the sidebar row used to
   * come back on the next page load and only a restart removed it.
   *
   * The store's own entry carries the detach closure that `enter()` hands to the
   * session's owner, and calling it runs the platform's exact teardown: remove
   * the entry, drop the weak attachment, and emit `session/disposed` so other
   * subsystems release their caches. That is strictly more correct than deleting
   * the map key directly, which would skip both.
   *
   * BOTH members (`SessionStore.store`, `entry.detach`) are internals rather than
   * documented service methods, so every access is optional and every refusal is
   * reported as data. If a future runtime renames them this returns
   * `'unavailable'` and the caller degrades to the previous behaviour — the row
   * clears on the next restart — instead of throwing.
   *
   * A RUNNING session is never forgotten. `append` and `flush` require a live
   * store entry, so pulling it out from under an active turn would throw. (A
   * deleted session could not append again anyway, but failing loudly in the
   * middle of a turn is needless.)
   *
   * @param id - validated session id.
   * @returns how the attempt ended, for the step log.
   */
  function forgetLive(id) {
    const store = ctx.get('sessions');
    if (store === undefined) return 'no-session-store';

    if (isAgentRunning(id)) return 'skipped-running';

    let entry;
    try {
      entry = store.store === undefined || store.store === null ? undefined : store.store.get(id);
    } catch (error) {
      return 'unavailable';
    }
    if (entry === undefined || entry === null) return 'not-live';
    if (typeof entry.detach !== 'function') return 'unavailable';
    try {
      entry.detach();
    } catch (error) {
      return 'failed';
    }
    return 'forgotten';
  }

  /**
   * Delete the on-disk facts of ONE session id: its data directories, its
   * projcache record, and its index entries.
   *
   * Kept separate from `delete` because a delete now covers a whole subagent
   * subtree, and each member needs exactly these steps. Never throws away a
   * failure: the caller aggregates them so a half-finished delete is reported
   * instead of looking successful.
   *
   * @param id - validated session id.
   * @returns the step log and any paths that could not be removed.
   */
  /** Remove workspace accounting, pin/archive entries and announce removal. */
  async function pruneSessionIndexes(id, reg, steps) {
    if (reg !== undefined) {
      const detached = [];
      for (const workspace of workspacesOwning(reg, id)) {
        await workspace.detachSession(id);
        detached.push(String(workspace.title));
      }
      if (detached.length > 0) steps.push(id + ': detached from ' + detached.join(', '));
    }

    if (emitRemoved !== undefined) {
      // Cordis 0.3 aggregates listener failures of `ctx.emit` into an
      // AggregateError that the caller sees thrown. This announcement is one
      // step of a delete, not the delete itself: a third-party listener that
      // throws must not abort unpin / unarchive / cache eviction / file removal.
      try {
        emitRemoved(id);
        steps.push(id + ': announced api-session/removed');
      } catch (error) {
        steps.push(id + ': announcement failed: ' + String(error && error.message ? error.message : error));
      }
    }

    if (reg !== undefined && pinnedIds(reg)[id] === true) {
      await reg.unpinSession(id);
      steps.push(id + ': removed from pinnedSessionIds');
    }

    if (reg !== undefined && reg.archivedSessionIds.indexOf(id) !== -1) {
      await reg.unarchiveSession(id);
      steps.push(id + ': removed from archivedSessionIds');
    }
  }

  /**
   * Disposing a LIVE session lets the platform write once more: the projection
   * cache re-puts its checkpoint on `session/disposed`, and the JSONL writer
   * drains one final time. Sweep until nothing comes back.
   */
  async function sweepDisposedResidue(id, steps, failed) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const residue = await locate(id);
      if (residue.dirs.length === 0 && residue.cache.length === 0) break;
      await evictProjectionRecord(id);
      const again = await removePaths(residue.dirs.concat(residue.cache));
      for (const item of again.failed) failed.push(item);
      steps.push(id + ': swept ' + again.removed + ' path(s) recreated by session disposal');
    }
  }

  /**
   * Close a persistence writer this process still owns for one session, after
   * native deletion reported an active write handle.
   *
   * DSH's JSONL backend keeps its open write handles in `tracker.writers`. A
   * handle can outlive its live store entry (a failed creation, or a detach
   * whose `session/disposed` cleanup did not release it), leaving the session
   * undeletable until the host restarts. Closing the handle through its own
   * `close()` path drains buffered events and releases both the kernel lease
   * and the in-process claim. Only this process's handles are reachable here;
   * a lock held by another process is deliberately left alone. Callers must
   * have ruled out a running agent.
   *
   * @param id - validated session id.
   * @param steps - step log to append the outcome to.
   * @returns `'closed'`, `'missing'`, `'busy'`, `'failed'` or `'unavailable'`.
   */
  async function releaseStaleWriter(id, steps) {
    const persistence = modernPersistence();
    const tracker = persistence === undefined ? undefined : persistence.tracker;
    const writers = tracker !== undefined && tracker !== null && typeof tracker === 'object'
      ? tracker.writers
      : undefined;
    if (!(writers instanceof Map)) return 'unavailable';
    let writer = writers.get(id);
    if (writer === undefined) return 'missing';
    if (writer === null) {
      // A claim whose handle is still being constructed: give it a brief,
      // bounded moment to settle rather than treating it as released.
      const deadline = Date.now() + 250;
      while (writer === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, NATIVE_DETACH_POLL_MS));
        writer = writers.get(id);
      }
      if (writer === undefined) return 'missing';
      if (writer === null) return 'busy';
    }
    if (typeof writer.close !== 'function') return 'unavailable';
    let closeError;
    try {
      await writer.close();
    } catch (error) {
      closeError = error;
    }
    if (writers.has(id)) {
      steps.push(id + ': could not close the stale persistence writer'
        + (closeError === undefined
          ? ''
          : ': ' + String(closeError && closeError.message ? closeError.message : closeError)));
      return 'failed';
    }
    steps.push(id + ': closed a stale persistence writer to release its write lock'
      + (closeError === undefined ? '' : ' (its final drain reported an error)'));
    return 'closed';
  }

  /**
   * Acquire a native deletion reservation. A live session keeps a persistence
   * write handle open, so `reserveDeletion` first refuses with
   * SessionAlreadyOwnedError; detach only that live entry, then retry briefly
   * while `session/disposed` closes the writer. A cold session owned by
   * another process fails immediately without any mutation.
   */
  async function acquireNativeReservation(persistence, id, steps) {
    let error;
    try {
      return { reservation: await persistence.reserveDeletion(id), detachedLive: false, writerReleased: false };
    } catch (caught) {
      error = caught;
    }
    if (!isAlreadyOwnedError(error)) return { error: error, detachedLive: false, writerReleased: false };
    let detachedLive = false;
    if (isLive(id)) {
      if (isAgentRunning(id)) return { error: error, detachedLive: false, writerReleased: false };
      const forget = forgetLive(id);
      if (forget !== 'forgotten') return { error: error, detachedLive: false, writerReleased: false };
      detachedLive = true;
      steps.push(id + ': detached live session to release its persistence writer for native deletion');
    }
    // Close this process's writer even when no live entry remains. When a live
    // entry was just detached, this joins or completes the same close that
    // `session/disposed` started; `writer.close()` is idempotent.
    const released = await releaseStaleWriter(id, steps);
    const writerReleased = released === 'closed';
    if (!detachedLive && !writerReleased) {
      return { error: error, detachedLive: false, writerReleased: false };
    }
    const deadline = Date.now() + NATIVE_DETACH_WAIT_MS;
    for (;;) {
      try {
        return { reservation: await persistence.reserveDeletion(id), detachedLive: detachedLive, writerReleased: writerReleased };
      } catch (caught) {
        error = caught;
        if (!isAlreadyOwnedError(error) || Date.now() >= deadline) {
          return { error: error, detachedLive: detachedLive, writerReleased: writerReleased };
        }
        await new Promise((resolve) => setTimeout(resolve, NATIVE_DETACH_POLL_MS));
      }
    }
  }

  async function releaseNativeReservation(reservation, id, steps, failed, fatal) {
    try {
      await reservation.release();
    } catch (error) {
      const message = id + ': could not release native deletion reservation: '
        + String(error && error.message ? error.message : error);
      if (fatal) failed.push(message);
      else steps.push(message);
    }
  }

  /**
   * Delete one session's history, cache and indexes.
   *
   * On modern DSH runtimes the session history is removed through
   * SessionPersistence.reserveDeletion: this takes the cross-process write lock
   * and atomically moves the directory aside before removal. Older runtimes
   * without that API keep the legacy direct-filesystem path.
   */
  async function deleteOne(id, preLocated) {
    const steps = [];
    const failed = [];
    // Never touch a running session's files/indexes: an active turn still owns
    // this log and its projection checkpoint. The caller also pre-checks the
    // whole subtree, so a running child aborts the cascade before any work.
    if (isAgentRunning(id)) {
      failed.push(id + ': session is running; nothing was deleted');
      return { steps: steps, failed: failed };
    }
    // `preLocated` is the cascade's shared index entry; callers that have none
    // (or an id the index cannot cover) fall back to a direct locate.
    const located = preLocated === undefined ? await locate(id) : preLocated;
    steps.push(id + ': ' + located.dirs.length + ' data dir(s), ' + located.cache.length + ' projcache record(s)');
    const reg = registry();

    const persistence = modernPersistence();
    if (persistence !== undefined) {
      let capabilities;
      try {
        capabilities = await persistence.capabilities();
      } catch (error) {
        failed.push(id + ': could not read session persistence capabilities: '
          + String(error && error.message ? error.message : error));
        return { steps: steps, failed: failed };
      }
      if (capabilities === null || capabilities === undefined || capabilities.delete !== true) {
        failed.push(id + ': native session deletion is unsupported by the active persistence backend');
        return { steps: steps, failed: failed };
      }

      const acquired = await acquireNativeReservation(persistence, id, steps);
      if (acquired.reservation === undefined) {
        let message = id + ': native session deletion reservation failed: '
          + String(acquired.error && acquired.error.message ? acquired.error.message : acquired.error);
        if (acquired.detachedLive) {
          message += '; the live session was detached to close its writer and the stored session remains';
        }
        if (acquired.writerReleased) {
          message += '; a stale persistence writer was closed, but an active write handle still prevents deletion';
        }
        failed.push(message);
        return { steps: steps, failed: failed };
      }
      const reservation = acquired.reservation;

      // The reservation blocks all writers, so evicting the projection cache
      // now cannot race a new checkpoint. If eviction fails, release the
      // reservation without deleting history.
      const eviction = await evictProjectionRecordStatus(id);
      if (eviction.status === 'evicted') steps.push(id + ': evicted projcache record via storageDomain');
      else if (eviction.status === 'failed') {
        failed.push(id + ': projection cache eviction failed: ' + String(eviction.error || 'unknown error'));
        await releaseNativeReservation(reservation, id, steps, failed, true);
        return { steps: steps, failed: failed };
      }

      let nativeDeleted = false;
      try {
        await reservation.delete();
        nativeDeleted = true;
        steps.push(id + ': deleted stored session via sessionPersistence.reserveDeletion');
      } catch (error) {
        failed.push(id + ': native session persistence deletion failed: '
          + String(error && error.message ? error.message : error));
      }
      if (!nativeDeleted) {
        await releaseNativeReservation(reservation, id, steps, failed, true);
        return { steps: steps, failed: failed };
      }
      // release() is a harmless no-op after a successful delete(); keep it
      // guarded so an unexpected runtime error cannot hide a completed delete.
      await releaseNativeReservation(reservation, id, steps, failed, false);

      // The native backend removes the session directory itself. Remove any
      // paths it did not classify as history (empty/foreign residue, cache
      // images) before touching indexes, so a leftover failure stays retryable.
      const leftovers = await removePaths(located.dirs.concat(located.cache));
      if (leftovers.removed > 0) steps.push(id + ': removed ' + leftovers.removed + ' leftover path(s) after native deletion');
      for (const item of leftovers.failed) failed.push(item);
      if (failed.length > 0) return { steps: steps, failed: failed };

      await pruneSessionIndexes(id, reg, steps);
      const forget = acquired.detachedLive ? 'not-live' : forgetLive(id);
      if (forget === 'forgotten') steps.push(id + ': removed from the live session store');
      else if (forget !== 'not-live' && !acquired.detachedLive) steps.push(id + ': live store forget ' + forget);
      if (acquired.detachedLive || forget === 'forgotten') await sweepDisposedResidue(id, steps, failed);
      return { steps: steps, failed: failed };
    }

    // Legacy runtime (pre-0.3.0-rc.4): no native deletion API, keep the old
    // direct filesystem path. Evict the cache first, then delete files before
    // committing any index changes so a failed rm stays retryable.
    const eviction = await evictProjectionRecordStatus(id);
    if (eviction.status === 'evicted') steps.push(id + ': evicted projcache record via storageDomain');
    else if (eviction.status === 'failed') {
      failed.push(id + ': projection cache eviction failed: ' + String(eviction.error || 'unknown error'));
      return { steps: steps, failed: failed };
    }
    if (isAgentRunning(id)) {
      failed.push(id + ': session is running; nothing was deleted');
      return { steps: steps, failed: failed };
    }

    const removal = await removePaths(located.dirs.concat(located.cache));
    steps.push(id + ': deleted ' + removal.removed + ' path(s)');
    for (const item of removal.failed) failed.push(item);
    if (removal.failed.length > 0) return { steps: steps, failed: failed };

    await pruneSessionIndexes(id, reg, steps);
    const forget = forgetLive(id);
    if (forget === 'forgotten') {
      steps.push(id + ': removed from the live session store');
      await sweepDisposedResidue(id, steps, failed);
    } else if (forget !== 'not-live') steps.push(id + ': live store forget ' + forget);
    return { steps: steps, failed: failed };
  }

  /**
   * Broadcast api-session/removed at most once per id in a short window.
   * workspace/session-deleted can arrive both for this RPC's own native deletion
   * and for a deletion initiated by another caller; the browser handler is
   * idempotent but duplicate events still cause needless list churn.
   */
  function announceRemovedOnce(id, steps) {
    const now = Date.now();
    for (const [key, at] of recentlyAnnouncedRemovals) {
      if (now - at > 60000) recentlyAnnouncedRemovals.delete(key);
    }
    if (recentlyAnnouncedRemovals.has(id)) return;
    recentlyAnnouncedRemovals.set(id, now);
    if (emitRemoved === undefined) return;
    try {
      emitRemoved(id);
      steps.push(id + ': announced api-session/removed');
    } catch (error) {
      steps.push(id + ': announcement failed: ' + String(error && error.message ? error.message : error));
    }
  }

  /**
   * Delete through DSH's native workspaceRegistry.deleteSession.
   * The registry handles the whole subagent + side-conversation family, stop
   * dispatch, write locks, persistence deletion and registry/workspace/archive
   * pruning. With the performance-first policy the real-time path keeps only
   * the native transaction and live-writer release retry. On 0.4.1-alpha.2 the
   * Session Controller announces the gone members itself; older runtimes get the
   * plugin's api-session/removed announcement. Projection-cache records are
   * removed by the alpha.2 native listener; anything left over is deferred to
   * the unified file-cleanup flow.
   */
  async function deleteViaWorkspaceRegistry(id, descendants, reg, initialSteps) {
    const steps = initialSteps.slice();
    const warnings = [];
    const expected = [id].concat(descendants);
    const nativeAnnounces = sessionDeleteCapability(reg) !== undefined;
    let result;
    let error;
    const fallbackUnknown = async function () {
      // Old behavior treated an unknown id as an idempotent cleanup of stale
      // cache/index entries. Keep that for a definite WorkspaceUnknownSessionError.
      const fallback = await deleteOne(id);
      for (const step of fallback.steps) steps.push(step);
      if (fallback.failed.length > 0) {
        return { ok: false, ...failureFields('delete failed: ' + fallback.failed.join(' | ')), steps: steps, deleted: [], subagents: descendants.length };
      }
      return { ok: true, id: id, live: isLive(id), deleted: [id], subagents: descendants.length, steps: steps, warnings: warnings };
    };
    try {
      result = await reg.deleteSession(id);
    } catch (caught) {
      error = caught;
    }
    if (result === undefined && error && error.name === 'WorkspaceUnknownSessionError') {
      return await fallbackUnknown();
    }
    if (result === undefined && isAlreadyOwnedError(error)) {
      // A live root (or descendant) can hold its persistence writer open even
      // when idle. DSH's stop listeners may leave such a session live; release
      // those store entries and briefly retry, mirroring the reserveDeletion path.
      let detachProblem;
      const liveTargets = expected.filter(isLive);
      for (const target of liveTargets) {
        if (isAgentRunning(target)) {
          detachProblem = 'cannot delete running session(s): ' + target;
          break;
        }
        const forget = forgetLive(target);
        if (forget === 'forgotten') {
          steps.push(target + ': detached live session to release its persistence writer for native deletion');
        } else if (forget !== 'not-live') {
          detachProblem = target + ': could not detach live session (' + forget + ')';
          break;
        }
      }
      if (detachProblem !== undefined) {
        return {
          ok: false,
          ...failureFields('delete failed: ' + detachProblem),
          steps: steps.concat(detachProblem),
          deleted: [],
          subagents: descendants.length,
        };
      }
      // A writer can outlive its live store entry (for example when a session
      // was created but never attached, or after a detach whose disposal did
      // not finish). Close this process's idle handle so native deletion can
      // take the write lock; a lock held by another process has no entry in
      // `tracker.writers` and is left alone.
      const releasedWriters = [];
      for (const target of expected) {
        if (isLive(target) || isAgentRunning(target)) continue;
        const released = await releaseStaleWriter(target, steps);
        if (released === 'closed') releasedWriters.push(target);
      }
      if (liveTargets.length > 0 || releasedWriters.length > 0) {
        const deadline = Date.now() + NATIVE_DETACH_WAIT_MS;
        for (;;) {
          try {
            result = await reg.deleteSession(id);
            error = undefined;
            break;
          } catch (retryError) {
            error = retryError;
            if (error && error.name === 'WorkspaceUnknownSessionError') return await fallbackUnknown();
            if (!isAlreadyOwnedError(error) || Date.now() >= deadline) break;
            await new Promise((resolve) => setTimeout(resolve, NATIVE_DETACH_POLL_MS));
          }
        }
        if (result === undefined && releasedWriters.length > 0 && isAlreadyOwnedError(error)) {
          steps.push(id + ': closed ' + releasedWriters.length
            + ' stale persistence writer(s), but native deletion still reports an active write handle');
        }
      }
    }
    if (result === undefined) {
      const message = String(error && error.message ? error.message : error);
      return {
        ok: false,
        ...failureFields('delete failed: ' + id + ': ' + message),
        steps: steps.concat(id + ': ' + message),
        deleted: [],
        subagents: descendants.length,
      };
    }
    const returned = Array.isArray(result) ? result.map(String).filter((item) => item !== '') : [];
    const deletedIds = returned.length > 0 ? returned : expected;
    const uniqueIds = [];
    const seen = new Set();
    for (const target of deletedIds) {
      if (seen.has(target)) continue;
      seen.add(target);
      uniqueIds.push(target);
    }
    steps.push(id + ': deleted ' + uniqueIds.length + ' session(s) via workspaceRegistry.deleteSession (' + uniqueIds.join(', ') + ')');
    if (nativeAnnounces) {
      // alpha.2's Session Controller announces every gone member on its own
      // workspace/session-deleted listener; announcing again would make the
      // browser process the same removal twice. Older runtimes get the
      // plugin's announcement, deduplicated across the RPC and event paths.
      steps.push(id + ': removal is announced by the native Session Controller');
    } else {
      for (const target of uniqueIds) announceRemovedOnce(target, steps);
    }
    return {
      ok: true,
      id: id,
      live: isLive(id),
      deleted: uniqueIds,
      subagents: descendants.length,
      steps: steps,
      warnings: warnings,
    };
  }

  // -------------------------------------------------------------------------
  // File cleanup — unified safety net for global leftovers.
  //
  // Real-time session deletion only waits for the native delete and removal
  // announcements. This explicit flow scans for leftovers that are provably
  // unowned, previews them, and deletes only what the owner confirmed. Every
  // candidate is recomputed at delete time; no previewed path is trusted.
  // -------------------------------------------------------------------------

  /** First 12 hex digits of sha256(id), matching dsh-spill-local's sessionDir. */
  function spillHash(id) {
    return createHash('sha256').update(id).digest('hex').slice(0, 12);
  }

  /**
   * Strict session-directory enumeration for destructive cleanup.
   *
   * Unlike `listSessionDirs` (tolerant, used by read-only discovery), a real
   * permission/IO error must abort candidate computation: treating an unreadable
   * sessions root as "no sessions" would make every referenced attachment look
   * unreferenced and every spill/projcache record look unowned.
   * @param signal - optional AbortSignal for a read-only cleanup scan.
   */
  async function listSessionDirsStrict(signal) {
    throwIfAborted(signal);
    const dirs = [];
    for (const entry of await readEntries(sessionsRoot(), false)) {
      throwIfAborted(signal);
      if (!entry.isDirectory()) continue;
      const projectDir = join(sessionsRoot(), entry.name);
      for (const child of await readEntries(projectDir, false)) {
        throwIfAborted(signal);
        if (!child.isDirectory()) continue;
        // DSH's JSONL backend renames a session directory to
        // `<encoded-id>~deleting-<token>` before removal and sweeps that
        // residue on its next listing. It is not an unknown/corrupt session and
        // must not block conservative cleanup in the meantime.
        if (isDeletionResidueName(child.name)) continue;
        const id = decodeSegment(child.name);
        if (id === null) {
          throw new Error('cannot decode session directory name ' + child.name + '; refusing to classify its contents');
        }
        dirs.push({ id: id, dir: join(projectDir, child.name) });
      }
    }
    return dirs;
  }

  /**
   * The sessions currently live in this host process.
   *
   * The real SessionStore exposes `list()`; the Map fallback keeps small test
   * doubles and older entry-map shapes usable. Errors propagate so callers fail
   * closed instead of silently missing references.
   */
  function liveSessions() {
    const store = ctx.get('sessions');
    if (store === undefined || store === null) return [];
    if (typeof store.list === 'function') {
      const list = store.list();
      if (!Array.isArray(list)) throw new Error('the live session store returned a non-array list');
      return list;
    }
    if (store.store instanceof Map) {
      return [...store.store.values()].map(function (entry) {
        return entry !== null && typeof entry === 'object' && entry.session !== undefined ? entry.session : entry;
      });
    }
    return [];
  }

  /** Snapshot the live session list once per cleanup request. */
  function memoLiveSessions(memo) {
    if (memo.liveSnapshot === undefined) memo.liveSnapshot = liveSessions();
    return memo.liveSnapshot;
  }

  /** Read sessionPersistence.list() at most once per cleanup request. */
  function memoPersistenceSnapshots(memo) {
    if (memo.persistenceSnapshots === undefined) {
      memo.persistenceSnapshots = (async function () {
        throwIfAborted(memo.signal);
        const persistence = ctx.get('sessionPersistence');
        if (persistence === undefined || persistence === null || typeof persistence.list !== 'function') return null;
        const snapshots = await persistence.list();
        throwIfAborted(memo.signal);
        if (!Array.isArray(snapshots)) throw new Error('sessionPersistence.list() returned a non-array result');
        return snapshots;
      })();
    }
    return memo.persistenceSnapshots;
  }

  /** Strict session-directory listing, computed at most once per cleanup request. */
  function memoStrictSessionDirs(memo) {
    const context = memo || {};
    if (context.strictSessionDirsPromise === undefined) {
      context.strictSessionDirsPromise = listSessionDirsStrict(context.signal);
    }
    return context.strictSessionDirsPromise;
  }

  /** Every id that currently exists on disk or in the live store. */
  async function existingSessionIdSet(memo) {
    const context = memo || {};
    if (context.idSet === undefined) {
      context.idSet = (async function () {
        const ids = new Set();
        for (const item of await memoStrictSessionDirs(context)) ids.add(item.id);
        throwIfAborted(context.signal);
        for (const session of memoLiveSessions(context)) {
          if (session !== null && typeof session === 'object' && typeof session.id === 'string' && session.id !== '') {
            ids.add(session.id);
          }
        }
        // A non-JSONL persistence backend (for example SQLite) stores no session
        // directories under <dshHome>/sessions. Without asking the active
        // persistence service, every attachment of such a session would look
        // unreferenced. A failing list aborts cleanup rather than silently
        // returning an empty existence set.
        const snapshots = await memoPersistenceSnapshots(context);
        throwIfAborted(context.signal);
        if (snapshots !== null) {
          for (const snapshot of snapshots) {
            const header = snapshot === null || snapshot === undefined ? undefined : snapshot.header;
            if (header !== null && header !== undefined && typeof header.id === 'string' && header.id !== '') {
              ids.add(header.id);
            }
          }
        }
        return ids;
      })();
    }
    return context.idSet;
  }

  /**
   * Whether any agent is running right now.
   *
   * @returns `{ ok: true, running }` or `{ ok: false }` when the registry cannot
   *   answer. A missing agents service means this composition has no agents and
   *   is treated as idle.
   */
  function runningAgentState() {
    const agents = ctx.get('agents');
    if (agents === undefined || agents === null) return { ok: true, running: 0 };
    try {
      let list;
      if (typeof agents.list === 'function') list = agents.list();
      else if (agents.store instanceof Map) {
        list = [...agents.store.values()].map(function (entry) {
          return entry !== null && typeof entry === 'object' && entry.agent !== undefined ? entry.agent : entry;
        });
      } else return { ok: false };
      if (!Array.isArray(list)) return { ok: false };
      let running = 0;
      for (const agent of list) {
        if (agent !== null && typeof agent === 'object' && agent.status === 'running') running += 1;
      }
      return { ok: true, running: running };
    } catch (error) {
      return { ok: false };
    }
  }

  /** Whether one agent id is currently running (per-id lookup; missing = idle). */
  function isAgentRunning(id) {
    const agents = ctx.get('agents');
    if (agents === undefined || agents === null) return false;
    try {
      if (typeof agents.get === 'function') {
        const agent = agents.get(id);
        return agent !== undefined && agent !== null && agent.status === 'running';
      }
      if (agents.store instanceof Map) {
        const entry = agents.store.get(id);
        const agent = entry !== null && typeof entry === 'object' && entry.agent !== undefined ? entry.agent : entry;
        return agent !== undefined && agent !== null && agent.status === 'running';
      }
    } catch (error) {
      // A registry that cannot answer is unknown, not idle: fail closed for a
      // destructive delete rather than assuming the session is safe to remove.
      return true;
    }
    return false;
  }

  /**
   * The ONLY spill root this plugin is allowed to clean: the root exposed by
   * the current host's live `spillStore` service.
   *
   * `dsh-spill-*` directories in the shared OS temp folder are process-scoped
   * and carry no home/process ownership marker. Scanning all of them and
   * treating "hash not in THIS home" as residue could delete another DSH home's
   * live session spill data. Roots we cannot prove belong to this host are left
   * alone (DSH's own startup sweep already ages out old default roots).
   */
  async function discoverSpillRoots(memo) {
    const context = memo || {};
    if (context.spillRoots === undefined) {
      context.spillRoots = (async function () {
        const roots = [];
        const spill = ctx.get('spillStore');
        if (spill === undefined || spill === null || typeof spill.root !== 'string' || spill.root === '') return roots;
        let real;
        try {
          real = await realpath(spill.root);
        } catch (error) {
          const code = errorCode(error);
          if (code === 'ENOENT' || code === 'ENOTDIR') return roots;
          throw error;
        }
        const info = await statOrNull(real);
        if (info !== null && info.isDirectory()) roots.push(real);
        return roots;
      })();
    }
    return context.spillRoots;
  }

  /**
   * All spill directories that belong to no existing session AND are not
   * referenced by any surviving session log or live session state. A surviving
   * ordinary fork may still carry the deleted parent's locator, so checking only
   * session ids/hashes would risk deleting a live reference. Blocked while any
   * agent is running so the reference graph is stable and complete.
   */
  async function spillCandidates(memo) {
    const context = memo || {};
    const signal = context.signal;
    throwIfAborted(signal);
    const agentState = runningAgentState();
    if (!agentState.ok) return { blocked: 'agent-status-unavailable', running: 0, items: [] };
    if (agentState.running > 0) return { blocked: 'active-agents', running: agentState.running, items: [] };
    const ids = await existingSessionIdSet(context);
    const references = await collectCleanupReferences(context);
    const liveHashes = new Set();
    for (const id of ids) liveHashes.add(spillHash(id));
    const roots = await discoverSpillRoots(context);
    const items = [];
    for (const root of roots) {
      throwIfAborted(signal);
      for (const entry of await readEntries(root, false)) {
        throwIfAborted(signal);
        if (!entry.isDirectory()) continue;
        const match = SPILL_SESSION_RE.exec(entry.name);
        if (match === null) continue;
        if (liveHashes.has(match[1])) continue;
        if (references.spillHashes.has(match[1])) continue;
        const abs = join(root, entry.name);
        const info = await lstatOrNull(abs);
        if (info === null || !info.isDirectory()) continue;
        const stats = await treeStats(abs, signal);
        items.push({
          key: root + sep + entry.name,
          name: entry.name,
          hash: match[1],
          root: root,
          rootName: basename(root),
          bytes: stats.bytes,
          files: stats.files,
          // Newest file mtime, not the directory's own (creating a directory
          // and then back-dating its files must still report the file time).
          mtimeMs: stats.mtimeMs > 0 ? stats.mtimeMs : info.mtimeMs,
        });
      }
    }
    items.sort(function (a, b) { return a.name.localeCompare(b.name) || a.root.localeCompare(b.root); });
    return { blocked: null, running: 0, items: items };
  }

  /** Projection-cache records whose id has no existing session on disk or live. */
  async function projcacheCandidates(memo) {
    const context = memo || {};
    const signal = context.signal;
    throwIfAborted(signal);
    const ids = await existingSessionIdSet(context);
    const byId = new Map();
    const bucket = function (id) {
      let item = byId.get(id);
      if (item === undefined) {
        item = { id: id, paths: [], bytes: 0 };
        byId.set(id, item);
      }
      return item;
    };
    for (const entry of await readEntries(cacheRoot(), false)) {
      throwIfAborted(signal);
      if (!entry.isFile()) continue;
      const at = entry.name.indexOf('.json');
      if (at <= 0) continue;
      const id = entry.name.slice(0, at);
      if (!SAFE_ID.test(id) || ids.has(id)) continue;
      const abs = join(cacheRoot(), entry.name);
      const info = await lstatOrNull(abs);
      if (info === null || !info.isFile()) continue;
      const item = bucket(id);
      item.paths.push(abs);
      item.bytes += info.size;
    }
    const facility = ctx.get('storageDomain');
    if (facility !== undefined && facility !== null && typeof facility.get === 'function') {
      try {
        const domain = facility.get('session_projcache');
        const table = domain !== undefined && domain !== null && typeof domain.table === 'function'
          ? domain.table('sessions')
          : undefined;
        if (table !== undefined && table !== null && typeof table.keys === 'function') {
          for (const raw of table.keys()) {
            throwIfAborted(signal);
            const id = String(raw);
            if (!SAFE_ID.test(id) || ids.has(id)) continue;
            bucket(id);
          }
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        // A cache domain that cannot list leaves the on-disk records as the
        // candidate source; cleanup stays best-effort for this derived cache.
      }
    }
    const items = [];
    for (const item of byId.values()) {
      items.push({
        key: item.id,
        name: item.id,
        id: item.id,
        bytes: item.bytes,
        files: item.paths.length,
        paths: item.paths,
      });
    }
    items.sort(function (a, b) { return a.id.localeCompare(b.id); });
    return items;
  }

  /**
   * Stored attachment bytes across all three content-addressed trees.
   *
   * Digests already known to be referenced are skipped BEFORE any `lstat`: in a
   * live home most stored objects are referenced, and their metadata cannot
   * affect cleanup candidates. The remaining metadata reads run with a bounded
   * pool, then groups are assembled in directory order so paths stay stable.
   *
   * @param memo - per-request memo shared with the other cleanup categories.
   * @param referenced - lowercase digests known to be referenced (never listed).
   */
  async function attachmentGroups(memo, referenced) {
    const context = memo || {};
    if (context.attachmentGroupsPromise !== undefined) return context.attachmentGroupsPromise;
    context.attachmentGroupsPromise = (async function () {
      const signal = context.signal;
      throwIfAborted(signal);
      const root = attachmentsRoot();
      const groups = new Map();
      const skip = referenced instanceof Set ? referenced : new Set();
      const tasks = [];
      const collect = function (abs, digest, rootName) {
        if (!DIGEST_RE.test(digest) || skip.has(digest)) return;
        tasks.push({ abs: abs, digest: digest, rootName: rootName });
      };
      for (const rootName of ['objects', 'file-objects']) {
        throwIfAborted(signal);
        const base = join(root, rootName);
        for (const bucketEntry of await readEntries(base, false)) {
          throwIfAborted(signal);
          if (!bucketEntry.isDirectory()) continue;
          const bucketPath = join(base, bucketEntry.name);
          for (const entry of await readEntries(bucketPath, false)) {
            throwIfAborted(signal);
            if (!entry.isFile()) continue;
            collect(join(bucketPath, entry.name), entry.name.toLowerCase(), rootName);
          }
        }
      }
      const filesBase = join(root, 'files');
      for (const bucketEntry of await readEntries(filesBase, false)) {
        throwIfAborted(signal);
        if (!bucketEntry.isDirectory()) continue;
        const bucketPath = join(filesBase, bucketEntry.name);
        for (const digestEntry of await readEntries(bucketPath, false)) {
          throwIfAborted(signal);
          if (!digestEntry.isDirectory()) continue;
          const digestPath = join(bucketPath, digestEntry.name);
          for (const entry of await readEntries(digestPath, false)) {
            throwIfAborted(signal);
            if (!entry.isFile()) continue;
            collect(join(digestPath, entry.name), digestEntry.name.toLowerCase(), 'files');
          }
        }
      }
      const infos = new Array(tasks.length);
      let next = 0;
      const worker = async function () {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= tasks.length) return;
          throwIfAborted(signal);
          infos[index] = await lstatOrNull(tasks[index].abs);
        }
      };
      const workers = [];
      const width = Math.min(ATTACHMENT_META_CONCURRENCY, tasks.length);
      for (let index = 0; index < width; index += 1) workers.push(worker());
      await Promise.all(workers);
      throwIfAborted(signal);
      for (let index = 0; index < tasks.length; index += 1) {
        throwIfAborted(signal);
        const info = infos[index];
        if (info === null || info === undefined || !info.isFile()) continue;
        const task = tasks[index];
        let group = groups.get(task.digest);
        if (group === undefined) {
          group = { digest: task.digest, paths: [], bytes: 0, primaryBytes: 0, aliasBytes: 0, maxMtime: 0, roots: new Set() };
          groups.set(task.digest, group);
        }
        group.paths.push(task.abs);
        if (task.rootName === 'files') group.aliasBytes += info.size;
        else group.primaryBytes += info.size;
        // `files/...` are hard-link aliases of `file-objects`; count the durable
        // object once, and fall back to alias sizes only for an alias-only tree.
        group.bytes = group.primaryBytes > 0 ? group.primaryBytes : group.aliasBytes;
        if (info.mtimeMs > group.maxMtime) group.maxMtime = info.mtimeMs;
        group.roots.add(task.rootName);
      }
      return groups;
    })();
    return context.attachmentGroupsPromise;
  }

  /**
   * Read-only spill roots that may still hold a file referenced by a surviving
   * session: the active root plus prior default `dsh-spill-*` roots in the OS
   * temp directory. Prior roots are never cleaned from here; only files inside
   * a session directory whose hash is referenced are read.
   */
  async function discoverReferenceSpillRoots(activeRoots) {
    const roots = new Set(activeRoots);
    let rawTemp;
    try {
      rawTemp = tempOf();
    } catch (error) {
      return roots;
    }
    if (typeof rawTemp !== 'string' || rawTemp === '') return roots;
    const base = resolve(rawTemp);
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (error) {
      return roots;
    }
    const owner = typeof process.getuid === 'function' ? process.getuid() : undefined;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.indexOf('dsh-spill-') !== 0) continue;
      const abs = join(base, entry.name);
      const info = await lstatOrNull(abs);
      if (info === null || !info.isDirectory()) continue;
      if (owner !== undefined && info.uid !== owner) continue;
      roots.add(resolve(abs));
    }
    return roots;
  }

  /**
   * Stream one plain-text spill result and collect 64-hex attachment digests.
   * Spill-policy writes normalized image paths such as
   * `attachments/v1/objects/<2 hex>/<64 hex>` into the full result file, so a
   * spill file can be the only surviving reference to an attachment.
   */
  async function scanSpillFileAttachmentRefs(file, signal) {
    throwIfAborted(signal);
    const found = new Set();
    const pattern = /[0-9a-fA-F]{64}/g;
    let carry = '';
    const stream = createReadStream(file, { encoding: 'utf8' });
    let removeAbort;
    if (signal !== undefined && signal !== null) {
      const onAbort = function () {
        if (!stream.destroyed) stream.destroy(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeAbort = function () { signal.removeEventListener('abort', onAbort); };
    }
    try {
      for await (const chunk of stream) {
        throwIfAborted(signal);
        const text = carry + chunk;
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(text)) !== null) found.add(match[0].toLowerCase());
        carry = text.length > 63 ? text.slice(-63) : text;
      }
    } finally {
      if (removeAbort !== undefined) removeAbort();
      stream.destroy();
    }
    return [...found];
  }

  /**
   * Attachments referenced by spill files inside spill directories that a
   * surviving session log or live session state points at. Any referenced
   * spill directory/file in the active root or an owned prior default root
   * that cannot be read safely aborts attachment cleanup (fail closed).
   */
  async function collectReferencedSpillAttachmentRefs(context, spillHashes) {
    if (context.spillAttachmentRefsPromise !== undefined) return context.spillAttachmentRefsPromise;
    context.spillAttachmentRefsPromise = (async function () {
      const signal = context.signal;
      throwIfAborted(signal);
      const refs = new Set();
      if (spillHashes.size === 0) {
        // No surviving session references a spill directory: previously cached
        // spill files can no longer protect an attachment, so release them now
        // instead of waiting for a later scan that prunes at the end.
        spillReferenceCache.prune(new Set());
        return refs;
      }
      const activeRoots = new Set(await discoverSpillRoots(context));
      throwIfAborted(signal);
      const roots = await discoverReferenceSpillRoots(activeRoots);
      const currentFiles = new Set();
      const tasks = [];
      for (const root of roots) {
        throwIfAborted(signal);
        const tolerant = !activeRoots.has(root);
        let entries;
        try {
          entries = await readEntries(root, false);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (tolerant) continue;
          throw new Error('refusing to clean files: could not read referenced spill root: '
            + String(error && error.message ? error.message : error));
        }
        for (const entry of entries) {
          throwIfAborted(signal);
          if (!entry.isDirectory()) continue;
          const match = SPILL_SESSION_RE.exec(entry.name);
          if (match === null || !spillHashes.has(match[1])) continue;
          const dir = join(root, entry.name);
          const dirInfo = await lstatOrNull(dir);
          if (dirInfo === null || !dirInfo.isDirectory()) continue;
          const stack = [dir];
          while (stack.length > 0) {
            throwIfAborted(signal);
            const current = stack.pop();
            let children;
            try {
              children = await readEntries(current, false);
            } catch (error) {
              if (isAbortError(error)) throw error;
              if (tolerant) continue;
              throw new Error('refusing to clean files: could not read referenced spill directory: '
                + String(error && error.message ? error.message : error));
            }
            for (const child of children) {
              throwIfAborted(signal);
              const abs = join(current, child.name);
              if (child.isDirectory()) {
                const info = await lstatOrNull(abs);
                if (info !== null && info.isDirectory()) stack.push(abs);
                else if (!tolerant) throw new Error('refusing to clean files: referenced spill directory changed while scanning: ' + basename(abs));
                continue;
              }
              if (!child.isFile()) {
                if (tolerant) continue;
                throw new Error('refusing to clean files: referenced spill contains a non-regular entry: ' + basename(abs));
              }
              let info;
              try {
                info = await lstat(abs);
              } catch (error) {
                if (isAbortError(error)) throw error;
                const code = errorCode(error);
                if (code === 'ENOENT' || code === 'ENOTDIR') continue;
                if (tolerant) continue;
                throw new Error('could not read referenced spill file ' + basename(abs) + ': '
                  + String(error && error.message ? error.message : error));
              }
              if (!info.isFile()) {
                if (tolerant) continue;
                throw new Error('refusing to clean files: referenced spill path is not a regular file: ' + basename(abs));
              }
              currentFiles.add(abs);
              const cached = spillReferenceCache.get(abs);
              if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs
                && cached.ctimeMs === info.ctimeMs && cached.ino === info.ino) {
                for (const hash of cached.hashes) refs.add(hash);
                continue;
              }
              tasks.push({
                file: abs,
                tolerant: tolerant,
                size: info.size,
                mtimeMs: info.mtimeMs,
                ctimeMs: info.ctimeMs,
                ino: info.ino,
              });
            }
          }
        }
      }
      for (const task of tasks) {
        throwIfAborted(signal);
        let hashes;
        try {
          hashes = await scanSpillFileAttachmentRefs(task.file, signal);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (task.tolerant) continue;
          throw new Error('could not read referenced spill file ' + basename(task.file) + ': '
            + String(error && error.message ? error.message : error));
        }
        for (const hash of hashes) refs.add(hash);
        spillReferenceCache.set(task.file, {
          size: task.size,
          mtimeMs: task.mtimeMs,
          ctimeMs: task.ctimeMs,
          ino: task.ino,
          hashes: hashes,
        });
      }
      spillReferenceCache.prune(currentFiles);
      return refs;
    })();
    return context.spillAttachmentRefsPromise;
  }

  /**
   * References found in surviving session logs and live session state: the
   * attachment digests and spill-directory hashes. Any unreadable log aborts
   * (fail closed): this feeds an
   * irreversible delete and "unknown" must not mean "unreferenced".
   *
   * Changed/new logs are scanned by `scanLogFiles` (a bounded worker pool for
   * larger scans, with an in-process sequential fallback); unchanged logs are
   * answered from the in-memory per-log cache after a size/mtime/ctime/inode
   * check. Logs that fail validation are never cached.
   */
  async function collectCleanupReferences(memo) {
    const context = memo || {};
    if (context.cleanupRefsPromise !== undefined) return context.cleanupRefsPromise;
    context.cleanupRefsPromise = (async function () {
    const signal = context.signal;
    throwIfAborted(signal);
    const attachmentRefs = new Set();
    const spillHashes = new Set();
    const dirs = await memoStrictSessionDirs(context);
    const persistence = ctx.get('sessionPersistence');
    if (persistence !== undefined && persistence !== null) {
      if (typeof persistence.capabilities === 'function') {
        let capabilities;
        try {
          capabilities = await persistence.capabilities();
        } catch (error) {
          if (isAbortError(error)) throw error;
          throw new Error('refusing to clean files: could not read session persistence capabilities: '
            + String(error && error.message ? error.message : error));
        }
        throwIfAborted(signal);
        if (capabilities === null || capabilities === undefined || capabilities.delete !== true) {
          throw new Error('refusing to clean files: the active persistence backend is not the JSONL layout this scan can verify');
        }
      }
      if (typeof persistence.list === 'function') {
        let snapshots;
        try {
          snapshots = await memoPersistenceSnapshots(context);
        } catch (error) {
          if (isAbortError(error)) throw error;
          throw new Error('refusing to clean files: could not list stored sessions: '
            + String(error && error.message ? error.message : error));
        }
        throwIfAborted(signal);
        if (!Array.isArray(snapshots)) throw new Error('refusing to clean files: sessionPersistence.list() returned a non-array result');
        const diskIds = new Set(dirs.map((item) => item.id));
        const liveIds = new Set(memoLiveSessions(context).map((session) => (session && typeof session.id === 'string' ? session.id : '')));
        for (const snapshot of snapshots) {
          const header = snapshot === null || snapshot === undefined ? undefined : snapshot.header;
          const id = header !== null && header !== undefined && typeof header.id === 'string' ? header.id : '';
          if (id !== '' && !diskIds.has(id) && !liveIds.has(id)) {
            throw new Error('refusing to clean files: stored session ' + id + ' is not in the JSONL layout this scan can read');
          }
        }
      }
    }
    const tasks = [];
    const currentLogs = new Set();
    for (const item of dirs) {
      throwIfAborted(signal);
      const entries = await readEntries(item.dir, false);
      const logs = entries.filter(function (entry) {
        return entry.isFile() && LOG_FILE_RE.test(entry.name);
      });
      if (logs.length === 0) {
        throw new Error('refusing to clean files: session ' + item.id + ' has no readable log');
      }
      for (const log of logs) {
        throwIfAborted(signal);
        const match = LOG_FILE_RE.exec(log.name);
        const file = join(item.dir, log.name);
        const info = await lstatOrNull(file);
        if (info === null || !info.isFile()) {
          throw new Error('refusing to clean files: session log ' + basename(file) + ' disappeared');
        }
        currentLogs.add(file);
        const cached = attachmentLogCache.get(file);
        if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs
          && cached.ctimeMs === info.ctimeMs && cached.ino === info.ino) {
          for (const hash of cached.hashes) attachmentRefs.add(hash);
          for (const hash of cached.spillHashes || []) spillHashes.add(hash);
          continue;
        }
        tasks.push({
          file: file,
          compressed: match[2] !== undefined,
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          ino: info.ino,
          sessionId: item.id,
        });
      }
    }
    if (tasks.length > 0) {
      let results;
      try {
        // Feed the largest logs first so one long log cannot start near the
        // tail and become the critical path while other workers sit idle.
        const ordered = tasks.slice().sort(function (a, b) { return b.size - a.size; });
        results = await scanLogFiles(ordered.map(function (task) {
          return { file: task.file, compressed: task.compressed, size: task.size };
        }), { signal: signal });
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new Error('could not read a session log: ' + String(error && error.message ? error.message : error));
      }
      throwIfAborted(signal);
      for (const task of tasks) {
        throwIfAborted(signal);
        const result = results.get(task.file);
        if (result === null || result === undefined || !Array.isArray(result.hashes) || !Array.isArray(result.spillHashes)) {
          throw new Error('the session-log scanner returned no result for ' + basename(task.file));
        }
        for (const hash of result.hashes) attachmentRefs.add(hash);
        for (const hash of result.spillHashes) spillHashes.add(hash);
        attachmentLogCache.set(task.file, {
          size: task.size,
          mtimeMs: task.mtimeMs,
          ctimeMs: task.ctimeMs,
          ino: task.ino,
          hashes: result.hashes,
          spillHashes: result.spillHashes,
        });
      }
    }
    attachmentLogCache.prune(currentLogs);
    for (const session of memoLiveSessions(context)) {
      throwIfAborted(signal);
      if (session === null || typeof session !== 'object') continue;
      let events;
      try {
        if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents();
        else if (typeof session.readEvents === 'function') events = session.readEvents();
        else if (Array.isArray(session.log)) events = session.log;
        else throw new Error('live session state is not readable');
        // Walk strings directly instead of JSON.stringify-ing the entire event
        // history (which can be hundreds of MB for a long live session).
        const stack = [events];
        const seen = new WeakSet();
        while (stack.length > 0) {
          throwIfAborted(signal);
          const value = stack.pop();
          if (typeof value === 'string') {
            if (value.indexOf('sha256:') !== -1) {
              const pattern = /sha256:([0-9a-fA-F]{64})/g;
              let match;
              while ((match = pattern.exec(value)) !== null) attachmentRefs.add(match[1].toLowerCase());
            }
            if (value.indexOf('session-') !== -1) {
              const spillPattern = /session-([0-9a-f]{12})(?![0-9a-f])/g;
              let match;
              while ((match = spillPattern.exec(value)) !== null) spillHashes.add(match[1]);
            }
          } else if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) stack.push(value[index]);
          } else if (value !== null && typeof value === 'object') {
            if (seen.has(value)) continue;
            seen.add(value);
            const keys = Object.keys(value);
            for (let index = 0; index < keys.length; index += 1) stack.push(value[keys[index]]);
          }
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new Error(
          'refusing to clean files: could not read live session ' + String(session.id || '') + ': '
            + String(error && error.message ? error.message : error),
        );
      }
    }
    return { attachmentRefs: attachmentRefs, spillHashes: spillHashes };
    })();
    return context.cleanupRefsPromise;
  }

  /**
   * Unreferenced attachments older than the grace period, plus the active-agent
   * gate. Returns groups so a delete uses the same fresh inventory it verified.
   */
  async function attachmentCandidates(memo) {
    const context = memo || {};
    const agentState = runningAgentState();
    if (!agentState.ok) return { blocked: 'agent-status-unavailable', running: 0, items: [], groups: new Map() };
    if (agentState.running > 0) return { blocked: 'active-agents', running: agentState.running, items: [], groups: new Map() };
    const references = await collectCleanupReferences(context);
    const refs = new Set(references.attachmentRefs);
    for (const hash of await collectReferencedSpillAttachmentRefs(context, references.spillHashes)) {
      refs.add(hash);
    }
    const groups = await attachmentGroups(context, refs);
    const cutoff = Date.now() - CLEANUP_STALE_MS;
    const items = [];
    for (const group of groups.values()) {
      if (refs.has(group.digest)) continue;
      if (group.maxMtime >= cutoff) continue;
      const kinds = [];
      if (group.roots.has('objects')) kinds.push('image');
      if (group.roots.has('file-objects') || group.roots.has('files')) kinds.push('file');
      items.push({
        key: group.digest,
        name: group.digest.slice(0, 12) + '…',
        digest: group.digest,
        kind: kinds.length > 0 ? kinds.join('+') : 'file',
        bytes: group.bytes,
        files: group.paths.length,
        modifiedAt: group.maxMtime,
      });
    }
    items.sort(function (a, b) { return a.digest.localeCompare(b.digest); });
    return { blocked: null, running: 0, items: items, groups: groups };
  }

  /** Staging leftovers in `attachments/v1/tmp` older than the grace period. */
  async function stagingCandidates(memo) {
    const context = memo || {};
    const signal = context.signal;
    throwIfAborted(signal);
    const root = join(attachmentsRoot(), 'tmp');
    const cutoff = Date.now() - CLEANUP_STALE_MS;
    const items = [];
    for (const entry of await readEntries(root, false)) {
      throwIfAborted(signal);
      if (!entry.isFile()) continue;
      const abs = join(root, entry.name);
      const info = await lstatOrNull(abs);
      if (info === null || !info.isFile()) continue;
      if (info.mtimeMs >= cutoff) continue;
      items.push({ key: entry.name, name: entry.name, bytes: info.size, mtimeMs: info.mtimeMs });
    }
    items.sort(function (a, b) { return a.name.localeCompare(b.name); });
    return items;
  }

  /** `lstat` that reports absence instead of throwing. */
  async function lstatOrNull(path) {
    try {
      return await lstat(path);
    } catch (error) {
      return null;
    }
  }

  /**
   * Remove one path only if it is strictly inside `root`, reporting failures
   * instead of throwing. Missing targets are benign (another actor or a previous
   * partial cleanup may have removed them).
   */
  async function removeGuarded(target, root) {
    const abs = resolve(target);
    if (!insideRoot(root, abs)) {
      return { removed: false, missing: false, bytes: 0, code: 'path-refused', error: 'refusing to delete outside ' + root };
    }
    let info;
    try {
      info = await lstat(abs);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
        return { removed: false, missing: true, bytes: 0 };
      }
      return { removed: false, missing: false, bytes: 0, ...failureFields(error) };
    }
    const bytes = info.isFile() ? info.size : 0;
    try {
      await removeImpl(abs, {
        recursive: true,
        force: true,
        maxRetries: RM_MAX_RETRIES,
        retryDelay: RM_RETRY_DELAY_MS,
      });
      return { removed: true, missing: false, bytes: bytes };
    } catch (error) {
      return { removed: false, missing: false, bytes: 0, ...failureFields(error) };
    }
  }

  /** Scan one cleanup category and return a preview; never deletes here. */
  async function scanCleanupCategory(category, memo) {
    if (category === 'spill') {
      const outcome = await spillCandidates(memo);
      if (outcome.blocked !== null && outcome.blocked !== undefined) {
        return {
          ok: true,
          category: category,
          items: [],
          count: 0,
          bytes: 0,
          blocked: outcome.blocked,
          running: outcome.running,
        };
      }
      const items = outcome.items.map(function (item, index) {
        // Keep host paths out of the browser; the delete endpoint recomputes
        // candidates and never accepts a path from this preview.
        return {
          key: String(index) + ':' + item.name + '@' + item.rootName,
          name: item.name,
          hash: item.hash,
          rootName: item.rootName,
          bytes: item.bytes,
          files: item.files,
          mtimeMs: item.mtimeMs,
        };
      });
      let bytes = 0;
      for (const item of items) bytes += item.bytes;
      return { ok: true, category: category, items: items, count: items.length, bytes: bytes };
    }
    if (category === 'projcache') {
      const found = await projcacheCandidates(memo);
      const items = found.map(function (item) {
        return { key: item.key, name: item.name, id: item.id, bytes: item.bytes, files: item.files };
      });
      let bytes = 0;
      for (const item of items) bytes += item.bytes;
      return { ok: true, category: category, items: items, count: items.length, bytes: bytes };
    }
    if (category === 'staging') {
      const items = await stagingCandidates(memo);
      let bytes = 0;
      for (const item of items) bytes += item.bytes;
      return { ok: true, category: category, items: items, count: items.length, bytes: bytes };
    }
    // attachments
    const outcome = await attachmentCandidates(memo);
    if (outcome.blocked !== null && outcome.blocked !== undefined) {
      return {
        ok: true,
        category: category,
        items: [],
        count: 0,
        bytes: 0,
        blocked: outcome.blocked,
        running: outcome.running,
      };
    }
    let bytes = 0;
    for (const item of outcome.items) bytes += item.bytes;
    return { ok: true, category: category, items: outcome.items, count: outcome.items.length, bytes: bytes };
  }

  /** Delete fresh candidates of one category; never trusts a previewed list. */
  async function deleteCleanupCategory(category, memo) {
    const failures = [];
    if (category === 'spill') {
      const outcome = await spillCandidates(memo);
      if (outcome.blocked !== null && outcome.blocked !== undefined) {
        return { deleted: 0, bytes: 0, failures: failures, blocked: outcome.blocked, running: outcome.running };
      }
      const items = outcome.items;
      let deleted = 0;
      let bytes = 0;
      for (const item of items) {
        const outcome = await removeGuarded(join(item.root, item.name), item.root);
        if (outcome.error !== undefined) {
          failures.push({ category: category, target: item.name, ...failureFields(outcome) });
        } else if (outcome.removed) {
          deleted += 1;
          bytes += item.bytes;
        }
      }
      return { deleted: deleted, bytes: bytes, failures: failures };
    }
    if (category === 'projcache') {
      const items = await projcacheCandidates(memo);
      let deleted = 0;
      let bytes = 0;
      const batchOutcomes = await evictProjectionRecordsBatch(items.map(function (item) { return item.id; }));
      for (const item of items) {
        const eviction = batchOutcomes !== null && batchOutcomes.has(item.id)
          ? batchOutcomes.get(item.id)
          : await evictProjectionRecordStatus(item.id);
        let removedFiles = 0;
        let removedBytes = 0;
        let failed = false;
        for (const path of item.paths) {
          const outcome = await removeGuarded(path, dshHome());
          if (outcome.error !== undefined) {
            failures.push({ category: category, target: basename(path), ...failureFields(outcome) });
            failed = true;
          } else if (outcome.removed) {
            removedFiles += 1;
            removedBytes += outcome.bytes;
          }
        }
        if (eviction.status === 'failed') {
          failures.push({
            category: category,
            target: item.id,
            ...failureFields('projection cache eviction failed: ' + String(eviction.error || 'unknown error')),
          });
          failed = true;
        }
        const evicted = eviction.status === 'evicted';
        if (!failed && (evicted || removedFiles > 0)) {
          deleted += 1;
          // KvTable.delete removes the durable <id>.json image itself, so the
          // subsequent stat/rm sees ENOENT and reports 0 bytes. In that case
          // report the size the fresh preview measured for this record.
          bytes += evicted ? item.bytes : removedBytes;
        }
      }
      return { deleted: deleted, bytes: bytes, failures: failures };
    }
    if (category === 'staging') {
      const items = await stagingCandidates(memo);
      let deleted = 0;
      let bytes = 0;
      for (const item of items) {
        const outcome = await removeGuarded(join(attachmentsRoot(), 'tmp', item.name), attachmentsRoot());
        if (outcome.error !== undefined) {
          failures.push({ category: category, target: item.name, ...failureFields(outcome) });
        } else if (outcome.removed) {
          deleted += 1;
          bytes += outcome.bytes;
        }
      }
      return { deleted: deleted, bytes: bytes, failures: failures };
    }
    // attachments
    const outcome = await attachmentCandidates(memo);
    if (outcome.blocked !== null && outcome.blocked !== undefined) {
      return { deleted: 0, bytes: 0, failures: failures, blocked: outcome.blocked, running: outcome.running };
    }
    let deleted = 0;
    let bytes = 0;
    for (const item of outcome.items) {
      const group = outcome.groups.get(item.digest);
      let failed = false;
      let removedAny = false;
      for (const path of group.paths) {
        const result = await removeGuarded(path, attachmentsRoot());
        if (result.error !== undefined) {
          failures.push({ category: category, target: item.name, ...failureFields(result) });
          failed = true;
        } else if (result.removed) {
          removedAny = true;
        }
      }
      if (!failed && removedAny) {
        deleted += 1;
        // Report the group's logical bytes once even when a hard-link alias
        // and its file-objects entry were both removed.
        bytes += item.bytes;
      }
    }
    return { deleted: deleted, bytes: bytes, failures: failures };
  }

  /**
   * File cleanup scan endpoint (RPC method `cleanupScan`).
   * @param args - `{ category }` or `{ categories }`.
   * @param options - optional `{ signal }`; read-only, so it may be cancelled.
   */
  async function cleanupScan(args, options) {
    const signal = options !== null && options !== undefined ? options.signal : undefined;
    try {
      throwIfAborted(signal);
      const memo = { signal: signal };
      const rawCategories = args !== null && args !== undefined && Array.isArray(args.categories) ? args.categories : null;
      if (rawCategories !== null) {
        if (rawCategories.length === 0) return { ok: false, error: 'select at least one cleanup category' };
        const wanted = new Set();
        for (const category of rawCategories) {
          if (typeof category !== 'string' || !CLEANUP_CATEGORIES.includes(category)) {
            return { ok: false, error: 'unknown cleanup category: ' + String(category) };
          }
          wanted.add(category);
        }
        const categories = {};
        for (const category of CLEANUP_CATEGORIES) {
          if (!wanted.has(category)) continue;
          throwIfAborted(signal);
          try {
            categories[category] = await scanCleanupCategory(category, memo);
          } catch (error) {
            if (isAbortError(error)) throw error;
            categories[category] = {
              ok: false,
              category: category,
              ...failureFields(error),
            };
          }
        }
        throwIfAborted(signal);
        return { ok: true, categories: categories, revision: cleanupRevision };
      }
      const category = args !== null && args !== undefined ? args.category : undefined;
      if (typeof category !== 'string' || !CLEANUP_CATEGORIES.includes(category)) {
        return { ok: false, error: 'unknown cleanup category: ' + String(category) };
      }
      throwIfAborted(signal);
      const result = await scanCleanupCategory(category, memo);
      return Object.assign({}, result, { revision: cleanupRevision });
    } catch (error) {
      if (isAbortError(error)) return { ok: false, code: 'cancelled', error: 'cleanup scan cancelled' };
      return { ok: false, ...failureFields(error) };
    }
  }

  /** File cleanup delete endpoint (RPC method `cleanupDelete`). */
  async function cleanupDelete(args) {
    try {
      const raw = args !== null && args !== undefined && Array.isArray(args.categories) ? args.categories : null;
      if (raw === null) return { ok: false, error: 'categories must be an array' };
      if (raw.length === 0) return { ok: false, error: 'select at least one cleanup category' };
      const wanted = new Set();
      for (const category of raw) {
        if (typeof category !== 'string' || !CLEANUP_CATEGORIES.includes(category)) {
          return { ok: false, error: 'unknown cleanup category: ' + String(category) };
        }
        wanted.add(category);
      }
      let deleted = 0;
      let bytes = 0;
      const failures = [];
      const results = {};
      const blockedCategories = [];
      let firstBlocked;
      const memo = {};
      for (const category of CLEANUP_CATEGORIES) {
        if (!wanted.has(category)) continue;
        let outcome;
        try {
          outcome = await deleteCleanupCategory(category, memo);
        } catch (error) {
          outcome = {
            deleted: 0,
            bytes: 0,
            failures: [{ category: category, target: '', ...failureFields(error) }],
          };
        }
        const fails = Array.isArray(outcome.failures) ? outcome.failures : [];
        deleted += Number(outcome.deleted) || 0;
        bytes += Number(outcome.bytes) || 0;
        for (const item of fails) failures.push(item);
        if (outcome.blocked !== undefined && outcome.blocked !== null) {
          blockedCategories.push(category);
          if (firstBlocked === undefined) firstBlocked = outcome.blocked;
        }
        results[category] = {
          deleted: Number(outcome.deleted) || 0,
          bytes: Number(outcome.bytes) || 0,
          failed: fails.length,
          blocked: outcome.blocked === undefined ? undefined : outcome.blocked,
        };
      }
      const revision = deleted > 0 ? bumpCleanupRevision() : cleanupRevision;
      return {
        ok: failures.length === 0 && blockedCategories.length === 0,
        deleted: deleted,
        bytes: bytes,
        failed: failures.length,
        failures: failures,
        results: results,
        blocked: firstBlocked,
        blockedCategories: blockedCategories,
        revision: revision,
      };
    } catch (error) {
      return { ok: false, ...failureFields(error) };
    }
  }

  return {
    /**
     * Report what a delete would touch, without changing anything.
     * @param args - `{ sessionId }`.
     */
    async inspect(args) {
      const id = requireId(args);
      const located = await locate(id);
      const lineage = await readLineage();
      return {
        ok: true,
        id: id,
        dirs: located.dirs.length,
        cache: located.cache.length,
        archived: archivedIds()[id] === true,
        owners: ownersOf(id),
        subagents: descendantsOf(lineage.childrenOf, id).length,
        lineage: lineage.source,
      };
    },

    /**
     * Orphan sessions: on disk, hidden by no archive entry, owned by no
     * workspace, and standing on their own.
     *
     * The last clause is what keeps this SAFE. A subagent child is never owned
     * by a workspace and never archived, so the first two clauses alone match
     * every subagent in the home; on a real machine that made the orphan list
     * 100% subagent children of healthy sessions, and deleting them tore those
     * children out of live sessions. A child whose parent still exists is
     * therefore withheld here and travels with its parent's delete instead.
     *
     * When lineage cannot be read at all this REFUSES rather than guesses: a
     * destructive list is the one place where "unknown" must not degrade into
     * "everything is a root".
     */
    async orphans(args, options) {
      const signal = options !== null && options !== undefined ? options.signal : undefined;
      try {
        throwIfAborted(signal);
        // Both passes need the same directory listing; enumerate it once and let
        // sizing and header reads run in parallel over that snapshot.
        const dirs = await listSessionDirs(signal);
        throwIfAborted(signal);
        const [entries, lineage] = await Promise.all([scanSessions(dirs, signal), readLineage(dirs, signal)]);
        throwIfAborted(signal);
        if (lineage.source === 'none') {
          return {
            ok: false,
            code: 'lineage-unavailable',
            error: 'session lineage is unavailable, so subagent children cannot be told apart from orphans',
          };
        }
        const archived = archivedIds();
        const accounted = accountedIds();
        const orphans = [];
        let withheld = 0;
        for (const entry of entries) {
          if (archived[entry.id] === true) continue;
          if (accounted[entry.id] === true) continue;
          if (!isRoot(lineage, entry.id)) {
            withheld += 1;
            continue;
          }
          orphans.push({
            id: entry.id,
            bytes: entry.bytes,
            mtimeMs: entry.mtimeMs,
            // A root that is itself a subagent has lost its parent: its family is
            // broken, so it is genuine junk and the UI labels it as such.
            detachedSubagent: isSubagentHeader(lineage.headers.get(entry.id)),
            subagents: descendantsOf(lineage.childrenOf, entry.id).length,
          });
        }
        return { ok: true, orphans: orphans, scanned: entries.length, withheld: withheld, lineage: lineage.source };
      } catch (error) {
        if (isAbortError(error)) return { ok: false, code: 'cancelled', error: 'orphan scan cancelled' };
        return { ok: false, ...failureFields(error) };
      }
    },

    /**
     * Permanently delete one session: data directory, projcache record, and
     * index entries.
     *
     * ORDER MATTERS for what the user sees, and the three writes are not
     * interchangeable:
     *
     *   1. Detach from Workspace accounting, so no Workspace claims it.
     *   2. Announce it as removed from the Session list, which is the only
     *      signal Session-list consumers act on to drop a row. Without it the
     *      client keeps its boot-time summary and the row survives — and since
     *      step 3 clears the archive flag, that surviving row would be a
     *      "visible" one, landing in the sidebar's ungrouped bucket.
     *   3. Clear the archive entry, so no dangling id is left behind. The
     *      archive set is what hid the session, so this must come AFTER the
     *      list has already dropped it.
     *   4. Remove the data on disk.
     *
     * A brief flash while the writes land is expected and acceptable; what must
     * not happen is the row REMAINING afterwards, or an id being left in the
     * archive set that points at nothing.
     *
     * @param args - `{ sessionId }`.
     */
    async delete(args) {
      const id = requireId(args);
      const steps = [];
      const reg = registry();
      // alpha.2's capability bit lets an unsupported backend (for example the
      // SQLite persistence) fail clearly before any lineage scan or mutation.
      if (sessionDeleteCapability(reg) === false) {
        const reason = 'session deletion is not supported by the active session persistence backend';
        return {
          ok: false,
          code: 'delete-unsupported',
          error: reason,
          steps: steps.concat(reason),
          deleted: [],
          subagents: 0,
        };
      }
      try {
        // Subagent children and side conversations belong to the session the
        // user is deleting. Leaving them behind produced parentless logs that
        // the orphan scan then offered for deletion a SECOND time, so one
        // delete removes the whole family. The walk follows
        // `origin: 'subagent' | 'side'` links only; ordinary forks and rewind
        // children are never taken along.
        const lineage = await readLineage();
        if (lineage.source === 'none') {
          steps.push('lineage unavailable: owned child sessions could not be identified and were left in place');
        }
        const descendants = descendantsOf(lineage.childrenOf, id);
        // Refuse the whole operation before any mutation when the session or a
        // child in its cascade is running.
        const running = [id].concat(descendants).filter(isAgentRunning);
        if (running.length > 0) {
          const reason = 'cannot delete running session(s): ' + running.join(', ');
          return {
            ok: false,
            code: 'session-running',
            error: reason,
            steps: steps.concat(reason),
            deleted: [],
            subagents: descendants.length,
          };
        }
        // DSH 0.4.1-alpha.1+ owns the whole deletion transaction in
        // workspaceRegistry.deleteSession. Prefer it when available; older
        // runtimes keep the plugin's per-target reserveDeletion/legacy flow.
        if (reg !== undefined && typeof reg.deleteSession === 'function') {
          const result = await deleteViaWorkspaceRegistry(id, descendants, reg, steps);
          if (result !== null && result !== undefined && result.ok === true) {
            result.cleanupRevision = bumpCleanupRevision();
          }
          return result;
        }
        // One directory listing for the whole cascade. An id the index cannot
        // cover falls back to the per-call locate inside deleteOne.
        const locatedAll = await locateAll();

        // Children first, the acted-on session LAST: a failure part-way leaves
        // that row still present, so the action can be retried instead of
        // leaving a half-emptied subtree behind a row that vanished.
        const order = descendants.slice().reverse().concat([id]);
        const failed = [];
        const deleted = [];
        for (const target of order) {
          try {
            const pre = locatedAll.has(target) ? locatedAll.get(target) : undefined;
            const outcome = await deleteOne(target, pre);
            for (const step of outcome.steps) steps.push(step);
            for (const item of outcome.failed) failed.push(item);
            // Stop before touching any ancestor when this target failed.
            if (outcome.failed.length > 0) break;
            deleted.push(target);
          } catch (error) {
            failed.push(target + ': ' + String(error && error.message ? error.message : error));
            break;
          }
        }
        if (failed.length > 0) {
          return {
            ok: false,
            ...failureFields('delete failed: ' + failed.join(' | ')),
            steps: steps,
            deleted: deleted,
            subagents: descendants.length,
          };
        }
        // Probed AFTER the writes so it describes the state the user is left
        // with: a still-live session keeps being listed by the UI because the
        // live store is merged into the session list, and only a host restart
        // clears it. Reported as data; the caller decides what to say.
        return {
          ok: true,
          id: id,
          live: isLive(id),
          deleted: deleted,
          subagents: descendants.length,
          steps: steps,
          cleanupRevision: bumpCleanupRevision(),
        };
      } catch (error) {
        return { ok: false, ...failureFields(error), steps: steps };
      }
    },

    /**
     * React to native `workspace/session-deleted({ sessionIds })` notifications.
     * This covers deletions initiated by this plugin's RPC as well as any other
     * caller using workspaceRegistry.deleteSession (including partial successes).
     * Real-time responsiveness wins here: announce removal so rows disappear,
     * and leave orphan projection-cache/files to the unified cleanup flow.
     * Not exposed as an RPC endpoint.
     */
    async workspaceSessionsDeleted(args) {
      const raw = args !== null && args !== undefined && Array.isArray(args.sessionIds) ? args.sessionIds : [];
      const sessionIds = raw.filter((id) => typeof id === 'string' && id !== '');
      if (sessionIds.length === 0) return { ok: true, handled: 0, steps: [], warnings: [] };
      const steps = [];
      // A native deletion (for example from the sidebar menu) never reaches
      // this plugin's delete RPC, so bump the cleanup generation here as well:
      // open file-cleanup previews must stop looking fresh.
      const revision = bumpCleanupRevision();
      const nativeAnnounces = sessionDeleteCapability(registry()) !== undefined;
      const seen = new Set();
      for (const id of sessionIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        // 0.4.1-alpha.2's Session Controller already broadcasts
        // api-session/removed for every gone member. Only older runtimes depend
        // on this half for the announcement.
        if (!nativeAnnounces) announceRemovedOnce(id, steps);
      }
      return { ok: true, handled: seen.size, steps: steps, warnings: [], cleanupRevision: revision };
    },

    /**
     * Preview leftover files. Read-only; never deletes. A single category uses
     * `{ category }`; a batch uses `{ categories: [...] }` and shares one
     * read-only inventory across categories inside that request.
     * @param args - `{ category: string }` or `{ categories: string[] }`.
     */
    cleanupScan: cleanupScan,

    /**
     * Delete the currently eligible files of the selected categories.
     * Every candidate is recomputed at call time; previewed lists are not
     * trusted, so a newly referenced attachment or a newly live session is
     * excluded naturally.
     * @param args - `{ categories: string[] }`.
     */
    cleanupDelete: cleanupDelete,
  };
}
