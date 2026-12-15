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
import { createReadStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
// A namespace import, not a named one: `createZstdDecompress` only exists on
// newer runtimes, and a named import of a missing export fails at module load
// time instead of letting the caller fall through to "lineage unknown".
import * as nodeZlib from 'node:zlib';

/** Session ids are opaque, but only this alphabet is ever accepted. */
const SAFE_ID = /^[A-Za-z0-9_$.-]+$/;

/** How many session directories are sized at once; I/O bound, modest pool. */
const SCAN_CONCURRENCY = 8;

/**
 * How much of a session log may be read while hunting for its header record.
 * A header is a few hundred bytes; the cap only stops a corrupt or unexpected
 * file from streaming megabytes through the decompressor.
 */
const MAX_HEADER_BYTES = 64 * 1024;

/** Recursive-remove retries: Windows AV/indexers transiently lock directories. */
const RM_MAX_RETRIES = 3;
const RM_RETRY_DELAY_MS = 100;

/**
 * Compact human byte size. Kept here (not in the client) so both halves agree.
 * @param value - byte count.
 * @returns a short label such as `1.5 MB`.
 */
export function humanSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = n;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size = size / 1024;
    index += 1;
  }
  const text = index === 0 ? String(Math.round(size)) : size.toFixed(size < 10 ? 2 : 1);
  return text + ' ' + units[index];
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
 * Build the method map over the live runtime.
 *
 * @param ctx - the plugin's Cordis context (used only through optional reads).
 * @param options - injected collaborators.
 * @param options.dshHome - absolute DSH home directory, or a `() => string`
 *   resolver. A resolver is honoured per call, so a changed `$DSH_HOME` is
 *   picked up without a restart.
 * @param options.emitRemoved - optional `(sessionId) => void`, the platform's
 *   `api-session/removed` announcement.
 * @returns the method map keyed by endpoint name.
 */
export function createHandlers(ctx, options) {
  const settings = options === null || options === undefined ? {} : options;
  const emitRemoved = settings.emitRemoved;
  const configuredHome = settings.dshHome;
  const homeOf = typeof configuredHome === 'function' ? configuredHome : function () { return configuredHome; };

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

  /** The workspace registry, read optionally so a composition without it degrades. */
  function registry() {
    return ctx.get('workspaceRegistry');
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
  async function evictProjectionRecord(id) {
    const facility = ctx.get('storageDomain');
    if (facility === undefined || typeof facility.get !== 'function') return false;
    let domain;
    try {
      domain = facility.get('session_projcache');
    } catch (error) {
      return false;
    }
    if (domain === undefined || typeof domain.table !== 'function') return false;
    try {
      return (await domain.table('sessions').delete(id)) === true;
    } catch (error) {
      return false;
    }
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
   * @returns `{ headers, source }`, where `headers` maps id to SessionHeader.
   */
  async function readLineage() {
    // The session LOG is read FIRST, and deliberately so. On DSH 0.2.2 a
    // `sessionPersistence` snapshot carries version/id/createdAt/cwd/isSeeded/
    // delegationDepth/agentPreset and NOT `origin` or `parentSession` — exactly
    // the two fields that identify a subagent child (verified against a live
    // host: 55 snapshots, zero with lineage). Preferring the service therefore
    // made every child look like a root. The log's header record is
    // authoritative, and it is what the platform itself reads ancestry from.
    //
    // `present` is collected separately and deliberately: WHETHER A SESSION
    // EXISTS is answered by its directory, not by whether its log parsed. Using
    // header presence for that test listed a child as an orphan whenever its
    // parent's log was merely unreadable, which would have offered a live
    // session's child for deletion.
    const dirs = await listSessionDirs();
    const present = new Set();
    for (const entry of dirs) present.add(entry.id);

    const headers = new Map();
    let readable = 0;
    // One header per session is a readdir plus a small streamed read, and every
    // `orphans()` and `inspect()` call needs ALL of them. Serially that measured
    // ~210 ms for 131 sessions; a modest pool (the same width the sizing pass
    // uses) brings it to ~55 ms. The pool is bounded because these are file
    // handles, not CPU work.
    let nextDir = 0;
    const readHeader = async function () {
      for (;;) {
        const index = nextDir;
        nextDir += 1;
        if (index >= dirs.length) return;
        const entry = dirs[index];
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
        headers.set(id, header);
        readable += 1;
      }
    };
    const readers = [];
    const width = Math.min(SCAN_CONCURRENCY, dirs.length);
    for (let i = 0; i < width; i += 1) readers.push(readHeader());
    await Promise.all(readers);
    if (readable > 0) return { headers: headers, present: present, source: 'disk', childrenOf: indexChildren(headers) };

    // Nothing on disk could be parsed — a different on-disk format, or logs that
    // are not JSON. The live service is the fallback, but ONLY when its
    // snapshots actually carry lineage data: a header set without `origin`
    // cannot tell a subagent child from an orphan, and guessing here would put
    // a live session's children on a destructive list.
    const persistence = ctx.get('sessionPersistence');
    if (persistence !== undefined && typeof persistence.list === 'function') {
      try {
        const snapshots = await persistence.list();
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
      if (!isSubagentHeader(header)) continue;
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
    if (!isSubagentHeader(header)) return true;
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
    let rel;
    try {
      rel = relative(dshHome(), resolve(target));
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
   * @returns the summed size of the regular files beneath it.
   */
  async function treeSize(root) {
    let total = 0;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop();
      const entries = await readEntries(dir, true);
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await statOrNull(full);
        if (info !== null && info.isFile()) total += info.size;
      }
    }
    return total;
  }

  /**
   * Locate one session's on-disk artifacts.
   * @param id - validated session id.
   * @returns the data paths and projcache files that belong to it.
   */
  async function locate(id) {
    const dirs = [];
    for (const project of await readEntries(sessionsRoot())) {
      if (!project.isDirectory()) continue;
      const candidate = join(sessionsRoot(), project.name, id);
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
  async function listSessionDirs() {
    const dirs = [];
    for (const entry of await readEntries(sessionsRoot(), true)) {
      if (!entry.isDirectory()) continue;
      const projectDir = join(sessionsRoot(), entry.name);
      for (const child of await readEntries(projectDir, true)) {
        if (!child.isDirectory()) continue;
        if (child.name === '' || !SAFE_ID.test(child.name)) continue;
        dirs.push({ id: child.name, dir: join(projectDir, child.name) });
      }
    }
    return dirs;
  }

  /**
   * Every session directory on disk, with its size.
   * @returns one `{ id, bytes }` entry per session directory found.
   */
  async function scanSessions() {
    const found = await listSessionDirs();

    const out = new Array(found.length);
    let next = 0;
    async function worker() {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= found.length) return;
        const item = found[index];
        // `dir` stays internal: the route strips it before answering, because an
        // absolute host path is not something the browser needs.
        out[index] = { id: item.id, dir: item.dir, bytes: await treeSize(item.dir) };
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
        await rm(absolute, {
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
    if (raw === '' || !SAFE_ID.test(raw)) throw new Error('invalid session id');
    return raw;
  }

  /** Titles of the workspaces accounting for one session. */
  function ownersOf(id) {
    const names = [];
    const reg = registry();
    if (reg === undefined) return names;
    for (const workspace of reg.list()) {
      if (workspace.sessionIds.indexOf(id) !== -1) names.push(String(workspace.title));
    }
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

    const agents = ctx.get('agents');
    if (agents !== undefined && typeof agents.get === 'function') {
      try {
        const agent = agents.get(id);
        if (agent !== undefined && agent.status === 'running') return 'skipped-running';
      } catch (error) {
        // A registry that cannot answer must not block the forget.
      }
    }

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
  async function deleteOne(id, preLocated) {
    const steps = [];
    const failed = [];
    // `preLocated` is the cascade's shared index entry; callers that have none
    // (or an id the index cannot cover) fall back to a direct locate.
    const located = preLocated === undefined ? await locate(id) : preLocated;
    steps.push(id + ': ' + located.dirs.length + ' data dir(s), ' + located.cache.length + ' projcache record(s)');

    const reg = registry();
    if (reg !== undefined) {
      const detached = [];
      for (const workspace of reg.list()) {
        if (workspace.sessionIds.indexOf(id) === -1) continue;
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

    if (await evictProjectionRecord(id)) steps.push(id + ': evicted projcache record via storageDomain');

    const removal = await removePaths(located.dirs.concat(located.cache));
    steps.push(id + ': deleted ' + removal.removed + ' path(s)');
    for (const item of removal.failed) failed.push(item);

    // Only after the files are actually gone: forgetting a session whose delete
    // failed would hide the very row the user needs to retry.
    if (removal.failed.length === 0) {
      const forget = forgetLive(id);
      if (forget === 'forgotten') {
        steps.push(id + ': removed from the live session store');
        // Disposing a LIVE session makes the platform write again: on
        // `session/disposed` the projection cache re-puts its checkpoint
        // (`flushSoft` -> `write` -> `table.put`, with no dirty check) and the
        // JSONL persistence provider closes its writer, which drains one final
        // time. Either can recreate exactly what was just removed, so sweep
        // until nothing comes back rather than leaving residue behind. A session
        // that was not live never triggers this, so the first pass is already
        // final in the common case and this loop costs nothing there.
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          const residue = await locate(id);
          if (residue.dirs.length === 0 && residue.cache.length === 0) break;
          await evictProjectionRecord(id);
          const again = await removePaths(residue.dirs.concat(residue.cache));
          for (const item of again.failed) failed.push(item);
          steps.push(id + ': swept ' + again.removed + ' path(s) recreated by session disposal');
        }
      } else if (forget !== 'not-live') steps.push(id + ': live store forget ' + forget);
    }
    return { steps: steps, failed: failed };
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
    async orphans() {
      // These two touch the same directory tree but in disjoint ways (sizing
      // vs. header reads) and neither depends on the other; running them
      // together removes one full pass from the critical path.
      const [entries, lineage] = await Promise.all([scanSessions(), readLineage()]);
      if (lineage.source === 'none') {
        return { ok: false, error: 'session lineage is unavailable, so subagent children cannot be told apart from orphans' };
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
          // A root that is itself a subagent has lost its parent: its family is
          // broken, so it is genuine junk and the UI labels it as such.
          detachedSubagent: isSubagentHeader(lineage.headers.get(entry.id)),
          subagents: descendantsOf(lineage.childrenOf, entry.id).length,
        });
      }
      return { ok: true, orphans: orphans, scanned: entries.length, withheld: withheld, lineage: lineage.source };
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
      try {
        // Subagent children belong to the session the user is deleting. Leaving
        // them behind produced parentless logs that the orphan scan then offered
        // for deletion a SECOND time, so one delete now removes the whole
        // subtree. The walk follows `origin: 'subagent'` links only, which means
        // an ordinary fork is never taken along.
        const lineage = await readLineage();
        if (lineage.source === 'none') {
          steps.push('lineage unavailable: subagent children could not be identified and were left in place');
        }
        const descendants = descendantsOf(lineage.childrenOf, id);
        // One directory listing for the whole cascade. An id the index cannot
        // cover (not a SAFE_ID name, hence skipped by listSessionDirs) falls
        // back to the per-call locate inside deleteOne.
        const locatedAll = await locateAll();

        // Children first, the acted-on session LAST: a failure part-way leaves
        // that row still present, so the action can be retried instead of
        // leaving a half-emptied subtree behind a row that vanished.
        const order = descendants.slice().reverse().concat([id]);
        const failed = [];
        const deleted = [];
        for (const target of order) {
          try {
            const pre = SAFE_ID.test(target) && locatedAll.has(target) ? locatedAll.get(target) : undefined;
            const outcome = await deleteOne(target, pre);
            for (const step of outcome.steps) steps.push(step);
            for (const item of outcome.failed) failed.push(item);
            deleted.push(target);
          } catch (error) {
            failed.push(target + ': ' + String(error && error.message ? error.message : error));
          }
        }
        if (failed.length > 0) {
          return {
            ok: false,
            error: 'some paths could not be removed: ' + failed.join(' | '),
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
        };
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error), steps: steps };
      }
    },
  };
}
