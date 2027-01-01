/**
 * host-core-check.mjs — cross-platform behaviour check for `lib/host-core.js`.
 *
 * Builds a synthetic DSH home in the OS temp directory with the real on-disk
 * layout, then drives the three endpoints through the very same
 * `createHandlers()` the host half uses. No shell, no PowerShell, no browser.
 *
 * Why this exists: the first revision of this plugin emitted PowerShell text
 * and ran it through `ctx.shell`. That works only on Windows, because the seam
 * is `pwsh -Command` on win32 and `bash -c` everywhere else — so on macOS and
 * Linux every call failed with `bash: =: command not found`. This script fails
 * loudly if that class of bug ever returns, and it runs on all three platforms.
 *
 * Usage:
 *   node tools/host-core-check.mjs
 *
 * Exits 0 when every assertion holds, 1 otherwise.
 */
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  chmodSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createHandlers, createBoundedCache, CACHE_LIMITS } from '../lib/host-core.js';
import { scanLogFile, scanLogFiles, shouldUseWorkers, WORKER_MIN_TOTAL_BYTES } from '../lib/log-scan.js';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'lib', 'host-core.js'), 'utf8');
// Comments explain the old bug and therefore NAME it; strip them so this check
// tests the executable code, not the prose that documents the regression.
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log('  ok   ' + label);
    return;
  }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

/**
 * A workspace-registry double with the surface host-core actually reads.
 * `pinned` is optional: omitting it models a runtime older than DSH `0.1.7`,
 * which has no pin set at all, so the same double covers both versions.
 */
function fakeRegistry(archived, workspaces, pinned) {
  const list = workspaces.map((entry) => ({
    title: entry.title,
    sessionIds: entry.sessionIds.slice(),
    async detachSession(id) {
      const at = this.sessionIds.indexOf(id);
      if (at !== -1) this.sessionIds.splice(at, 1);
    },
  }));
  const reg = {
    archivedSessionIds: archived.slice(),
    list() {
      return list;
    },
    async unarchiveSession(id) {
      const at = this.archivedSessionIds.indexOf(id);
      if (at !== -1) this.archivedSessionIds.splice(at, 1);
    },
  };
  if (pinned !== undefined) {
    reg.pinnedSessionIds = pinned.slice();
    reg.unpinSession = async function (id) {
      const at = this.pinnedSessionIds.indexOf(id);
      if (at !== -1) this.pinnedSessionIds.splice(at, 1);
    };
  }
  return reg;
}

/**
 * A storage-domain double exposing the one path host-core uses: the
 * `session_projcache` domain's `sessions` table. `delete` evicts the record and
 * reports whether one was there, like `KvTable.delete`.
 */
function fakeStorageDomain(records) {
  const table = {
    delete(key) {
      if (!records.has(key)) return Promise.resolve(false);
      records.delete(key);
      return Promise.resolve(true);
    },
  };
  return {
    get(name) {
      if (name !== 'session_projcache') return undefined;
      return { table: (target) => (target === 'sessions' ? table : undefined) };
    },
  };
}

/**
 * A live-session store double.
 *
 * `opaque: true` models a runtime whose store exposes only `get` — the shape the
 * plugin must degrade to when the internal entry map cannot be reached.
 * Otherwise it also models the real store's `Map` of entries, each carrying the
 * detach closure `enter()` hands to a session's owner, so the forget path can be
 * exercised. `detachless: true` keeps the map but drops that closure, modelling a
 * runtime whose entry shape changed.
 */
function fakeSessionStore(liveIds, options) {
  const settings = options ?? {};
  const entries = new Map();
  const detached = [];
  for (const id of liveIds) {
    const entry = { id: id };
    if (settings.detachless !== true) {
      entry.detach = function () {
        if (!entries.has(id)) return;
        entries.delete(id);
        detached.push(id);
        // Models the platform's `session/disposed` side effects: disposing a live
        // session writes again (the projection checkpoint) instead of staying put.
        if (typeof settings.onDetach === 'function') settings.onDetach(id);
      };
    }
    entries.set(id, entry);
  }
  const double = {
    detached: detached,
    get: function (id) {
      if (settings.opaque === true) return { id: id };
      return entries.has(id) ? entries.get(id) : undefined;
    },
  };
  if (settings.opaque !== true) double.store = entries;
  return double;
}

const home = mkdtempSync(join(tmpdir(), 'asdel-check-'));
const PROJECT = '--Users-someone-project--';
const LIVE = 'session-11111111-1111-4111-8111-111111111111';
const ARCHIVED = 'session-22222222-2222-4222-8222-222222222222';
const ORPHAN = 'session-33333333-3333-4333-8333-333333333333';
const PARENT = 'session-55555555-5555-4555-8555-555555555555';
const CHILD_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const CHILD_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const LIVE_CHILD = 'cccccccc-0000-4000-8000-00000000000c';
const FORK = 'session-77777777-7777-4777-8777-777777777777';

/**
 * The first line of a session log: a real header record, which is what the
 * lineage reader parses. `extra` carries `origin` / `parentSession`, the two
 * fields the subagent rules turn on.
 */
function headerLine(id, extra) {
  // Match the physical v4 header line DSH writes: a bare top-level record with
  // type/delegationDepth, not the historical wrapped shape the old reader also
  // accepted. Native list/deleteSession only recognises this real shape.
  const header = {
    type: 'session',
    version: 4,
    id: id,
    createdAt: 0,
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  };
  return JSON.stringify(header) + '\n';
}

/** Exact on-disk size `plant()` produces for one session. */
function plantedBytes(id, filler, extra) {
  return Buffer.byteLength(headerLine(id, extra)) + filler + 16;
}

/** Write a fixture file with an mtime older than the cleanup grace period. */
function writeAgedFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  const aged = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  utimesSync(path, aged, aged);
}

function plant(id, bytes, extra) {
  const dir = join(home, 'sessions', PROJECT, id);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  if (extra === 'corrupt') {
    // The directory exists, so the session exists, but its log cannot be read.
    writeFileSync(join(dir, 'session.v4.jsonl'), 'this is not json\n');
  } else {
    writeFileSync(join(dir, 'session.v4.jsonl'), headerLine(id, extra) + 'x'.repeat(bytes));
  }
  writeFileSync(join(dir, 'sub', 'blob.bin'), 'y'.repeat(16));
  writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', id + '.json'), '{}');
  return dir;
}

console.log('host-core-check on ' + process.platform + ' (path separator ' + JSON.stringify(sep) + ')');

try {
  mkdirSync(join(home, 'sessions', PROJECT), { recursive: true });
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });

  const liveDir = plant(LIVE, 1000);
  const archivedDir = plant(ARCHIVED, 2000);
  const orphanDir = plant(ORPHAN, 33);
  // Lineage fixtures: a subagent subtree whose parent is itself an orphan, a
  // subagent of a HEALTHY session (must never be offered), and an ordinary fork
  // that kept a parentSession but carries no `origin` (must never be cascaded).
  const parentDir = plant(PARENT, 50);
  const childADir = plant(CHILD_A, 20, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
  const childBDir = plant(CHILD_B, 20, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
  const liveChildDir = plant(LIVE_CHILD, 20, { origin: 'subagent', parentSession: LIVE, delegationDepth: 1 });
  const forkDir = plant(FORK, 40, { parentSession: ORPHAN });
  writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', ORPHAN + '.json.tmp'), '{}');

  const registry = fakeRegistry([ARCHIVED], [
    { title: 'alpha', sessionIds: [LIVE] },
    { title: 'beta', sessionIds: [ARCHIVED] },
  ]);

  let removedAnnouncements = [];
  // The projection cache is write-behind: its record lives in the domain's
  // in-memory table and the file is only the durable image. Seed the record so
  // the delete has to evict it through the domain rather than the file.
  const projectionRecords = new Map([[ARCHIVED, { checkpoint: 'seeded' }]]);
  const projectionDomain = fakeStorageDomain(projectionRecords);
  const liveStore = fakeSessionStore([ARCHIVED]);
  const handlers = createHandlers(
    {
      get: (name) => {
        if (name === 'workspaceRegistry') return registry;
        if (name === 'storageDomain') return projectionDomain;
        if (name === 'sessions') return liveStore;
        return undefined;
      },
    },
    { dshHome: home, emitRemoved: (id) => removedAnnouncements.push(id) },
  );

  // --- source hygiene: the PowerShell transport must not come back ---------
  console.log('\nsource hygiene');
  check('no PowerShell invocation left in host-core.js', !/Get-ChildItem|Remove-Item|ConvertTo-Json|pwsh/i.test(code));
  check('no hardcoded backslash path joiner left', !/'\\\\\\\\'/.test(code) && !/\+ '\\\\\\\\' \+/.test(code));
  check('no shell dependency left in host-core.js', !/ctx\.get\('shell'\)/.test(code));

  // --- bounded reference caches --------------------------------------------
  console.log('\nbounded reference caches');
  const bounded = createBoundedCache({ maxEntries: 2, maxHashes: 5 });
  bounded.set('a', { hashes: ['1', '2'], spillHashes: ['s1'] });
  bounded.set('b', { hashes: ['3'] });
  check(
    'bounded cache honours entry and hash budgets',
    bounded.size() === 2 && bounded.hashCount() === 4
      && bounded.get('a') !== undefined && bounded.get('b') !== undefined,
    JSON.stringify({ size: bounded.size(), hashes: bounded.hashCount() }),
  );
  bounded.get('a');
  bounded.set('c', { hashes: ['4', '5'] });
  check(
    'bounded cache evicts the least recently used entry and its hashes',
    bounded.size() === 2 && bounded.hashCount() === 5
      && bounded.get('a') !== undefined && bounded.get('b') === undefined && bounded.get('c') !== undefined,
    JSON.stringify({ size: bounded.size(), hashes: bounded.hashCount() }),
  );
  bounded.set('huge', { hashes: ['1', '2', '3', '4', '5', '6'] });
  check(
    'an entry larger than the hash budget evicts itself',
    bounded.size() === 0 && bounded.hashCount() === 0,
    JSON.stringify({ size: bounded.size(), hashes: bounded.hashCount() }),
  );
  const pruned = createBoundedCache(CACHE_LIMITS);
  pruned.set('keep', { hashes: ['1'] });
  pruned.set('drop', { hashes: ['2', '3'], spillHashes: ['s'] });
  pruned.prune(new Set(['keep']));
  check(
    'prune releases stale entries and keeps the requested keys',
    pruned.size() === 1 && pruned.hashCount() === 1
      && pruned.get('keep') !== undefined && pruned.get('drop') === undefined,
    JSON.stringify({ size: pruned.size(), hashes: pruned.hashCount() }),
  );
  check('cache limits are finite and exported', CACHE_LIMITS.maxEntries > 0 && CACHE_LIMITS.maxHashes > 0);

  // --- inspect -------------------------------------------------------------
  console.log('\ninspect');
  const inspected = await handlers.inspect({ sessionId: ARCHIVED });
  check('reports the planted data dir', inspected.dirs === 1, JSON.stringify(inspected));
  check('reports the planted cache record', inspected.cache === 1, JSON.stringify(inspected));
  check('reports the archive flag', inspected.archived === true);
  check('reports the owning workspace title', inspected.owners.join(',') === 'beta');
  const literalId = await handlers.inspect({ sessionId: '../etc' });
  check(
    'treats path-like session ids literally without escaping the home',
    literalId.ok === true && literalId.dirs === 0 && literalId.cache === 0,
    JSON.stringify(literalId),
  );
  check('rejects an empty session id', await handlers.inspect({ sessionId: '' }).then(() => false, () => true));

  // --- orphans -------------------------------------------------------------
  console.log('\norphans');
  const found = await handlers.orphans();
  check('scans every session directory', found.scanned === 8, 'scanned=' + found.scanned);
  check('hides an archived session from the orphan list', found.orphans.every((o) => o.id !== ARCHIVED));
  check('hides a workspace-accounted session', found.orphans.every((o) => o.id !== LIVE));
  check('finds the untracked session', found.orphans.some((o) => o.id === ORPHAN), JSON.stringify(found.orphans));
  const orphan = found.orphans.find((o) => o.id === ORPHAN);
  check('sizes the tree recursively', orphan !== undefined && orphan.bytes === plantedBytes(ORPHAN, 33), 'bytes=' + (orphan && orphan.bytes));
  check(
    'reports the newest file mtime for an orphan',
    orphan !== undefined && typeof orphan.mtimeMs === 'number' && orphan.mtimeMs > 0,
    'mtimeMs=' + (orphan && orphan.mtimeMs),
  );
  check('reads lineage from the session logs', found.lineage === 'disk', 'lineage=' + found.lineage);

  // --- subagent lineage: a live session's children are never offered --------
  // Before this rule the orphan list matched every subagent in the home, because
  // a subagent is never workspace-accounted and never archived. Deleting them
  // tore the children out of healthy sessions.
  console.log('\nsubagent lineage');
  const orphanIds = found.orphans.map((o) => o.id);
  check('never offers a subagent child of a healthy session', orphanIds.indexOf(LIVE_CHILD) === -1, JSON.stringify(orphanIds));
  check(
    'never offers a child while its parent is still listed',
    orphanIds.indexOf(CHILD_A) === -1 && orphanIds.indexOf(CHILD_B) === -1,
    JSON.stringify(orphanIds),
  );
  check('reports how many children it withheld', found.withheld === 3, 'withheld=' + found.withheld);
  check('offers the parentless family head', orphanIds.indexOf(PARENT) !== -1, JSON.stringify(orphanIds));
  check('offers an ordinary fork as a session of its own', orphanIds.indexOf(FORK) !== -1, JSON.stringify(orphanIds));
  const parentRow = found.orphans.find((o) => o.id === PARENT);
  check('counts the subagent subtree behind a row', parentRow !== undefined && parentRow.subagents === 2, JSON.stringify(parentRow));
  check('does not mark a whole family head as detached', parentRow !== undefined && parentRow.detachedSubagent === false);

  // --- delete: a normal archived session ----------------------------------
  console.log('\ndelete (archived session)');
  const archivedDelete = await handlers.delete({ sessionId: ARCHIVED });
  check('reports success', archivedDelete.ok === true, JSON.stringify(archivedDelete));
  check('announces api-session/removed exactly once', removedAnnouncements.join(',') === ARCHIVED);
  check('removes the data directory', !existsSync(archivedDir));
  check('removes the projcache record', !existsSync(join(home, 'storages', 'session_projcache', 'sessions', ARCHIVED + '.json')));
  check('drops the archive entry', registry.archivedSessionIds.indexOf(ARCHIVED) === -1);
  check('detaches from workspace accounting', registry.list().every((w) => w.sessionIds.indexOf(ARCHIVED) === -1));

  // --- projection cache: evicted through its domain, not by deleting the file
  // Deleting only the file used to leave the in-memory record, so the next
  // write-back recreated it and the deletion came undone.
  console.log('\nprojection record (write-behind cache)');
  check('evicts the record through the storage domain', projectionRecords.has(ARCHIVED) === false);
  check(
    'reports the eviction step',
    archivedDelete.steps.some((s) => String(s).indexOf('storageDomain') !== -1),
    JSON.stringify(archivedDelete.steps),
  );
  // --- live store: a deleted session must stop being listed on refresh ------
  // A restart used to be the only thing that cleared it: the store started empty
  // and `listSessions()` merges the store into the persisted listing. The delete
  // now asks the store to forget the entry, which is the same teardown.
  console.log('\nlive store forget');
  check('asks the live store to forget the deleted session', liveStore.detached.indexOf(ARCHIVED) !== -1, JSON.stringify(liveStore.detached));
  check('reports the store forget step', archivedDelete.steps.some((s) => String(s).indexOf('live session store') !== -1), JSON.stringify(archivedDelete.steps));
  check('reports the session as no longer live after the forget', archivedDelete.live === false, JSON.stringify(archivedDelete));

  // --- disposal write-back sweep -------------------------------------------
  // DSH 0.3.0 writes AGAIN while a session is disposed: on `session/disposed`
  // the projection cache re-puts its checkpoint (`flushSoft` -> `write` ->
  // `table.put`, with no dirty check) and the JSONL provider closes its writer,
  // which drains one final time. A delete that forgets the session AFTER clearing
  // its files therefore gets its work undone for any session that was live. The
  // delete must sweep the residue it just caused.
  console.log('\ndisposal write-back sweep');
  const RESIDUE = 'session-44444444-4444-4444-8444-444444444444';
  const residueDir = plant(RESIDUE, 16);
  const residueCache = join(home, 'storages', 'session_projcache', 'sessions', RESIDUE + '.json');
  check('the fixture starts with a cache record', existsSync(residueCache));
  const rewriter = fakeSessionStore([RESIDUE], {
    onDetach: function (id) {
      // Exactly what the platform's detached-session handler does to the cache.
      writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', id + '.json'), '{"checkpoint":"rewritten"}');
    },
  });
  const residueHandlers = createHandlers(
    { get: (name) => (name === 'sessions' ? rewriter : undefined) },
    { dshHome: home, emitRemoved: () => {} },
  );
  const residueResult = await residueHandlers.delete({ sessionId: RESIDUE });
  check('the delete reports success', residueResult.ok === true, JSON.stringify(residueResult));
  check('the data directory is gone', !existsSync(residueDir));
  check('the re-created projcache record is swept away', !existsSync(residueCache), 'residue left at ' + residueCache);
  check(
    'the sweep is reported in the steps',
    residueResult.steps.some((s) => String(s).indexOf('recreated by session disposal') !== -1),
    JSON.stringify(residueResult.steps),
  );

  // --- a throwing announcement must not abort the delete -------------------
  // Cordis 0.3 aggregates listener failures of `ctx.emit` into an AggregateError
  // thrown at the caller. The `api-session/removed` announcement is one step of
  // a delete, not the delete itself: a third-party listener throwing must not
  // leave the session half-deleted or hide the rest of the work.
  console.log('\nannouncement failure isolation');
  const UNLUCKY = 'session-66666666-6666-4666-8666-666666666666';
  const unroulyDir = plant(UNLUCKY, 16);
  const throwingHandlers = createHandlers(
    { get: () => undefined },
    {
      dshHome: home,
      emitRemoved: () => {
        throw new AggregateError([new Error('listener blew up')], 'one or more listeners of event "api-session/removed" failed');
      },
    },
  );
  const announceResult = await throwingHandlers.delete({ sessionId: UNLUCKY });
  check('a throwing announcement does not fail the delete', announceResult.ok === true, JSON.stringify(announceResult));
  check('the data directory is still removed', !existsSync(unroulyDir));
  check(
    'the step log records the failed announcement',
    Array.isArray(announceResult.steps) && announceResult.steps.some((s) => String(s).indexOf('announcement failed') !== -1),
    JSON.stringify(announceResult.steps),
  );

  // --- the exact orphan rule -------------------------------------------------
  // A child is an orphan ONLY when its parent session is gone. A parent that
  // still exists — even one whose log cannot be parsed — keeps its children out
  // of the destructive list.
  console.log('\norphan rule (parent present vs parent gone)');
  const RULE_PARENT = 'session-aaaa1111-1111-4111-8111-111111111111';
  const RULE_CHILD = 'aaaa1111-1111-4111-8111-1111111111c1';
  const GONE_PARENT = 'session-bbbb2222-2222-4222-8222-222222222222';
  const GONE_CHILD = 'bbbb2222-2222-4222-8222-2222222222c1';
  const BROKEN_PARENT = 'session-cccc3333-3333-4333-8333-333333333333';
  const BROKEN_CHILD = 'cccc3333-3333-4333-8333-3333333333c1';

  plant(RULE_PARENT, 10);
  plant(RULE_CHILD, 10, { origin: 'subagent', parentSession: RULE_PARENT, delegationDepth: 1 });
  // A parent that was deleted: its directory is gone, the child remains.
  const goneParentDir = plant(GONE_PARENT, 10);
  plant(GONE_CHILD, 10, { origin: 'subagent', parentSession: GONE_PARENT, delegationDepth: 1 });
  rmSync(goneParentDir, { recursive: true, force: true });
  // A parent whose log is unreadable: the session still EXISTS, so its child
  // must stay out of the list. Judging existence by parsed headers instead of
  // by directories put this child on the list.
  plant(BROKEN_PARENT, 10, 'corrupt');
  plant(BROKEN_CHILD, 10, { origin: 'subagent', parentSession: BROKEN_PARENT, delegationDepth: 1 });

  const ruled = await handlers.orphans();
  const ruledIds = ruled.orphans.map((o) => o.id);
  check('a child whose parent still exists is NOT an orphan', ruledIds.indexOf(RULE_CHILD) === -1, JSON.stringify(ruledIds));
  check('a child whose parent was deleted IS an orphan', ruledIds.indexOf(GONE_CHILD) !== -1, JSON.stringify(ruledIds));
  check(
    'a child of an unreadable-but-present parent is NOT an orphan',
    ruledIds.indexOf(BROKEN_CHILD) === -1,
    JSON.stringify(ruledIds),
  );
  const goneRow = ruled.orphans.find((o) => o.id === GONE_CHILD);
  check('a parentless child is labelled as such', goneRow !== undefined && goneRow.detachedSubagent === true, JSON.stringify(goneRow));

  // --- delete cascades into the subagent subtree ---------------------------
  // One delete used to remove only the session the user pointed at, leaving its
  // children behind as parentless logs that the next scan then offered again.
  console.log('\ndelete (cascades to subagent children)');
  const cascade = await handlers.delete({ sessionId: PARENT });
  check('reports success', cascade.ok === true, JSON.stringify(cascade));
  check('reports how many children went with it', cascade.subagents === 2, JSON.stringify(cascade));
  check('removes the parent', !existsSync(parentDir));
  check('removes child A', !existsSync(childADir));
  check('removes child B', !existsSync(childBDir));
  check('leaves an unrelated live session child alone', existsSync(liveChildDir));
  check(
    'announces every removed id to the session list',
    removedAnnouncements.indexOf(PARENT) !== -1
      && removedAnnouncements.indexOf(CHILD_A) !== -1
      && removedAnnouncements.indexOf(CHILD_B) !== -1,
    JSON.stringify(removedAnnouncements),
  );

  // --- pin set: DSH 0.1.7's second registry-global id set -----------------
  // Same double, now carrying a pin set. An id must not survive in EITHER set.
  // ARCHIVED is already deleted above, so re-deleting it here touches no other
  // test; ORPHAN is left intact for the orphan case below.
  console.log('\npin set (DSH 0.1.7)');
  const pinnedRegistry = fakeRegistry([], [], [ARCHIVED, ORPHAN]);
  const pinnedHandlers = createHandlers(
    { get: (name) => (name === 'workspaceRegistry' ? pinnedRegistry : undefined) },
    { dshHome: home, emitRemoved: () => {} },
  );
  const pinnedDelete = await pinnedHandlers.delete({ sessionId: ARCHIVED });
  const pinnedSteps = Array.isArray(pinnedDelete.steps) ? pinnedDelete.steps : [];
  check('unpins the deleted session', pinnedRegistry.pinnedSessionIds.indexOf(ARCHIVED) === -1, JSON.stringify(pinnedRegistry.pinnedSessionIds));
  check('leaves an unrelated pin alone', pinnedRegistry.pinnedSessionIds.indexOf(ORPHAN) !== -1);
  check('reports the unpin step', pinnedSteps.some((s) => String(s).indexOf('pinnedSessionIds') !== -1), JSON.stringify(pinnedDelete));

  // A runtime older than 0.1.7 has no pin set at all: the delete must still
  // work rather than throwing on the missing property.
  console.log('\npin set absent (pre-0.1.7 runtime)');
  const legacyRegistry = fakeRegistry([ARCHIVED], []);
  const legacyHandlers = createHandlers(
    { get: (name) => (name === 'workspaceRegistry' ? legacyRegistry : undefined) },
    { dshHome: home, emitRemoved: () => {} },
  );
  const legacyDelete = await legacyHandlers.delete({ sessionId: ARCHIVED });
  const legacySteps = Array.isArray(legacyDelete.steps) ? legacyDelete.steps : [];
  check('deletes without a pin set present', legacyDelete.ok === true, JSON.stringify(legacyDelete));
  check('drops the archive entry without a pin set', legacyRegistry.archivedSessionIds.indexOf(ARCHIVED) === -1);
  check('reports no unpin step', !legacySteps.some((s) => String(s).indexOf('pinnedSessionIds') !== -1));

  // --- degradation: no storage domain and no live store -------------------
  // A cached record is a cache, not truth, so failing to evict it must not fail
  // the delete; and a composition without a live store must read as "not live"
  // rather than throwing.
  console.log('\ndegradation (no storageDomain / no sessions service)');
  const bareRegistry = fakeRegistry([ARCHIVED], []);
  const bareHandlers = createHandlers(
    { get: (name) => (name === 'workspaceRegistry' ? bareRegistry : undefined) },
    { dshHome: home, emitRemoved: () => {} },
  );
  const bareDelete = await bareHandlers.delete({ sessionId: ARCHIVED });
  const bareSteps = Array.isArray(bareDelete.steps) ? bareDelete.steps : [];
  check('deletes without a storage domain present', bareDelete.ok === true, JSON.stringify(bareDelete));
  check('reports not-live when no live store exists', bareDelete.live === false, JSON.stringify(bareDelete));
  check('reports no eviction step', !bareSteps.some((s) => String(s).indexOf('storageDomain') !== -1));

  // --- live store forget: the guards ---------------------------------------
  // The entry map and its detach closure are internals, so every refusal must be
  // reported as data and must leave the previous behaviour intact.
  console.log('\nlive store forget (guards)');
  const RUNNING = 'session-dddd4444-4444-4444-8444-444444444444';
  const runningDir = plant(RUNNING, 10);
  const runningCache = join(home, 'storages', 'session_projcache', 'sessions', RUNNING + '.json');
  const runningStore = fakeSessionStore([RUNNING]);
  const runningHandlers = createHandlers(
    {
      get: (name) => {
        if (name === 'sessions') return runningStore;
        if (name === 'agents') {
          return { get: (id) => (id === RUNNING ? { id: id, status: 'running' } : undefined) };
        }
        return undefined;
      },
    },
    { dshHome: home, emitRemoved: () => {} },
  );
  const runningDelete = await runningHandlers.delete({ sessionId: RUNNING });
  check(
    'refuses to delete a RUNNING session with a stable code',
    runningDelete.ok === false && runningDelete.code === 'session-running' && /running/i.test(String(runningDelete.error)),
    JSON.stringify(runningDelete),
  );
  check('leaves the running session files and cache intact', existsSync(runningDir) && existsSync(runningCache));
  check('never forgets a RUNNING session', runningStore.detached.length === 0, JSON.stringify(runningStore.detached));
  check('reports nothing deleted', Array.isArray(runningDelete.deleted) && runningDelete.deleted.length === 0, JSON.stringify(runningDelete));

  const ODD = 'session-eeee5555-5555-4555-8555-555555555555';
  plant(ODD, 10);
  const oddStore = fakeSessionStore([ODD], { detachless: true });
  const oddHandlers = createHandlers({ get: (name) => (name === 'sessions' ? oddStore : undefined) }, { dshHome: home, emitRemoved: () => {} });
  const oddDelete = await oddHandlers.delete({ sessionId: ODD });
  check('survives an entry without a detach closure', oddDelete.ok === true, JSON.stringify(oddDelete));
  check('reports the entry shape as unavailable', oddDelete.steps.some((s) => String(s).indexOf('unavailable') !== -1), JSON.stringify(oddDelete.steps));
  check('leaves such a session reported as live', oddDelete.live === true, JSON.stringify(oddDelete));

  const SEALED = 'session-ffff6666-6666-4666-8666-666666666666';
  plant(SEALED, 10);
  // A store that exposes only `get`: no entry map to reach into.
  const sealedStore = fakeSessionStore([SEALED], { opaque: true });
  const sealedHandlers = createHandlers({ get: (name) => (name === 'sessions' ? sealedStore : undefined) }, { dshHome: home, emitRemoved: () => {} });
  const sealedDelete = await sealedHandlers.delete({ sessionId: SEALED });
  check('degrades when the entry map is unreachable', sealedDelete.ok === true, JSON.stringify(sealedDelete));
  check('reports that case as not-live, not as an error', sealedDelete.steps.every((s) => String(s).indexOf('failed') === -1), JSON.stringify(sealedDelete.steps));
  check('keeps the old behaviour there: reported live until restart', sealedDelete.live === true, JSON.stringify(sealedDelete));

  // --- delete: an orphan, including its `.json.tmp` sibling ---------------
  console.log('\ndelete (orphan session)');
  const orphanDelete = await handlers.delete({ sessionId: ORPHAN });
  check('reports success', orphanDelete.ok === true, JSON.stringify(orphanDelete));
  check('removes the orphan data directory', !existsSync(orphanDir));
  check('removes the whole <id>.json* family', !existsSync(join(home, 'storages', 'session_projcache', 'sessions', ORPHAN + '.json.tmp')));
  // The fork names ORPHAN as its parent but carries no `origin`, so it is an
  // ordinary session: deleting what it was forked from must not delete it.
  check('leaves an ordinary fork of the deleted session intact', orphanDelete.subagents === 0 && existsSync(forkDir), JSON.stringify(orphanDelete));

  // --- a deleted session must never resurface as an orphan -----------------
  // The scan enumerates DIRECTORIES and every successful delete removes them, so
  // neither a plain delete nor a cascade can feed the orphan list. (A delete
  // whose file removal FAILED keeps its directory and is listed on purpose: that
  // is the retry path, and such a session is still live because the store forget
  // is skipped whenever the removal failed.)
  console.log('\ndeleted sessions do not resurface as orphans');
  const afterDeletes = await handlers.orphans();
  const leftoverIds = afterDeletes.orphans.map((o) => o.id);
  check('a deleted session is not reported as an orphan', leftoverIds.indexOf(ORPHAN) === -1, JSON.stringify(leftoverIds));
  check(
    'a cascaded family is not reported as orphans either',
    leftoverIds.indexOf(PARENT) === -1 && leftoverIds.indexOf(CHILD_A) === -1 && leftoverIds.indexOf(CHILD_B) === -1,
    JSON.stringify(leftoverIds),
  );
  check('the surviving fork is still listed there', leftoverIds.indexOf(FORK) !== -1, JSON.stringify(leftoverIds));

  // --- delete: an unknown id is a no-op, not an error ---------------------
  console.log('\ndelete (unknown id)');
  const missing = await handlers.delete({ sessionId: 'session-99999999-9999-4999-8999-999999999999' });
  check('succeeds without touching anything', missing.ok === true, JSON.stringify(missing));
  check('reports zero removed paths', /deleted 0 path\(s\)/.test(missing.steps.join(' | ')), missing.steps.join(' | '));

  // --- degradation rule: a scan survives what a delete must report --------
  // Read-only discovery skips an unreadable subtree; a mutation stays strict.
  console.log('\ndegradation rule');
  const DENIED = 'session-66666666-6666-4666-8666-666666666666';
  const deniedDir = plant(DENIED, 64);
  const locked = join(deniedDir, 'locked');
  mkdirSync(locked);
  writeFileSync(join(locked, 'unreadable.bin'), 'z'.repeat(4096));
  chmodSync(locked, 0o000);
  let trulyDenied = false;
  try {
    readdirSync(locked);
  } catch (error) {
    trulyDenied = true;
  }
  if (!trulyDenied) {
    console.log('  skip unreadable-subtree case — this platform/user still reads mode 000');
  } else {
    const scanWithDenied = await handlers.orphans();
    const deniedOrphan = scanWithDenied.orphans.find((o) => o.id === DENIED);
    check('the scan lists the session despite the locked subtree', deniedOrphan !== undefined);
    // plant() writes the header plus exactly 64 + 16 readable bytes; the locked
    // 4096 are skipped.
    check('the scan still counted the readable bytes', deniedOrphan !== undefined && deniedOrphan.bytes === plantedBytes(DENIED, 64), 'bytes=' + (deniedOrphan && deniedOrphan.bytes));
  }
  chmodSync(locked, 0o700);
  const deniedDelete = await handlers.delete({ sessionId: DENIED });
  check('the delete removes the locked subtree too', deniedDelete.ok === true && !existsSync(deniedDir), JSON.stringify(deniedDelete));

  // --- lineage from the live sessionPersistence service --------------------
  // Preferred over parsing logs: the service hands out headers, so this plugin
  // never has to understand the on-disk format.
  console.log('\nlineage from sessionPersistence');
  const svcHome = mkdtempSync(join(tmpdir(), 'asdel-svc-'));
  try {
    const SVC_PARENT = 'session-88888888-8888-4888-8888-888888888888';
    const SVC_CHILD = 'dddddddd-0000-4000-8000-00000000000d';
    for (const id of [SVC_PARENT, SVC_CHILD]) {
      mkdirSync(join(svcHome, 'sessions', PROJECT, id), { recursive: true });
    }
    const svcHandlers = createHandlers(
      {
        get: (name) => {
          if (name !== 'sessionPersistence') return undefined;
          return {
            list: async () => [
              { header: { id: SVC_PARENT } },
              { header: { id: SVC_CHILD, origin: 'subagent', parentSession: SVC_PARENT } },
            ],
          };
        },
      },
      { dshHome: svcHome },
    );
    const svcOrphans = await svcHandlers.orphans();
    check('reports the persistence source', svcOrphans.lineage === 'persistence', JSON.stringify(svcOrphans));
    check(
      'withholds the child of a listed parent',
      svcOrphans.orphans.length === 1 && svcOrphans.orphans[0].id === SVC_PARENT,
      JSON.stringify(svcOrphans.orphans),
    );

    // With no service AND no readable log there is no way to tell a child from
    // an orphan, so the scan must REFUSE: this list is destructive, and
    // "unknown lineage" must never degrade into "everything is a root".
    const blindHandlers = createHandlers({ get: () => undefined }, { dshHome: svcHome });
    const blind = await blindHandlers.orphans();
    check(
      'refuses to list when lineage is unknown with a stable code',
      blind.ok === false && blind.code === 'lineage-unavailable',
      JSON.stringify(blind),
    );
    check('explains the refusal', typeof blind.error === 'string' && blind.error.length > 0, JSON.stringify(blind));
  } finally {
    rmSync(svcHome, { recursive: true, force: true });
  }

  // --- containment: a symlinked session dir never deletes its target ------
  console.log('\ncontainment');
  const outside = mkdtempSync(join(tmpdir(), 'asdel-outside-'));
  const outsideFile = join(outside, 'keep.txt');
  writeFileSync(outsideFile, 'keep');
  const LINKED = 'session-44444444-4444-4444-8444-444444444444';
  const linkPath = join(home, 'sessions', PROJECT, LINKED);
  let symlinked = false;
  try {
    symlinkSync(outside, linkPath, 'junction');
    symlinked = true;
  } catch (error) {
    console.log('  skip symlink case — this platform refused to create the link: ' + error.code);
  }
  if (symlinked) {
    const linkedDelete = await handlers.delete({ sessionId: LINKED });
    check('the symlinked session entry is removed', linkedDelete.ok === true && !existsSync(linkPath), JSON.stringify(linkedDelete));
    check('the file the symlink pointed at survives', existsSync(outsideFile));
  }
  rmSync(outside, { recursive: true, force: true });

  // --- file cleanup (independent of session deletion) -----------------------
  console.log('\nfile cleanup');
  const cleanupHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-'));
  const cleanupTmp = mkdtempSync(join(tmpdir(), 'asdel-cleanup-tmp-'));
  try {
    const OLD = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const digestOf = (text) => createHash('sha256').update(text).digest('hex');
    const spillHashOf = (id) => createHash('sha256').update(id).digest('hex').slice(0, 12);
    const writeAt = (path, data, old) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      if (old) utimesSync(path, OLD, OLD);
    };
    const KEEP = 'session-10101010-1010-4010-8010-101010101010';
    const DEAD = 'session-20202020-2020-4020-8020-202020202020';
    const LIVE_ONLY = 'session-30303030-3030-4030-8030-303030303030';
    const keepDigest = digestOf('keep-image');
    const liveDigest = digestOf('live-image');
    const orphanDigest = digestOf('orphan-image');
    const freshDigest = digestOf('fresh-image');
    const fileDigest = digestOf('orphan-file');
    const v1 = join(cleanupHome, 'attachments', 'v1');

    // A compressed surviving log references keepDigest.
    const keepDir = join(cleanupHome, 'sessions', PROJECT, KEEP);
    mkdirSync(keepDir, { recursive: true });
    const keepLog = headerLine(KEEP, {})
      + JSON.stringify({ data: { message: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + keepDigest } }] } } }) + '\n';
    writeFileSync(join(keepDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(keepLog)));
    // Live session state references liveDigest even though no log mentions it.
    const liveSession = {
      id: LIVE_ONLY,
      snapshotEvents: () => [{ data: { attachment: { attachmentId: 'sha256:' + liveDigest } } }],
    };
    const cleanupSessions = {
      list: () => [liveSession],
      store: new Map([[LIVE_ONLY, { id: LIVE_ONLY, session: liveSession }]]),
    };
    const cleanupDomainRecords = new Map([[DEAD, { checkpoint: 'seed' }]]);
    const cleanupDomain = fakeStorageDomain(cleanupDomainRecords);
    // Assets: referenced old, unreferenced old, unreferenced fresh, file pair.
    const keepObject = join(v1, 'objects', keepDigest.slice(0, 2), keepDigest);
    const liveObject = join(v1, 'objects', liveDigest.slice(0, 2), liveDigest);
    const orphanObject = join(v1, 'objects', orphanDigest.slice(0, 2), orphanDigest);
    const freshObject = join(v1, 'objects', freshDigest.slice(0, 2), freshDigest);
    const fileObject = join(v1, 'file-objects', fileDigest.slice(0, 2), fileDigest);
    const fileAlias = join(v1, 'files', fileDigest.slice(0, 2), fileDigest, 'report.txt');
    writeAt(keepObject, 'keep-image', true);
    writeAt(liveObject, 'live-image', true);
    writeAt(orphanObject, 'orphan-image', true);
    writeAt(freshObject, 'fresh-image', false);
    writeAt(fileObject, 'file-content', true);
    writeAt(fileAlias, 'file-content', true);
    const stageOld = join(v1, 'tmp', 'old-upload');
    const stageFresh = join(v1, 'tmp', 'fresh-upload');
    writeAt(stageOld, 'old-tmp', true);
    writeAt(stageFresh, 'new-tmp', false);
    // Projection cache records: surviving and live ids stay; dead id is residue.
    const pcRoot = join(cleanupHome, 'storages', 'session_projcache', 'sessions');
    writeAt(join(pcRoot, KEEP + '.json'), '{}', true);
    writeAt(join(pcRoot, LIVE_ONLY + '.json'), '{}', true);
    writeAt(join(pcRoot, DEAD + '.json'), '{}', true);
    writeAt(join(pcRoot, DEAD + '.json.tmp'), '{}', true);
    // Spill roots: the same deleted id in two prior processes plus a configured root.
    const spillA = join(cleanupTmp, 'dsh-spill-AAAAAA');
    const spillB = join(cleanupTmp, 'dsh-spill-BBBBBB');
    const configuredSpill = join(cleanupTmp, 'custom-spill-root');
    const unrelatedRoot = join(cleanupTmp, 'other-root');
    writeAt(join(spillA, 'session-' + spillHashOf(KEEP), 'keep.txt'), 'keep-spill', true);
    writeAt(join(spillA, 'session-' + spillHashOf(LIVE_ONLY), 'live.txt'), 'live-spill', true);
    writeAt(join(spillA, 'session-' + spillHashOf(DEAD), 'dead-A'), 'dead-A', true);
    writeAt(join(spillB, 'session-' + spillHashOf(DEAD), 'dead-B'), 'dead-BB', true);
    writeAt(join(configuredSpill, 'session-' + spillHashOf(DEAD), 'dead-C'), 'dead-CCC', true);
    writeAt(join(unrelatedRoot, 'session-' + spillHashOf(DEAD), 'keep.txt'), 'not-ours', true);

    const cleanupGet = (name) => {
      if (name === 'sessions') return cleanupSessions;
      if (name === 'agents') return { list: () => [{ id: 'idle', status: 'idle' }] };
      if (name === 'storageDomain') return cleanupDomain;
      if (name === 'spillStore') return { root: configuredSpill };
      return undefined;
    };
    const cleanupHandlers = createHandlers(
      { get: cleanupGet },
      { dshHome: cleanupHome, tmpdir: cleanupTmp },
    );

    const spillScan = await cleanupHandlers.cleanupScan({ category: 'spill' });
    check('spill scan succeeds', spillScan.ok === true, JSON.stringify(spillScan));
    check(
      'spill scan only considers the active spillStore root',
      spillScan.count === 1 && spillScan.items[0].rootName === 'custom-spill-root',
      JSON.stringify(spillScan.items),
    );
    check(
      'spill scan keeps directories of existing disk and live sessions',
      spillScan.items.every((item) => item.name === 'session-' + spillHashOf(DEAD)),
      JSON.stringify(spillScan.items),
    );
    check('spill scan ignores unrelated temp roots', spillScan.items.every((item) => item.rootName !== 'other-root'), JSON.stringify(spillScan.items));
    check(
      'spill preview does not expose an absolute host path',
      spillScan.items.every((item) => item.root === undefined && item.key.indexOf(cleanupTmp) === -1),
      JSON.stringify(spillScan.items[0]),
    );

    const pcScan = await cleanupHandlers.cleanupScan({ category: 'projcache' });
    check('projection-cache scan finds only the dead id', pcScan.ok === true && pcScan.count === 1 && pcScan.items[0].id === DEAD, JSON.stringify(pcScan));
    check('projection-cache preview does not expose paths', pcScan.items[0].paths === undefined, JSON.stringify(pcScan.items[0]));

    const attScan = await cleanupHandlers.cleanupScan({ category: 'attachments' });
    check('attachment scan succeeds', attScan.ok === true, JSON.stringify(attScan));
    const attKeys = attScan.items.map((item) => item.key).sort();
    check(
      'attachment scan returns only unreferenced objects older than the grace period',
      attKeys.length === 2 && attKeys.indexOf(orphanDigest) !== -1 && attKeys.indexOf(fileDigest) !== -1,
      JSON.stringify(attKeys),
    );
    check('attachment scan spares log-referenced and live-referenced objects', attKeys.indexOf(keepDigest) === -1 && attKeys.indexOf(liveDigest) === -1);
    check('attachment scan spares unreferenced objects younger than 24 hours', attKeys.indexOf(freshDigest) === -1);
    const fileItem = attScan.items.find((item) => item.key === fileDigest);
    check('file attachments group file-objects and files aliases into one candidate', fileItem !== undefined && fileItem.files === 2, JSON.stringify(fileItem));

    const stageScan = await cleanupHandlers.cleanupScan({ category: 'staging' });
    check('staging scan returns only the expired leftover', stageScan.ok === true && stageScan.count === 1 && stageScan.items[0].name === 'old-upload', JSON.stringify(stageScan));

    const busyHandlers = createHandlers(
      {
        get: (name) => {
          if (name === 'agents') return { list: () => [{ id: KEEP, status: 'running' }] };
          return cleanupGet(name);
        },
      },
      { dshHome: cleanupHome, tmpdir: cleanupTmp },
    );
    const blockedScan = await busyHandlers.cleanupScan({ category: 'attachments' });
    check(
      'a running agent blocks attachment scanning with a data reason',
      blockedScan.ok === true && blockedScan.blocked === 'active-agents' && blockedScan.running === 1 && blockedScan.count === 0,
      JSON.stringify(blockedScan),
    );
    const blockedDelete = await busyHandlers.cleanupDelete({ categories: ['attachments'] });
    check('a running agent blocks attachment deletion', blockedDelete.ok === false && blockedDelete.blocked === 'active-agents', JSON.stringify(blockedDelete));
    check('blocked attachment deletion leaves every object in place', existsSync(orphanObject) && existsSync(fileAlias) && existsSync(fileObject));
    const busySpillScan = await busyHandlers.cleanupScan({ category: 'spill' });
    check(
      'the running-agent gate also blocks reference-safe spill scanning',
      busySpillScan.ok === true && busySpillScan.count === 0 && busySpillScan.blocked === 'active-agents' && busySpillScan.running === 1,
      JSON.stringify(busySpillScan),
    );

    check('invalid scan category is refused as data', (await cleanupHandlers.cleanupScan({ category: 'nope' })).ok === false);
    check('empty cleanup selection is refused', (await cleanupHandlers.cleanupDelete({ categories: [] })).ok === false);
    check('unknown cleanup category is refused', (await cleanupHandlers.cleanupDelete({ categories: ['nope'] })).ok === false);

    const cleaned = await cleanupHandlers.cleanupDelete({ categories: ['spill', 'projcache', 'attachments', 'staging'] });
    check('combined cleanup succeeds', cleaned.ok === true && cleaned.failed === 0, JSON.stringify(cleaned));
    check('combined cleanup reports deleted count and bytes', cleaned.deleted === 5 && cleaned.bytes > 0, JSON.stringify(cleaned));
    check(
      'each category reports its own deleted count',
      cleaned.results.spill.deleted === 1 && cleaned.results.projcache.deleted === 1
        && cleaned.results.attachments.deleted === 2 && cleaned.results.staging.deleted === 1,
      JSON.stringify(cleaned.results),
    );
    check('dead spill directory is gone from the owned root', !existsSync(join(configuredSpill, 'session-' + spillHashOf(DEAD))));
    check(
      'default or foreign spill roots without ownership proof are never touched',
      existsSync(join(spillA, 'session-' + spillHashOf(DEAD))) && existsSync(join(spillB, 'session-' + spillHashOf(DEAD))),
    );
    check('surviving session spill directories stay', existsSync(join(spillA, 'session-' + spillHashOf(KEEP), 'keep.txt')) && existsSync(join(spillA, 'session-' + spillHashOf(LIVE_ONLY), 'live.txt')));
    check('spill root directories themselves stay', existsSync(spillA) && existsSync(spillB) && existsSync(configuredSpill));
    check('an unrelated temp root is never touched', existsSync(join(unrelatedRoot, 'session-' + spillHashOf(DEAD), 'keep.txt')));
    check('dead projection-cache records are gone and surviving ones stay', !existsSync(join(pcRoot, DEAD + '.json')) && !existsSync(join(pcRoot, DEAD + '.json.tmp')) && existsSync(join(pcRoot, KEEP + '.json')) && existsSync(join(pcRoot, LIVE_ONLY + '.json')));
    check('the dead projection record is evicted through the live domain', cleanupDomainRecords.has(DEAD) === false);
    check('unreferenced old attachment objects and aliases are gone', !existsSync(orphanObject) && !existsSync(fileObject) && !existsSync(fileAlias));
    check('referenced, live-referenced and fresh objects stay', existsSync(keepObject) && existsSync(liveObject) && existsSync(freshObject));
    check('expired staging file is gone and fresh staging stays', !existsSync(stageOld) && existsSync(stageFresh));
    for (const category of ['spill', 'projcache', 'attachments', 'staging']) {
      const again = await cleanupHandlers.cleanupScan({ category: category });
      check('second scan is clean for ' + category, again.ok === true && again.count === 0, JSON.stringify(again));
    }

    // --- parallel log scanning plus per-log cache invalidation --------------
    console.log('\nfile cleanup (multi-log scan and cache)');
    const multiHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-multi-'));
    try {
      const refDigests = [];
      const multiLogs = [];
      for (let index = 0; index < 6; index += 1) {
        const id = 'session-88000000-0000-4000-8000-00000000000' + String(index);
        const dir = join(multiHome, 'sessions', PROJECT, id);
        mkdirSync(dir, { recursive: true });
        const refDigest = digestOf('multi-ref-' + index);
        refDigests.push(refDigest);
        writeAt(join(multiHome, 'attachments', 'v1', 'objects', refDigest.slice(0, 2), refDigest), 'ref', true);
        const text = headerLine(id, {})
          + JSON.stringify({ data: { attachment: { attachmentId: 'sha256:' + refDigest } } }) + '\n';
        const logPath = join(dir, 'session.v4.jsonl.zstd');
        writeFileSync(logPath, zstdCompressSync(Buffer.from(text)));
        multiLogs.push({ id: id, path: logPath, text: text });
      }
      const laterDigest = digestOf('multi-later-reference');
      const laterPath = join(multiHome, 'attachments', 'v1', 'objects', laterDigest.slice(0, 2), laterDigest);
      writeAt(laterPath, 'later', true);
      const multiHandlers = createHandlers({ get: () => undefined }, { dshHome: multiHome, tmpdir: cleanupTmp });
      const multiScan = await multiHandlers.cleanupScan({ category: 'attachments' });
      check(
        'multi-log scan uses the worker path and keeps every referenced digest',
        multiScan.ok === true && multiScan.count === 1 && multiScan.items[0].key === laterDigest,
        JSON.stringify(multiScan),
      );
      // Append a valid record that starts referencing the candidate. The log's
      // size/mtime/ctime change, so its cache entry must be rescanned.
      const updated = multiLogs[0].text
        + JSON.stringify({ data: { attachment: { attachmentId: 'sha256:' + laterDigest } } }) + '\n';
      writeFileSync(multiLogs[0].path, zstdCompressSync(Buffer.from(updated)));
      const afterChange = await multiHandlers.cleanupScan({ category: 'attachments' });
      check(
        'a changed log invalidates its cached references',
        afterChange.ok === true && afterChange.count === 0,
        JSON.stringify(afterChange),
      );
      // A brand-new session log is scanned while unchanged logs come from cache.
      const newId = 'session-88000000-0000-4000-8000-000000000099';
      const newDir = join(multiHome, 'sessions', PROJECT, newId);
      mkdirSync(newDir, { recursive: true });
      const spareDigest = digestOf('multi-spare-reference');
      const sparePath = join(multiHome, 'attachments', 'v1', 'objects', spareDigest.slice(0, 2), spareDigest);
      writeAt(sparePath, 'spare', true);
      writeFileSync(
        join(newDir, 'session.v4.jsonl'),
        headerLine(newId, {}) + JSON.stringify({ data: { attachment: { attachmentId: 'sha256:' + spareDigest } } }) + '\n',
      );
      const afterNew = await multiHandlers.cleanupScan({ category: 'attachments' });
      check(
        'a new log is scanned and its references are excluded',
        afterNew.ok === true && afterNew.count === 0,
        JSON.stringify(afterNew),
      );
    } finally {
      rmSync(multiHome, { recursive: true, force: true });
    }

    // --- fail-closed: an unreadable log blocks attachment cleanup -----------
    console.log('\nfile cleanup (fail closed)');
    const brokenHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-broken-'));
    try {
      const BROKEN = 'session-40404040-4040-4040-8040-404040404040';
      const bDir = join(brokenHome, 'sessions', PROJECT, BROKEN);
      mkdirSync(bDir, { recursive: true });
      writeFileSync(join(bDir, 'session.v4.jsonl.zstd'), Buffer.from('this is not a zstd frame'));
      const bDigest = digestOf('should-survive-broken-log');
      const bPath = join(brokenHome, 'attachments', 'v1', 'objects', bDigest.slice(0, 2), bDigest);
      writeAt(bPath, 'orphan', true);
      const brokenHandlers = createHandlers({ get: () => undefined }, { dshHome: brokenHome, tmpdir: cleanupTmp });
      const brokenScan = await brokenHandlers.cleanupScan({ category: 'attachments' });
      check('an unreadable compressed log refuses attachment scanning', brokenScan.ok === false && brokenScan.items === undefined, JSON.stringify(brokenScan));
      check('the refusal explains the unreadable log', typeof brokenScan.error === 'string' && brokenScan.error.length > 0, JSON.stringify(brokenScan));
      const brokenDelete = await brokenHandlers.cleanupDelete({ categories: ['attachments'] });
      check('attachment deletion refuses as well', brokenDelete.ok === false, JSON.stringify(brokenDelete));
      check('the object survives the refused cleanup', existsSync(bPath));
    } finally {
      rmSync(brokenHome, { recursive: true, force: true });
    }

    // --- delete re-checks references immediately before removing ------------
    console.log('\nfile cleanup (reference re-check)');
    const recheckHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-recheck-'));
    try {
      const HOLD = 'session-50505050-5050-4050-8050-505050505050';
      const LATE = 'session-60606060-6060-4060-8060-606060606060';
      const hDir = join(recheckHome, 'sessions', PROJECT, HOLD);
      mkdirSync(hDir, { recursive: true });
      writeFileSync(
        join(hDir, 'session.v4.jsonl'),
        headerLine(HOLD, {}) + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
      );
      const rDigest = digestOf('becomes-referenced');
      const rPath = join(recheckHome, 'attachments', 'v1', 'objects', rDigest.slice(0, 2), rDigest);
      writeAt(rPath, 'content', true);
      const recheckHandlers = createHandlers({ get: () => undefined }, { dshHome: recheckHome, tmpdir: cleanupTmp });
      const preview = await recheckHandlers.cleanupScan({ category: 'attachments' });
      check('the object is a candidate at scan time', preview.ok === true && preview.count === 1 && preview.items[0].key === rDigest, JSON.stringify(preview));
      // A surviving session starts referencing it after the preview.
      const lateDir = join(recheckHome, 'sessions', PROJECT, LATE);
      mkdirSync(lateDir, { recursive: true });
      writeFileSync(
        join(lateDir, 'session.v4.jsonl'),
        headerLine(LATE, {}) + JSON.stringify({ data: { attachment: { attachmentId: 'sha256:' + rDigest } } }) + '\n',
      );
      const recheck = await recheckHandlers.cleanupDelete({ categories: ['attachments'] });
      check('delete succeeds without touching the newly referenced object', recheck.ok === true && recheck.deleted === 0, JSON.stringify(recheck));
      check('the newly referenced object survives', existsSync(rPath));
    } finally {
      rmSync(recheckHome, { recursive: true, force: true });
    }

    // --- readable but unparseable JSONL also fails closed --------------------
    console.log('\nfile cleanup (invalid JSON log)');
    const badJsonHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-badjson-'));
    try {
      const BADJSON = 'session-70707070-7070-4070-8070-707070707070';
      const jDir = join(badJsonHome, 'sessions', PROJECT, BADJSON);
      mkdirSync(jDir, { recursive: true });
      writeFileSync(join(jDir, 'session.v4.jsonl'), headerLine(BADJSON, {}) + 'this is not json\n');
      const jDigest = digestOf('should-survive-bad-json-log');
      const jPath = join(badJsonHome, 'attachments', 'v1', 'objects', jDigest.slice(0, 2), jDigest);
      writeAt(jPath, 'orphan', true);
      const badJsonHandlers = createHandlers({ get: () => undefined }, { dshHome: badJsonHome, tmpdir: cleanupTmp });
      const badJsonScan = await badJsonHandlers.cleanupScan({ category: 'attachments' });
      check('an unparseable JSONL log refuses attachment scanning', badJsonScan.ok === false && /invalid JSON|no JSON/.test(String(badJsonScan.error)), JSON.stringify(badJsonScan));
      check('the object survives the unparseable-log refusal', existsSync(jPath));
    } finally {
      rmSync(badJsonHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(cleanupHome, { recursive: true, force: true });
    rmSync(cleanupTmp, { recursive: true, force: true });
  }

  // --- encoded/custom session ids -------------------------------------------
  console.log('\nencoded session ids');
  const encodedHome = mkdtempSync(join(tmpdir(), 'asdel-encoded-'));
  try {
    const customId = 'team:alpha~β';
    const encodeDir = (raw) => {
      if (raw === '.') return '~002E';
      if (raw === '..') return '~002E~002E';
      let out = '';
      for (let index = 0; index < raw.length; index += 1) {
        const code = raw.charCodeAt(index);
        const ch = raw[index];
        if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
        else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      }
      return out;
    };
    const encodedDir = join(encodedHome, 'sessions', PROJECT, encodeDir(customId));
    mkdirSync(encodedDir, { recursive: true });
    const encodedDigest = (text) => createHash('sha256').update(text).digest('hex');
    const refDigest = encodedDigest('encoded-ref');
    const encodedOrphan = encodedDigest('encoded-orphan');
    const encodedOld = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const writeEncodedAt = (path, data) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      utimesSync(path, encodedOld, encodedOld);
    };
    writeEncodedAt(join(encodedHome, 'attachments', 'v1', 'objects', refDigest.slice(0, 2), refDigest), 'ref');
    const encodedOrphanPath = join(encodedHome, 'attachments', 'v1', 'objects', encodedOrphan.slice(0, 2), encodedOrphan);
    writeEncodedAt(encodedOrphanPath, 'orphan');
    const encodedLog = headerLine(customId, {})
      + JSON.stringify({ data: { attachment: { attachmentId: 'sha256:' + refDigest } } }) + '\n';
    writeFileSync(join(encodedDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(encodedLog)));
    const encodedSpillRoot = join(encodedHome, 'active-spill');
    const encodedSpillHash = createHash('sha256').update(customId).digest('hex').slice(0, 12);
    writeEncodedAt(join(encodedSpillRoot, 'session-' + encodedSpillHash, 'out.txt'), 'live spill');
    const encodedHandlers = createHandlers(
      { get: (name) => (name === 'spillStore' ? { root: encodedSpillRoot } : undefined) },
      { dshHome: encodedHome },
    );
    const encodedInspect = await encodedHandlers.inspect({ sessionId: customId });
    check('inspect locates an encoded session directory', encodedInspect.ok === true && encodedInspect.dirs === 1, JSON.stringify(encodedInspect));
    const encodedOrphans = await encodedHandlers.orphans();
    check(
      'orphan scan reports the decoded logical id',
      encodedOrphans.ok === true && encodedOrphans.orphans.some((item) => item.id === customId),
      JSON.stringify(encodedOrphans),
    );
    const encodedAtt = await encodedHandlers.cleanupScan({ category: 'attachments' });
    check(
      'attachment cleanup scans an encoded session log',
      encodedAtt.ok === true && encodedAtt.count === 1 && encodedAtt.items[0].key === encodedOrphan,
      JSON.stringify(encodedAtt),
    );
    const encodedSpill = await encodedHandlers.cleanupScan({ category: 'spill' });
    check('spill cleanup hashes the decoded session id', encodedSpill.ok === true && encodedSpill.count === 0, JSON.stringify(encodedSpill));
    const encodedDelete = await encodedHandlers.delete({ sessionId: customId });
    check('delete removes an encoded session directory', encodedDelete.ok === true && !existsSync(encodedDir), JSON.stringify(encodedDelete));
  } finally {
    rmSync(encodedHome, { recursive: true, force: true });
  }

  // --- corrupt/missing child header is withheld, never a root ---------------
  console.log('\ncorrupt child lineage');
  const corruptChildHome = mkdtempSync(join(tmpdir(), 'asdel-corrupt-child-'));
  try {
    const PARENT = 'session-91000000-0000-4000-8000-000000000001';
    const CHILD = 'session-91000000-0000-4000-8000-000000000002';
    mkdirSync(join(corruptChildHome, 'sessions', PROJECT, PARENT), { recursive: true });
    writeFileSync(
      join(corruptChildHome, 'sessions', PROJECT, PARENT, 'session.v4.jsonl'),
      headerLine(PARENT, {}) + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
    );
    mkdirSync(join(corruptChildHome, 'sessions', PROJECT, CHILD), { recursive: true });
    writeFileSync(join(corruptChildHome, 'sessions', PROJECT, CHILD, 'session.v4.jsonl'), 'not valid json\n');
    const corruptChildHandlers = createHandlers({ get: () => undefined }, { dshHome: corruptChildHome });
    const corruptScan = await corruptChildHandlers.orphans();
    check(
      'a child with a corrupt/missing header is not offered as an orphan',
      corruptScan.ok === true && corruptScan.orphans.some((item) => item.id === PARENT)
        && !corruptScan.orphans.some((item) => item.id === CHILD) && corruptScan.withheld === 1,
      JSON.stringify(corruptScan),
    );
  } finally {
    rmSync(corruptChildHome, { recursive: true, force: true });
  }

  // --- failed cascade leaves indexes and ancestors untouched ----------------
  console.log('\nsession deletion consistency');
  const failureHome = mkdtempSync(join(tmpdir(), 'asdel-failure-'));
  try {
    const PARENT = 'session-92000000-0000-4000-8000-000000000001';
    const CHILD = 'session-92000000-0000-4000-8000-000000000002';
    const parentDir = join(failureHome, 'sessions', PROJECT, PARENT);
    const childDir = join(failureHome, 'sessions', PROJECT, CHILD);
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(parentDir, 'session.v4.jsonl'),
      headerLine(PARENT, {}) + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
    );
    writeFileSync(
      join(childDir, 'session.v4.jsonl'),
      headerLine(CHILD, { origin: 'subagent', parentSession: PARENT })
        + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
    );
    mkdirSync(join(failureHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    writeFileSync(join(failureHome, 'storages', 'session_projcache', 'sessions', PARENT + '.json'), '{}');
    writeFileSync(join(failureHome, 'storages', 'session_projcache', 'sessions', CHILD + '.json'), '{}');
    const failureRegistry = fakeRegistry([PARENT], [{ title: 'locked', sessionIds: [PARENT, CHILD] }]);
    const removed = [];
    const failingHandlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? failureRegistry : undefined) },
      {
        dshHome: failureHome,
        emitRemoved: (id) => removed.push(id),
        rm: async (target, options) => {
          if (String(target) === childDir) throw Object.assign(new Error('injected lock'), { code: 'EBUSY' });
          rmSync(target, { recursive: true, force: true, maxRetries: options && options.maxRetries, retryDelay: options && options.retryDelay });
        },
      },
    );
    const failedDelete = await failingHandlers.delete({ sessionId: PARENT });
    check('a failed child aborts the cascade', failedDelete.ok === false && /EBUSY|injected lock/.test(String(failedDelete.error)), JSON.stringify(failedDelete));
    check('nothing is counted as deleted on failure', Array.isArray(failedDelete.deleted) && failedDelete.deleted.length === 0, JSON.stringify(failedDelete));
    check('the parent and failed child files remain for retry', existsSync(parentDir) && existsSync(childDir));
    check('workspace, archive, pinned and announcements are untouched on failure',
      failureRegistry.archivedSessionIds.includes(PARENT)
        && failureRegistry.list()[0].sessionIds.includes(PARENT)
        && failureRegistry.list()[0].sessionIds.includes(CHILD)
        && removed.length === 0,
      JSON.stringify({ archived: failureRegistry.archivedSessionIds, sessions: failureRegistry.list()[0].sessionIds, removed }));
  } finally {
    rmSync(failureHome, { recursive: true, force: true });
  }

  // --- running descendant blocks the whole cascade before mutation ----------
  console.log('\nrunning descendant guard');
  const runningChildHome = mkdtempSync(join(tmpdir(), 'asdel-running-child-'));
  try {
    const PARENT = 'session-93000000-0000-4000-8000-000000000001';
    const CHILD = 'session-93000000-0000-4000-8000-000000000002';
    const parentDir = join(runningChildHome, 'sessions', PROJECT, PARENT);
    const childDir = join(runningChildHome, 'sessions', PROJECT, CHILD);
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(parentDir, 'session.v4.jsonl'),
      headerLine(PARENT, {}) + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
    );
    writeFileSync(
      join(childDir, 'session.v4.jsonl'),
      headerLine(CHILD, { origin: 'subagent', parentSession: PARENT })
        + JSON.stringify({ type: 'session/noop', data: {} }) + '\n',
    );
    const runningChildRegistry = fakeRegistry([PARENT], [{ title: 'running', sessionIds: [PARENT] }]);
    let announced = false;
    const runningChildHandlers = createHandlers(
      {
        get: (name) => {
          if (name === 'workspaceRegistry') return runningChildRegistry;
          if (name === 'agents') return { get: (id) => (id === CHILD ? { id: id, status: 'running' } : undefined) };
          return undefined;
        },
      },
      { dshHome: runningChildHome, emitRemoved: () => { announced = true; } },
    );
    const runningChildDelete = await runningChildHandlers.delete({ sessionId: PARENT });
    check('a running child blocks the parent cascade', runningChildDelete.ok === false && /running/i.test(String(runningChildDelete.error)), JSON.stringify(runningChildDelete));
    check('both parent and running child files remain', existsSync(parentDir) && existsSync(childDir));
    check('archive state and announcements remain untouched', runningChildRegistry.archivedSessionIds.includes(PARENT) && announced === false);
  } finally {
    rmSync(runningChildHome, { recursive: true, force: true });
  }

  // --- stream errors and unbounded log lines fail cleanly -------------------
  console.log('\nlog stream failures');
  const missingCompressed = join(tmpdir(), 'asdel-missing-' + Date.now() + '.zst');
  let missingThrew = false;
  try {
    await scanLogFile(missingCompressed, true);
  } catch (error) {
    missingThrew = true;
  }
  check('scanLogFile rejects a missing compressed log instead of crashing', missingThrew === true);
  const streamTmp = mkdtempSync(join(tmpdir(), 'asdel-stream-'));
  try {
    const validLog = join(streamTmp, 'valid.jsonl');
    writeFileSync(validLog, headerLine('session-94000000-0000-4000-8000-000000000001', {}) + '\n');
    let poolThrew = false;
    try {
      await scanLogFiles([{ file: missingCompressed, compressed: true }, { file: validLog, compressed: false }]);
    } catch (error) {
      poolThrew = true;
    }
    check('the worker-pool path rejects a missing compressed log without crashing', poolThrew === true);
    check(
      'small scans stay on the main thread',
      shouldUseWorkers([{ size: 128 * 1024 }, { size: 128 * 1024 }], 8) === false,
    );
    check(
      'large scans use the worker pool',
      WORKER_MIN_TOTAL_BYTES === 4 * 1024 * 1024
        && shouldUseWorkers([{ size: 2 * 1024 * 1024 }, { size: 2 * 1024 * 1024 }], 8) === true,
    );
    check('a single task never starts workers', shouldUseWorkers([{ size: 8 * 1024 * 1024 }], 8) === false);
    const previousSingle = process.env.DSH_ASDEL_SINGLE_THREAD;
    process.env.DSH_ASDEL_SINGLE_THREAD = '1';
    check(
      'the single-thread override disables workers',
      shouldUseWorkers([{ size: 8 * 1024 * 1024 }, { size: 8 * 1024 * 1024 }], 8) === false,
    );
    if (previousSingle === undefined) delete process.env.DSH_ASDEL_SINGLE_THREAD;
    else process.env.DSH_ASDEL_SINGLE_THREAD = previousSingle;
    const longLog = join(streamTmp, 'long.jsonl');
    writeFileSync(longLog, 'x'.repeat(32 * 1024 * 1024 + 32));
    let longThrew = false;
    try {
      await scanLogFile(longLog, false);
    } catch (error) {
      longThrew = /exceeds/.test(String(error.message));
    }
    check('a newline-free log over the line cap is refused', longThrew === true);
  } finally {
    rmSync(streamTmp, { recursive: true, force: true });
  }

  // --- projection-cache cleanup reports the bytes evicted by the domain -----
  console.log('\nprojection-cache cleanup accounting');
  const cacheBytesHome = mkdtempSync(join(tmpdir(), 'asdel-cachebytes-'));
  try {
    const DEAD = 'session-95000000-0000-4000-8000-000000000001';
    mkdirSync(join(cacheBytesHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    writeFileSync(join(cacheBytesHome, 'storages', 'session_projcache', 'sessions', DEAD + '.json'), '1234567890');
    const records = new Map([[DEAD, {}]]);
    const filePath = join(cacheBytesHome, 'storages', 'session_projcache', 'sessions', DEAD + '.json');
    const autoDeleteDomain = {
      get: (name) => (name === 'session_projcache'
        ? {
          table: (table) => (table === 'sessions'
            ? {
              delete(key) {
                if (key !== DEAD) return Promise.resolve(false);
                records.delete(key);
                rmSync(filePath, { force: true });
                return Promise.resolve(true);
              },
            }
            : undefined),
        }
        : undefined),
    };
    const cacheBytesHandlers = createHandlers(
      { get: (name) => (name === 'storageDomain' ? autoDeleteDomain : undefined) },
      { dshHome: cacheBytesHome },
    );
    const preview = await cacheBytesHandlers.cleanupScan({ category: 'projcache' });
    const removedBytes = await cacheBytesHandlers.cleanupDelete({ categories: ['projcache'] });
    check('preview reports the cache record size', preview.ok === true && preview.bytes === 10, JSON.stringify(preview));
    check(
      'deleting a record evicted with its file reports the preview bytes, not zero',
      removedBytes.ok === true && removedBytes.bytes === 10 && removedBytes.results.projcache.bytes === 10,
      JSON.stringify(removedBytes),
    );
    const DEAD_TWO = 'session-95000000-0000-4000-8000-000000000002';
    writeFileSync(join(cacheBytesHome, 'storages', 'session_projcache', 'sessions', DEAD_TWO + '.json'), '{}');
    const failingDomain = {
      get: (name) => (name === 'session_projcache'
        ? { table: () => ({ delete: async () => { throw new Error('domain write failed'); } }) }
        : undefined),
    };
    const failingHandlers = createHandlers(
      { get: (name) => (name === 'storageDomain' ? failingDomain : undefined) },
      { dshHome: cacheBytesHome },
    );
    const failedEviction = await failingHandlers.cleanupDelete({ categories: ['projcache'] });
    check(
      'a storage-domain eviction failure is reported instead of silently counted as success',
      failedEviction.ok === false && failedEviction.failed === 1 && failedEviction.deleted === 0
        && failedEviction.failures.some((item) => /eviction failed/.test(String(item.error))
          && item.code === 'cache-evict-failed'),
      JSON.stringify(failedEviction),
    );
    const BATCH_ONE = 'session-95000000-0000-4000-8000-000000000011';
    const BATCH_TWO = 'session-95000000-0000-4000-8000-000000000012';
    const pcDir = join(cacheBytesHome, 'storages', 'session_projcache', 'sessions');
    writeFileSync(join(pcDir, BATCH_ONE + '.json'), '12345');
    writeFileSync(join(pcDir, BATCH_TWO + '.json'), '1234567');
    const batchRecords = new Set([BATCH_ONE, BATCH_TWO]);
    let batchCalls = 0;
    let singleCalls = 0;
    const batchDomain = {
      get: (name) => (name === 'session_projcache'
        ? {
          table: (tableName) => (tableName === 'sessions'
            ? {
              keys() { return batchRecords.values(); },
              get(key) { return batchRecords.has(key) ? {} : undefined; },
              async deleteMany(keys) {
                batchCalls += 1;
                let removed = 0;
                for (const key of keys) {
                  if (!batchRecords.delete(key)) continue;
                  removed += 1;
                  rmSync(join(pcDir, key + '.json'), { force: true });
                }
                return removed;
              },
              async delete() {
                singleCalls += 1;
                return false;
              },
            }
            : undefined),
        }
        : undefined),
    };
    const batchHandlers = createHandlers(
      { get: (name) => (name === 'storageDomain' ? batchDomain : undefined) },
      { dshHome: cacheBytesHome },
    );
    const batchPreview = await batchHandlers.cleanupScan({ category: 'projcache' });
    const batchDelete = await batchHandlers.cleanupDelete({ categories: ['projcache'] });
    check(
      'projection-cache cleanup evicts several records in one batch when deleteMany is available',
      batchPreview.ok === true && batchPreview.count === 2
        && batchDelete.ok === true && batchDelete.deleted === 2 && batchDelete.bytes === 12
        && batchCalls === 1 && singleCalls === 0 && batchRecords.size === 0,
      JSON.stringify({ batchPreview, batchDelete, batchCalls, singleCalls, remaining: [...batchRecords] }),
    );
  } finally {
    rmSync(cacheBytesHome, { recursive: true, force: true });
  }

  // --- attachment root comes from the active LocalAttachmentStore ----------
  console.log('\nattachment root from service');
  const customRootHome = mkdtempSync(join(tmpdir(), 'asdel-custom-attach-root-'));
  try {
    const customAttachments = join(customRootHome, 'configured-attachments');
    const customDigest = createHash('sha256').update('custom-root-image').digest('hex');
    const customObject = join(customAttachments, 'objects', customDigest.slice(0, 2), customDigest);
    writeAgedFile(customObject, 'custom attachment object');
    const customRootHandlers = createHandlers(
      { get: (name) => (name === 'attachments' ? { root: customAttachments } : undefined) },
      { dshHome: customRootHome },
    );
    const customScan = await customRootHandlers.cleanupScan({ category: 'attachments' });
    check(
      'attachment scanning reads the active LocalAttachmentStore root',
      customScan.ok === true && customScan.count === 1 && customScan.items[0].key === customDigest,
      JSON.stringify(customScan),
    );
    const customDelete = await customRootHandlers.cleanupDelete({ categories: ['attachments'] });
    check(
      'attachment deletion removes the object under the active store root',
      customDelete.ok === true && customDelete.deleted === 1 && !existsSync(customObject),
      JSON.stringify(customDelete),
    );
  } finally {
    rmSync(customRootHome, { recursive: true, force: true });
  }

  // --- P0: native SessionPersistence.reserveDeletion -------------------------
  console.log('\nnative session deletion');
  const nativePlant = (root, id, extra) => {
    const dir = join(root, 'sessions', PROJECT, id);
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl'), headerLine(id, extra || {}) + 'payload\n');
    const cacheDir = join(root, 'storages', 'session_projcache', 'sessions');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, id + '.json'), '{"cached":true}');
    return dir;
  };
  const alreadyOwned = (id) => {
    const error = new Error('session "' + id + '" is already owned by an active write handle');
    error.name = 'SessionAlreadyOwnedError';
    return error;
  };

  // Success: parent + subagent child, direct workspace lookup, archive/pin.
  const nativeSuccessHome = mkdtempSync(join(tmpdir(), 'asdel-native-ok-'));
  try {
    const NATIVE_PARENT = 'session-96000000-0000-4000-8000-000000000001';
    const NATIVE_CHILD = 'session-96000000-0000-4000-8000-000000000002';
    const parentDir = nativePlant(nativeSuccessHome, NATIVE_PARENT);
    const childDir = nativePlant(nativeSuccessHome, NATIVE_CHILD, { origin: 'subagent', parentSession: NATIVE_PARENT });
    const directWorkspace = {
      title: 'direct workspace',
      sessionIds: [NATIVE_PARENT, NATIVE_CHILD],
      async detachSession(id) {
        const at = this.sessionIds.indexOf(id);
        if (at !== -1) this.sessionIds.splice(at, 1);
      },
    };
    const directRegistry = {
      archivedSessionIds: [NATIVE_PARENT],
      pinnedSessionIds: [NATIVE_PARENT],
      list() { return []; },
      resolveBySession(id) { return id === NATIVE_PARENT || id === NATIVE_CHILD ? directWorkspace : undefined; },
      async unarchiveSession(id) {
        const at = this.archivedSessionIds.indexOf(id);
        if (at !== -1) this.archivedSessionIds.splice(at, 1);
      },
      async unpinSession(id) {
        const at = this.pinnedSessionIds.indexOf(id);
        if (at !== -1) this.pinnedSessionIds.splice(at, 1);
      },
    };
    const nativeCalls = { reserve: [], delete: [], release: [] };
    const nativeAnnounced = [];
    const nativePersistenceOk = {
      async capabilities() { return { delete: true }; },
      async list() {
        return [
          { header: { id: NATIVE_PARENT } },
          { header: { id: NATIVE_CHILD, origin: 'subagent', parentSession: NATIVE_PARENT } },
        ];
      },
      async reserveDeletion(id) {
        nativeCalls.reserve.push(id);
        return {
          async delete() {
            nativeCalls.delete.push(id);
            rmSync(id === NATIVE_PARENT ? parentDir : childDir, { recursive: true, force: true });
          },
          async release() { nativeCalls.release.push(id); },
        };
      },
    };
    const nativeRecords = new Map([[NATIVE_PARENT, {}], [NATIVE_CHILD, {}]]);
    const nativeOkHandlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return nativePersistenceOk;
          if (name === 'workspaceRegistry') return directRegistry;
          if (name === 'storageDomain') return fakeStorageDomain(nativeRecords);
          return undefined;
        },
      },
      { dshHome: nativeSuccessHome, emitRemoved: (id) => nativeAnnounced.push(id) },
    );
    const nativeInspect = await nativeOkHandlers.inspect({ sessionId: NATIVE_PARENT });
    check(
      'workspace owners use resolveBySession on modern registries',
      nativeInspect.ok === true && nativeInspect.owners.length === 1 && nativeInspect.owners[0] === 'direct workspace',
      JSON.stringify(nativeInspect),
    );
    const nativeDeleted = await nativeOkHandlers.delete({ sessionId: NATIVE_PARENT });
    check('native deletion succeeds for the whole subagent cascade', nativeDeleted.ok === true && nativeDeleted.deleted.length === 2, JSON.stringify(nativeDeleted));
    check(
      'every target was removed through reserveDeletion',
      nativeCalls.delete.length === 2 && nativeCalls.delete[0] === NATIVE_CHILD && nativeCalls.delete[1] === NATIVE_PARENT
        && nativeDeleted.steps.filter((s) => String(s).includes('sessionPersistence.reserveDeletion')).length === 2,
      JSON.stringify({ calls: nativeCalls, steps: nativeDeleted.steps }),
    );
    check('native reservations are released', nativeCalls.release.length === 2, JSON.stringify(nativeCalls));
    check('native-deleted session directories and cache records are gone', !existsSync(parentDir) && !existsSync(childDir) && nativeRecords.size === 0);
    check(
      'native deletion still prunes workspace, archive, pin and announcement state',
      directWorkspace.sessionIds.length === 0 && directRegistry.archivedSessionIds.length === 0
        && directRegistry.pinnedSessionIds.length === 0 && nativeAnnounced.length === 2,
      JSON.stringify({ sessions: directWorkspace.sessionIds, archived: directRegistry.archivedSessionIds, pinned: directRegistry.pinnedSessionIds, announced: nativeAnnounced }),
    );
  } finally {
    rmSync(nativeSuccessHome, { recursive: true, force: true });
  }

  // Capability false (SQLite-like): refuse before any mutation.
  const nativeUnsupportedHome = mkdtempSync(join(tmpdir(), 'asdel-native-unsupported-'));
  try {
    const UNSUPPORTED = 'session-96000000-0000-4000-8000-000000000003';
    const dir = nativePlant(nativeUnsupportedHome, UNSUPPORTED);
    const reg = fakeRegistry([UNSUPPORTED], [{ title: 'keep', sessionIds: [UNSUPPORTED] }]);
    const calls = { reserve: 0 };
    const persistence = {
      async capabilities() { return { delete: false }; },
      async list() { return [{ header: { id: UNSUPPORTED } }]; },
      async reserveDeletion() { calls.reserve += 1; throw new Error('must not be called'); },
    };
    const announced = [];
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          return undefined;
        },
      },
      { dshHome: nativeUnsupportedHome, emitRemoved: (id) => announced.push(id) },
    );
    const outcome = await handlers.delete({ sessionId: UNSUPPORTED });
    check('a backend with capabilities.delete=false is refused', outcome.ok === false && /unsupported/i.test(String(outcome.error)), JSON.stringify(outcome));
    check(
      'unsupported deletion mutates no files or indexes',
      existsSync(dir) && existsSync(join(nativeUnsupportedHome, 'storages', 'session_projcache', 'sessions', UNSUPPORTED + '.json'))
        && reg.archivedSessionIds.includes(UNSUPPORTED) && reg.list()[0].sessionIds.includes(UNSUPPORTED)
        && calls.reserve === 0 && announced.length === 0,
      JSON.stringify({ calls, archived: reg.archivedSessionIds, announced }),
    );
  } finally {
    rmSync(nativeUnsupportedHome, { recursive: true, force: true });
  }

  // Cold session write-lock conflict: fail without touching data or indexes.
  const nativeLockedHome = mkdtempSync(join(tmpdir(), 'asdel-native-locked-'));
  try {
    const LOCKED = 'session-96000000-0000-4000-8000-000000000004';
    const dir = nativePlant(nativeLockedHome, LOCKED);
    const reg = fakeRegistry([LOCKED], [{ title: 'locked', sessionIds: [LOCKED] }]);
    const calls = { reserve: 0, delete: 0 };
    const persistence = {
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: LOCKED } }]; },
      async reserveDeletion(id) { calls.reserve += 1; throw alreadyOwned(id); },
    };
    const announced = [];
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          return undefined;
        },
      },
      { dshHome: nativeLockedHome, emitRemoved: (id) => announced.push(id) },
    );
    const outcome = await handlers.delete({ sessionId: LOCKED });
    check('a cross-process write lock refuses deletion', outcome.ok === false && /already owned|write handle/i.test(String(outcome.error)), JSON.stringify(outcome));
    check(
      'a lock refusal leaves files, cache, archive and workspace intact',
      existsSync(dir) && existsSync(join(nativeLockedHome, 'storages', 'session_projcache', 'sessions', LOCKED + '.json'))
        && reg.archivedSessionIds.includes(LOCKED) && reg.list()[0].sessionIds.includes(LOCKED)
        && calls.reserve === 1 && calls.delete === 0 && announced.length === 0,
      JSON.stringify({ calls, outcome, archived: reg.archivedSessionIds }),
    );
  } finally {
    rmSync(nativeLockedHome, { recursive: true, force: true });
  }

  // Live session: detach once, wait for the disposed writer to close, then reserve.
  const nativeLiveHome = mkdtempSync(join(tmpdir(), 'asdel-native-live-'));
  try {
    const LIVE_NATIVE = 'session-96000000-0000-4000-8000-000000000005';
    const dir = nativePlant(nativeLiveHome, LIVE_NATIVE);
    const cacheFile = join(nativeLiveHome, 'storages', 'session_projcache', 'sessions', LIVE_NATIVE + '.json');
    const reg = fakeRegistry([LIVE_NATIVE], [{ title: 'live', sessionIds: [LIVE_NATIVE] }]);
    let writerOpen = true;
    let live = true;
    const liveCalls = { reserve: 0, delete: 0 };
    const liveStore = fakeSessionStore([LIVE_NATIVE], {
      onDetach: () => {
        live = false;
        writerOpen = false;
        // Models the projection cache write on session/disposed.
        writeFileSync(cacheFile, '{"rewrittenOnDispose":true}');
      },
    });
    const persistence = {
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: LIVE_NATIVE } }]; },
      async reserveDeletion(id) {
        liveCalls.reserve += 1;
        if (writerOpen) throw alreadyOwned(id);
        return {
          async delete() {
            liveCalls.delete += 1;
            rmSync(dir, { recursive: true, force: true });
          },
          async release() {},
        };
      },
    };
    const records = new Map([[LIVE_NATIVE, {}]]);
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return liveStore;
          if (name === 'storageDomain') return fakeStorageDomain(records);
          return undefined;
        },
      },
      { dshHome: nativeLiveHome },
    );
    const outcome = await handlers.delete({ sessionId: LIVE_NATIVE });
    check('a live session is detached, retried and deleted through the native reservation', outcome.ok === true && liveCalls.reserve >= 2 && liveCalls.delete === 1, JSON.stringify({ outcome, liveCalls }));
    check('live native deletion records the writer-release detach step', outcome.steps.some((s) => String(s).includes('detached live session to release its persistence writer')), JSON.stringify(outcome.steps));
    check('the disposed session writer and recreated cache residue are gone', !existsSync(dir) && liveStore.detached.includes(LIVE_NATIVE) && live === false && !existsSync(cacheFile));
  } finally {
    rmSync(nativeLiveHome, { recursive: true, force: true });
  }

  // Native delete rejection: release the reservation, leave history/indexes.
  const nativeFailHome = mkdtempSync(join(tmpdir(), 'asdel-native-fail-'));
  try {
    const FAIL_NATIVE = 'session-96000000-0000-4000-8000-000000000006';
    const dir = nativePlant(nativeFailHome, FAIL_NATIVE);
    const reg = fakeRegistry([FAIL_NATIVE], [{ title: 'fail', sessionIds: [FAIL_NATIVE] }]);
    const calls = { delete: 0, release: 0 };
    const persistence = {
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: FAIL_NATIVE } }]; },
      async reserveDeletion() {
        return {
          async delete() { calls.delete += 1; throw new Error('native rename failed'); },
          async release() { calls.release += 1; },
        };
      },
    };
    const announced = [];
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          return undefined;
        },
      },
      { dshHome: nativeFailHome, emitRemoved: (id) => announced.push(id) },
    );
    const outcome = await handlers.delete({ sessionId: FAIL_NATIVE });
    check('a native delete error is reported', outcome.ok === false && /native session persistence deletion failed|native rename failed/i.test(String(outcome.error)), JSON.stringify(outcome));
    check('a failed native delete releases its reservation', calls.delete === 1 && calls.release === 1, JSON.stringify(calls));
    check(
      'a failed native delete leaves the directory and indexes for retry',
      existsSync(dir) && reg.archivedSessionIds.includes(FAIL_NATIVE) && reg.list()[0].sessionIds.includes(FAIL_NATIVE) && announced.length === 0,
      JSON.stringify({ archived: reg.archivedSessionIds, announced }),
    );
  } finally {
    rmSync(nativeFailHome, { recursive: true, force: true });
  }

  // Old runtime (list only, no capabilities/reserveDeletion): legacy fallback.
  const legacyServiceHome = mkdtempSync(join(tmpdir(), 'asdel-legacy-service-'));
  try {
    const LEGACY = 'session-96000000-0000-4000-8000-000000000007';
    const dir = nativePlant(legacyServiceHome, LEGACY);
    const oldPersistence = {
      async list() { return [{ header: { id: LEGACY } }]; },
    };
    const handlers = createHandlers(
      { get: (name) => (name === 'sessionPersistence' ? oldPersistence : undefined) },
      { dshHome: legacyServiceHome },
    );
    const outcome = await handlers.delete({ sessionId: LEGACY });
    check(
      'an older sessionPersistence without reserveDeletion falls back to legacy deletion',
      outcome.ok === true && !existsSync(dir) && !outcome.steps.some((s) => String(s).includes('sessionPersistence.reserveDeletion')),
      JSON.stringify(outcome),
    );
  } finally {
    rmSync(legacyServiceHome, { recursive: true, force: true });
  }

  // Native JSONL deletion residue is skipped by conservative cleanup.
  const residueHome = mkdtempSync(join(tmpdir(), 'asdel-residue-'));
  try {
    const residueDir = join(residueHome, 'sessions', PROJECT, 'session-96000000-0000-4000-8000-000000000008~deleting-abc123');
    mkdirSync(residueDir, { recursive: true });
    writeFileSync(join(residueDir, 'old-file.bin'), 'residue');
    const handlers = createHandlers({ get: () => undefined }, { dshHome: residueHome });
    const attachments = await handlers.cleanupScan({ category: 'attachments' });
    check('native ~deleting- residue does not block conservative cleanup', attachments.ok === true, JSON.stringify(attachments));
    check('the deletion residue is left for the native backend to sweep', existsSync(residueDir));
  } finally {
    rmSync(residueHome, { recursive: true, force: true });
  }

  // --- P1: native sessionPersistence.list() for healthy headers -------------
  console.log('\nnative lineage listing');
  const nativeLineageHome = mkdtempSync(join(tmpdir(), 'asdel-native-lineage-'));
  try {
    const NATIVE_PARENT_L = 'session-97000000-0000-4000-8000-000000000001';
    const NATIVE_CHILD_L = 'session-97000000-0000-4000-8000-000000000002';
    const CORRUPT_L = 'session-97000000-0000-4000-8000-000000000003';
    mkdirSync(join(nativeLineageHome, 'sessions', PROJECT, NATIVE_PARENT_L), { recursive: true });
    mkdirSync(join(nativeLineageHome, 'sessions', PROJECT, NATIVE_CHILD_L), { recursive: true });
    mkdirSync(join(nativeLineageHome, 'sessions', PROJECT, CORRUPT_L), { recursive: true });
    writeFileSync(join(nativeLineageHome, 'sessions', PROJECT, CORRUPT_L, 'session.v4.jsonl'), 'not valid json\n');
    const modernPersistence = {
      async capabilities() { return { delete: true }; },
      async list() {
        return [
          { header: { id: NATIVE_PARENT_L } },
          { header: { id: NATIVE_CHILD_L, origin: 'subagent', parentSession: NATIVE_PARENT_L } },
        ];
      },
      async reserveDeletion() { throw new Error('not used'); },
    };
    const handlers = createHandlers(
      { get: (name) => (name === 'sessionPersistence' ? modernPersistence : undefined) },
      { dshHome: nativeLineageHome },
    );
    const scanned = await handlers.orphans();
    check(
      'modern sessionPersistence.list() provides healthy headers and lineage',
      scanned.ok === true && scanned.lineage === 'persistence' && scanned.orphans.length === 1
        && scanned.orphans[0].id === NATIVE_PARENT_L && scanned.withheld === 2,
      JSON.stringify(scanned),
    );
    check('sessions omitted by the native list stay withheld', !scanned.orphans.some((item) => item.id === CORRUPT_L));
  } finally {
    rmSync(nativeLineageHome, { recursive: true, force: true });
  }

  // Non-JSONL persistence: attachment cleanup must fail closed, while the
  // native session listing still protects projection-cache ids.
  const nonJsonlHome = mkdtempSync(join(tmpdir(), 'asdel-nonjsonl-'));
  try {
    const DB_SESSION = 'sqlite-session-only';
    const attachmentDigest = createHash('sha256').update('db-referenced-attachment').digest('hex');
    const attachmentPath = join(nonJsonlHome, 'attachments', 'v1', 'objects', attachmentDigest.slice(0, 2), attachmentDigest);
    mkdirSync(join(nonJsonlHome, 'attachments', 'v1', 'objects', attachmentDigest.slice(0, 2)), { recursive: true });
    writeFileSync(attachmentPath, 'old attachment');
    const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(attachmentPath, oldTime, oldTime);
    const cacheDir = join(nonJsonlHome, 'storages', 'session_projcache', 'sessions');
    mkdirSync(cacheDir, { recursive: true });
    const cachePath = join(cacheDir, DB_SESSION + '.json');
    writeFileSync(cachePath, '{}');
    const dbPersistence = {
      async capabilities() { return { delete: false }; },
      async list() { return [{ header: { id: DB_SESSION } }]; },
      async reserveDeletion() { throw new Error('must not be called'); },
    };
    const handlers = createHandlers(
      { get: (name) => (name === 'sessionPersistence' ? dbPersistence : undefined) },
      { dshHome: nonJsonlHome },
    );
    const attachmentScan = await handlers.cleanupScan({ category: 'attachments' });
    check(
      'attachment cleanup fails closed when the persistence backend is not JSONL',
      attachmentScan.ok === false && attachmentScan.code === 'unsupported-backend'
        && /persistence backend|JSONL layout/i.test(String(attachmentScan.error)) && existsSync(attachmentPath),
      JSON.stringify(attachmentScan),
    );
    const projcacheScan = await handlers.cleanupScan({ category: 'projcache' });
    check(
      'native session ids protect non-JSONL projection-cache records from orphan cleanup',
      projcacheScan.ok === true && projcacheScan.count === 0 && existsSync(cachePath),
      JSON.stringify(projcacheScan),
    );
  } finally {
    rmSync(nonJsonlHome, { recursive: true, force: true });
  }

  // --- P0/P1: workspaceRegistry.deleteSession native transaction ------------
  console.log('\nworkspaceRegistry.deleteSession integration');
  const wsNativeHome = mkdtempSync(join(tmpdir(), 'asdel-ws-delete-'));
  try {
    const WS_PARENT = 'session-98000000-0000-4000-8000-000000000001';
    const WS_SUB = 'session-98000000-0000-4000-8000-000000000002';
    const WS_SIDE = 'session-98000000-0000-4000-8000-000000000003';
    const WS_FORK = 'session-98000000-0000-4000-8000-000000000004';
    const dirs = new Map([
      [WS_PARENT, nativePlant(wsNativeHome, WS_PARENT)],
      [WS_SUB, nativePlant(wsNativeHome, WS_SUB, { origin: 'subagent', parentSession: WS_PARENT })],
      [WS_SIDE, nativePlant(wsNativeHome, WS_SIDE, { origin: 'side', parentSession: WS_PARENT })],
      [WS_FORK, nativePlant(wsNativeHome, WS_FORK, { parentSession: WS_PARENT })],
    ]);
    const snapshots = [
      { header: { id: WS_PARENT } },
      { header: { id: WS_SUB, origin: 'subagent', parentSession: WS_PARENT } },
      { header: { id: WS_SIDE, origin: 'side', parentSession: WS_PARENT } },
      { header: { id: WS_FORK, parentSession: WS_PARENT } },
    ];
    let reserveCalls = 0;
    const wsPersistence = {
      async capabilities() { return { delete: true }; },
      async list() { return snapshots; },
      async reserveDeletion() { reserveCalls += 1; throw new Error('deleteSession must own reservations'); },
    };
    const wsCalls = [];
    const wsRegistry = {
      archivedSessionIds: [],
      pinnedSessionIds: [WS_PARENT],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) {
        wsCalls.push(id);
        const returned = [WS_PARENT, WS_SUB, WS_SIDE];
        for (const target of returned) rmSync(dirs.get(target), { recursive: true, force: true });
        return returned;
      },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const wsRecords = new Map([[WS_PARENT, {}], [WS_SUB, {}], [WS_SIDE, {}], [WS_FORK, {}]]);
    const wsAnnounced = [];
    const wsHandlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return wsPersistence;
          if (name === 'workspaceRegistry') return wsRegistry;
          if (name === 'storageDomain') return fakeStorageDomain(wsRecords);
          return undefined;
        },
      },
      { dshHome: wsNativeHome, emitRemoved: (id) => wsAnnounced.push(id) },
    );
    const wsInspect = await wsHandlers.inspect({ sessionId: WS_PARENT });
    check(
      'owned-child preview counts subagent and side descendants',
      wsInspect.ok === true && wsInspect.subagents === 2,
      JSON.stringify(wsInspect),
    );
    const wsOrphans = await wsHandlers.orphans();
    check(
      'side conversations and subagent children are withheld from the orphan list without hiding independent forks',
      wsOrphans.ok === true && wsOrphans.orphans.some((item) => item.id === WS_PARENT)
        && wsOrphans.orphans.some((item) => item.id === WS_FORK)
        && !wsOrphans.orphans.some((item) => item.id === WS_SUB || item.id === WS_SIDE)
        && wsOrphans.withheld === 2,
      JSON.stringify(wsOrphans),
    );

    const runningWsRegistry = { ...wsRegistry, deleteSession: async (id) => { wsCalls.push('running:' + id); return []; } };
    const runningWsHandlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return wsPersistence;
          if (name === 'workspaceRegistry') return runningWsRegistry;
          if (name === 'agents') return { get: (id) => (id === WS_SIDE ? { id, status: 'running' } : undefined) };
          return undefined;
        },
      },
      { dshHome: wsNativeHome, emitRemoved: () => {} },
    );
    const runningWsDelete = await runningWsHandlers.delete({ sessionId: WS_PARENT });
    check(
      'a running side descendant blocks native deleteSession before any call',
      runningWsDelete.ok === false && /running/i.test(String(runningWsDelete.error))
        && !wsCalls.some((entry) => String(entry).startsWith('running:')),
      JSON.stringify(runningWsDelete),
    );

    const wsDeleted = await wsHandlers.delete({ sessionId: WS_PARENT });
    check(
      'deleteSession removes the whole native transaction without plugin reserveDeletion calls',
      wsDeleted.ok === true && JSON.stringify(wsDeleted.deleted) === JSON.stringify([WS_PARENT, WS_SUB, WS_SIDE])
        && wsCalls.length === 1 && wsCalls[0] === WS_PARENT && reserveCalls === 0
        && wsDeleted.steps.some((s) => String(s).includes('workspaceRegistry.deleteSession')),
      JSON.stringify({ deleted: wsDeleted, calls: wsCalls, reserveCalls }),
    );
    check(
      'native transaction deletes history and defers projection-cache cleanup to unified cleanup',
      [...dirs.values()].slice(0, 3).every((dir) => !existsSync(dir))
        && [WS_PARENT, WS_SUB, WS_SIDE, WS_FORK].every((id) => wsRecords.has(id))
        && existsSync(join(wsNativeHome, 'storages', 'session_projcache', 'sessions', WS_PARENT + '.json')),
      JSON.stringify({ dirs: [...dirs.values()].map((dir) => existsSync(dir)), records: wsRecords.size }),
    );
    check(
      'post-delete maintenance announces each gone session once and retains the independent fork',
      JSON.stringify([...wsAnnounced].sort()) === JSON.stringify([WS_PARENT, WS_SIDE, WS_SUB].sort()) && existsSync(dirs.get(WS_FORK)),
      JSON.stringify({ announced: wsAnnounced, forkExists: existsSync(dirs.get(WS_FORK)) }),
    );
    const repeatCleanup = await wsHandlers.workspaceSessionsDeleted({ sessionIds: [WS_PARENT, WS_SUB] });
    check(
      'workspace/session-deleted cleanup is idempotent and does not re-announce',
      repeatCleanup.ok === true && repeatCleanup.handled === 2 && wsAnnounced.length === 3,
      JSON.stringify({ repeatCleanup, announced: wsAnnounced }),
    );
  } finally {
    rmSync(wsNativeHome, { recursive: true, force: true });
  }

  // Event-driven cleanup for a deletion initiated outside the plugin RPC.
  const wsEventHome = mkdtempSync(join(tmpdir(), 'asdel-ws-event-'));
  try {
    const EXTERNAL = 'session-98000000-0000-4000-8000-000000000005';
    mkdirSync(join(wsEventHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    const cacheFile = join(wsEventHome, 'storages', 'session_projcache', 'sessions', EXTERNAL + '.json');
    writeFileSync(cacheFile, '{}');
    const announced = [];
    const handlers = createHandlers(
      { get: () => undefined },
      { dshHome: wsEventHome, emitRemoved: (id) => announced.push(id) },
    );
    const eventResult = await handlers.workspaceSessionsDeleted({ sessionIds: [EXTERNAL] });
    check(
      'workspace/session-deleted announces externally deleted sessions without touching cache residue',
      eventResult.ok === true && eventResult.handled === 1 && existsSync(cacheFile)
        && JSON.stringify(announced) === JSON.stringify([EXTERNAL]),
      JSON.stringify({ eventResult, announced }),
    );
  } finally {
    rmSync(wsEventHome, { recursive: true, force: true });
  }

  // Unknown id with native registry: preserve idempotent stale-index cleanup.
  const wsUnknownHome = mkdtempSync(join(tmpdir(), 'asdel-ws-unknown-'));
  try {
    const UNKNOWN_WS = 'session-unknown-ws';
    mkdirSync(join(wsUnknownHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
    const cacheFile = join(wsUnknownHome, 'storages', 'session_projcache', 'sessions', UNKNOWN_WS + '.json');
    writeFileSync(cacheFile, '{}');
    const reg = fakeRegistry([UNKNOWN_WS], [{ title: 'stale', sessionIds: [UNKNOWN_WS] }], [UNKNOWN_WS]);
    reg.deleteSession = async () => {
      const error = new Error("cannot delete session '" + UNKNOWN_WS + "': live sessions and session persistence hold no such session");
      error.name = 'WorkspaceUnknownSessionError';
      throw error;
    };
    const announced = [];
    const handlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? reg : undefined) },
      { dshHome: wsUnknownHome, emitRemoved: (id) => announced.push(id) },
    );
    const unknownResult = await handlers.delete({ sessionId: UNKNOWN_WS });
    check(
      'WorkspaceUnknownSessionError falls back to idempotent stale cleanup',
      unknownResult.ok === true && !existsSync(cacheFile) && reg.archivedSessionIds.length === 0
        && reg.pinnedSessionIds.length === 0 && reg.list()[0].sessionIds.length === 0
        && announced.includes(UNKNOWN_WS),
      JSON.stringify({ unknownResult, announced }),
    );
  } finally {
    rmSync(wsUnknownHome, { recursive: true, force: true });
  }

  // Live root writer released by plugin detach then native deleteSession retry.
  const wsLiveHome = mkdtempSync(join(tmpdir(), 'asdel-ws-live-'));
  try {
    const WS_LIVE = 'session-98000000-0000-4000-8000-000000000006';
    const dir = nativePlant(wsLiveHome, WS_LIVE);
    const cacheFile = join(wsLiveHome, 'storages', 'session_projcache', 'sessions', WS_LIVE + '.json');
    let live = true;
    const liveCalls = [];
    const liveStore = fakeSessionStore([WS_LIVE], {
      onDetach: () => {
        live = false;
        writeFileSync(cacheFile, '{"rewrittenOnDispose":true}');
      },
    });
    const persistence = {
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: WS_LIVE } }]; },
      async reserveDeletion() { throw new Error('deleteSession must own reservations'); },
    };
    const reg = {
      archivedSessionIds: [WS_LIVE],
      pinnedSessionIds: [],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) {
        liveCalls.push(live ? 'owned' : 'ok');
        if (live) throw alreadyOwned(id);
        rmSync(dir, { recursive: true, force: true });
        return [id];
      },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const records = new Map([[WS_LIVE, {}]]);
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return liveStore;
          if (name === 'storageDomain') return fakeStorageDomain(records);
          return undefined;
        },
      },
      { dshHome: wsLiveHome },
    );
    const result = await handlers.delete({ sessionId: WS_LIVE });
    check(
      'a live root writer is detached and deleteSession is retried',
      result.ok === true && liveCalls.length >= 2 && live === false && liveStore.detached.includes(WS_LIVE)
        && result.steps.some((s) => String(s).includes('detached live session to release its persistence writer')),
      JSON.stringify({ result, liveCalls }),
    );
    check(
      'live native delete removes history but leaves cache residue for unified cleanup',
      !existsSync(dir) && existsSync(cacheFile) && records.has(WS_LIVE),
      JSON.stringify({ dirExists: existsSync(dir), cacheExists: existsSync(cacheFile), records: [...records.keys()] }),
    );
  } finally {
    rmSync(wsLiveHome, { recursive: true, force: true });
  }

  // A write handle that outlived its live entry: close this process's stale
  // writer, then let native deleteSession take the lock and finish.
  const wsStaleHome = mkdtempSync(join(tmpdir(), 'asdel-ws-stale-'));
  try {
    const WS_STALE = 'session-98000000-0000-4000-8000-000000000008';
    const dir = nativePlant(wsStaleHome, WS_STALE);
    const writers = new Map();
    const writerCalls = [];
    writers.set(WS_STALE, {
      async close() {
        writerCalls.push('close');
        writers.delete(WS_STALE);
      },
    });
    const deleteCalls = [];
    const persistence = {
      tracker: { writers },
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: WS_STALE } }]; },
      async reserveDeletion() { throw new Error('deleteSession must own reservations'); },
    };
    const reg = {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) {
        deleteCalls.push(writers.has(id) ? 'owned' : 'ok');
        if (writers.has(id)) throw alreadyOwned(id);
        rmSync(dir, { recursive: true, force: true });
        return [id];
      },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return fakeSessionStore([]);
          return undefined;
        },
      },
      { dshHome: wsStaleHome },
    );
    const result = await handlers.delete({ sessionId: WS_STALE });
    check(
      'a stale in-process writer with no live entry is closed and deleteSession is retried',
      result.ok === true && deleteCalls.length >= 2 && deleteCalls[0] === 'owned'
        && writerCalls.length === 1 && !writers.has(WS_STALE) && !existsSync(dir)
        && result.steps.some((s) => String(s).includes('closed a stale persistence writer')),
      JSON.stringify({ result, deleteCalls, writerCalls }),
    );
  } finally {
    rmSync(wsStaleHome, { recursive: true, force: true });
  }

  // A foreign lock has no entry in this process's writer table: never force it.
  const wsForeignHome = mkdtempSync(join(tmpdir(), 'asdel-ws-foreign-'));
  try {
    const WS_FOREIGN = 'session-98000000-0000-4000-8000-000000000009';
    nativePlant(wsForeignHome, WS_FOREIGN);
    const writers = new Map();
    const persistence = {
      tracker: { writers },
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: WS_FOREIGN } }]; },
      async reserveDeletion() { throw new Error('deleteSession must own reservations'); },
    };
    const reg = {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) { throw alreadyOwned(id); },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return fakeSessionStore([]);
          return undefined;
        },
      },
      { dshHome: wsForeignHome },
    );
    const started = Date.now();
    const result = await handlers.delete({ sessionId: WS_FOREIGN });
    check(
      'a write lock without an in-process writer is still refused without a force-release or retry delay',
      result.ok === false && /already owned|write handle/i.test(String(result.error))
        && Date.now() - started < 1500 && writers.size === 0,
      JSON.stringify({ result, elapsedMs: Date.now() - started }),
    );
  } finally {
    rmSync(wsForeignHome, { recursive: true, force: true });
  }

  // Running sessions stay protected even when a stale writer is present.
  const wsRunningStaleHome = mkdtempSync(join(tmpdir(), 'asdel-ws-running-stale-'));
  try {
    const WS_RUNNING_STALE = 'session-98000000-0000-4000-8000-00000000000a';
    nativePlant(wsRunningStaleHome, WS_RUNNING_STALE);
    const writers = new Map();
    const writerCalls = [];
    writers.set(WS_RUNNING_STALE, {
      async close() { writerCalls.push('close'); writers.delete(WS_RUNNING_STALE); },
    });
    const persistence = {
      tracker: { writers },
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: WS_RUNNING_STALE } }]; },
      async reserveDeletion() { throw alreadyOwned(WS_RUNNING_STALE); },
    };
    const reg = {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) { throw alreadyOwned(id); },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return fakeSessionStore([]);
          if (name === 'agents') return { get: (id) => (id === WS_RUNNING_STALE ? { id, status: 'running' } : undefined) };
          return undefined;
        },
      },
      { dshHome: wsRunningStaleHome },
    );
    const result = await handlers.delete({ sessionId: WS_RUNNING_STALE });
    check(
      'a running session never has its persisted writer force-closed',
      result.ok === false && result.code === 'session-running' && writerCalls.length === 0
        && writers.has(WS_RUNNING_STALE),
      JSON.stringify({ result, writerCalls }),
    );
  } finally {
    rmSync(wsRunningStaleHome, { recursive: true, force: true });
  }

  // The reserveDeletion fallback (registry does not know the id) gets the same
  // stale-writer release through acquireNativeReservation.
  const staleReserveHome = mkdtempSync(join(tmpdir(), 'asdel-stale-reserve-'));
  try {
    const STALE_RESERVE = 'session-98000000-0000-4000-8000-00000000000b';
    const dir = nativePlant(staleReserveHome, STALE_RESERVE);
    const writers = new Map();
    const writerCalls = [];
    writers.set(STALE_RESERVE, {
      async close() {
        writerCalls.push('close');
        writers.delete(STALE_RESERVE);
      },
    });
    let reserveCalls = 0;
    const persistence = {
      tracker: { writers },
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: STALE_RESERVE } }]; },
      async reserveDeletion(id) {
        reserveCalls += 1;
        if (writers.has(id)) throw alreadyOwned(id);
        return {
          async delete() { rmSync(dir, { recursive: true, force: true }); },
          async release() {},
        };
      },
    };
    const reg = {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession() {
        const error = new Error("cannot delete session '" + STALE_RESERVE + "': live sessions and session persistence hold no such session");
        error.name = 'WorkspaceUnknownSessionError';
        throw error;
      },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const handlers = createHandlers(
      {
        get: (name) => {
          if (name === 'sessionPersistence') return persistence;
          if (name === 'workspaceRegistry') return reg;
          if (name === 'sessions') return fakeSessionStore([]);
          return undefined;
        },
      },
      { dshHome: staleReserveHome },
    );
    const result = await handlers.delete({ sessionId: STALE_RESERVE });
    check(
      'the reserveDeletion fallback also closes a stale writer and completes',
      result.ok === true && writerCalls.length === 1 && reserveCalls >= 2 && !existsSync(dir)
        && result.steps.some((s) => String(s).includes('closed a stale persistence writer')),
      JSON.stringify({ result, writerCalls, reserveCalls }),
    );
  } finally {
    rmSync(staleReserveHome, { recursive: true, force: true });
  }

  // Native transaction failure leaves files/indexes/cache intact for retry.
  const wsFailHome = mkdtempSync(join(tmpdir(), 'asdel-ws-fail-'));
  try {
    const WS_FAIL = 'session-98000000-0000-4000-8000-000000000007';
    const dir = nativePlant(wsFailHome, WS_FAIL);
    const cacheFile = join(wsFailHome, 'storages', 'session_projcache', 'sessions', WS_FAIL + '.json');
    const reg = fakeRegistry([WS_FAIL], [{ title: 'fail', sessionIds: [WS_FAIL] }], [WS_FAIL]);
    reg.deleteSession = async () => {
      const error = new Error("deleting session '" + WS_FAIL + "' failed; session(s) " + WS_FAIL + ' still exist');
      error.name = 'WorkspaceSessionDeleteFailedError';
      error.remainingSessionIds = [WS_FAIL];
      throw error;
    };
    const announced = [];
    const handlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? reg : undefined) },
      { dshHome: wsFailHome, emitRemoved: (id) => announced.push(id) },
    );
    const outcome = await handlers.delete({ sessionId: WS_FAIL });
    check(
      'a failed native transaction is reported without pruning indexes or cache',
      outcome.ok === false && existsSync(dir) && existsSync(cacheFile)
        && reg.archivedSessionIds.includes(WS_FAIL) && reg.pinnedSessionIds.includes(WS_FAIL) && announced.length === 0,
      JSON.stringify({ outcome, announced }),
    );
  } finally {
    rmSync(wsFailHome, { recursive: true, force: true });
  }

  // --- spill reference safety, shared inventory and cleanup revision --------
  console.log('\nspill reference safety');
  const spillRefHome = mkdtempSync(join(tmpdir(), 'asdel-spill-ref-'));
  try {
    const SURVIVOR = 'session-99000000-0000-4000-8000-000000000001';
    const REFERENCED_DEAD = 'session-99000000-0000-4000-8000-000000000002';
    const UNREFERENCED_DEAD = 'session-99000000-0000-4000-8000-000000000003';
    const referencedHash = createHash('sha256').update(REFERENCED_DEAD).digest('hex').slice(0, 12);
    const unreferencedHash = createHash('sha256').update(UNREFERENCED_DEAD).digest('hex').slice(0, 12);
    const survivorDir = join(spillRefHome, 'sessions', PROJECT, SURVIVOR);
    mkdirSync(survivorDir, { recursive: true });
    const referencedDigest = createHash('sha256').update('spill-log-attachment').digest('hex');
    const survivorLog = join(survivorDir, 'session.v4.jsonl');
    writeFileSync(
      survivorLog,
      headerLine(SURVIVOR, {})
        + JSON.stringify({ data: { locator: 'C:\\\\tmp\\\\spill\\\\session-' + referencedHash + '\\\\part.txt', attachment: 'sha256:' + referencedDigest } }) + '\n',
    );
    const spillRefRoot = join(spillRefHome, 'active-spill');
    const spillOld = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const writeSpillRef = (path, data) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      utimesSync(path, spillOld, spillOld);
    };
    writeSpillRef(join(spillRefRoot, 'session-' + referencedHash, 'part.txt'), 'still referenced by fork');
    writeSpillRef(join(spillRefRoot, 'session-' + unreferencedHash, 'orphan.txt'), 'truly unowned');
    const scannedLog = await scanLogFile(survivorLog, false);
    check(
      'log scanner returns both attachment digests and spill references',
      Array.isArray(scannedLog.hashes) && scannedLog.hashes.includes(referencedDigest)
        && Array.isArray(scannedLog.spillHashes) && scannedLog.spillHashes.includes(referencedHash),
      JSON.stringify(scannedLog),
    );
    const refPersistence = {
      async capabilities() { return { delete: true }; },
      async list() { return [{ header: { id: SURVIVOR } }]; },
      async reserveDeletion() { throw new Error('not used'); },
    };
    const refHandlers = createHandlers(
      { get: (name) => (name === 'spillStore' ? { root: spillRefRoot } : name === 'sessionPersistence' ? refPersistence : undefined) },
      { dshHome: spillRefHome },
    );
    const refScan = await refHandlers.cleanupScan({ category: 'spill' });
    check(
      'spill cleanup withholds a directory referenced by a surviving fork log',
      refScan.ok === true && refScan.count === 1 && refScan.items[0].hash === unreferencedHash,
      JSON.stringify(refScan.items),
    );
    const refDeleted = await refHandlers.cleanupDelete({ categories: ['spill'] });
    check(
      'spill delete removes only the unreferenced directory',
      refDeleted.ok === true && refDeleted.deleted === 1
        && !existsSync(join(spillRefRoot, 'session-' + unreferencedHash))
        && existsSync(join(spillRefRoot, 'session-' + referencedHash, 'part.txt')),
      JSON.stringify({ refDeleted, referenced: existsSync(join(spillRefRoot, 'session-' + referencedHash, 'part.txt')), unreferenced: existsSync(join(spillRefRoot, 'session-' + unreferencedHash)) }),
    );
  } finally {
    rmSync(spillRefHome, { recursive: true, force: true });
  }

  console.log('\nspill file attachment references');
  const spillAttachHome = mkdtempSync(join(tmpdir(), 'asdel-spill-attach-'));
  try {
    const ATT_SURVIVOR = 'session-99200000-0000-4000-8000-000000000001';
    const activeRoot = join(spillAttachHome, 'active-spill');
    const oldTemp = join(spillAttachHome, 'os-temp');
    const oldRoot = join(oldTemp, 'dsh-spill-OLD001');
    mkdirSync(oldTemp, { recursive: true });
    const activeHash = '111111111111';
    const oldHash = '222222222222';
    const orphanHash = '333333333333';
    const digestFor = (label) => createHash('sha256').update(label).digest('hex');
    const activeDigest = digestFor('spill-file-active-image');
    const oldDigest = digestFor('spill-file-old-root-image');
    const orphanDigest = digestFor('spill-file-unreferenced-image');
    const mutableDigest = digestFor('spill-file-mutable-image');
    const deleteDigest = digestFor('spill-file-delete-image');
    const attachmentPath = (digest) => join(spillAttachHome, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest);
    for (const digest of [activeDigest, oldDigest, orphanDigest, mutableDigest, deleteDigest]) {
      writeAgedFile(attachmentPath(digest), 'attachment bytes');
    }
    const activeSpillFile = join(activeRoot, 'session-' + activeHash, 'full.txt');
    const oldSpillFile = join(oldRoot, 'session-' + oldHash, 'full.txt');
    const orphanSpillFile = join(activeRoot, 'session-' + orphanHash, 'orphan.txt');
    writeAgedFile(activeSpillFile, 'full active result\n[Image: ' + JSON.stringify(attachmentPath(activeDigest)) + ']\n');
    writeAgedFile(oldSpillFile, 'full old result\n[Image: ' + JSON.stringify(attachmentPath(oldDigest)) + ']\n');
    writeAgedFile(orphanSpillFile, 'full orphan result\n[Image: ' + JSON.stringify(attachmentPath(orphanDigest)) + ']\n');
    const survivorDir = join(spillAttachHome, 'sessions', PROJECT, ATT_SURVIVOR);
    mkdirSync(survivorDir, { recursive: true });
    const notice = (file) => JSON.stringify({
      data: { text: 'Omitted 1 images. Full formatted result stored at: ' + file + '. Use read with offset/limit to inspect it.' },
    });
    writeFileSync(
      join(survivorDir, 'session.v4.jsonl'),
      headerLine(ATT_SURVIVOR, {}) + notice(activeSpillFile) + '\n' + notice(oldSpillFile) + '\n',
    );
    const spillAttachHandlers = createHandlers(
      { get: (name) => (name === 'spillStore' ? { root: activeRoot } : undefined) },
      { dshHome: spillAttachHome, tmpdir: oldTemp },
    );
    const firstAttach = await spillAttachHandlers.cleanupScan({ category: 'attachments' });
    const firstAttachKeys = firstAttach.ok === true ? firstAttach.items.map((item) => item.key) : [];
    check(
      'an attachment referenced only from an active-root spill file is withheld',
      firstAttach.ok === true && firstAttachKeys.indexOf(activeDigest) === -1,
      JSON.stringify({ status: firstAttach.ok, items: firstAttachKeys, error: firstAttach.error }),
    );
    check(
      'an attachment referenced only from a prior default-root spill file is withheld',
      firstAttach.ok === true && firstAttachKeys.indexOf(oldDigest) === -1,
      JSON.stringify({ status: firstAttach.ok, items: firstAttachKeys, error: firstAttach.error }),
    );
    check(
      'attachments referenced only by an unreferenced spill directory are not protected',
      firstAttach.ok === true && firstAttachKeys.indexOf(orphanDigest) !== -1 && firstAttachKeys.indexOf(deleteDigest) !== -1,
      JSON.stringify(firstAttachKeys),
    );
    writeFileSync(
      activeSpillFile,
      readFileSync(activeSpillFile, 'utf8') + '\n[Image: ' + JSON.stringify(attachmentPath(mutableDigest)) + ']\n',
    );
    const secondAttach = await spillAttachHandlers.cleanupScan({ category: 'attachments' });
    const secondAttachKeys = secondAttach.ok === true ? secondAttach.items.map((item) => item.key) : [];
    check(
      'changing a referenced spill file invalidates its cached attachment references',
      secondAttach.ok === true && secondAttachKeys.indexOf(mutableDigest) === -1
        && secondAttachKeys.indexOf(activeDigest) === -1 && secondAttachKeys.indexOf(deleteDigest) !== -1,
      JSON.stringify({ status: secondAttach.ok, items: secondAttachKeys, error: secondAttach.error }),
    );
    const spillAttachDelete = await spillAttachHandlers.cleanupDelete({ categories: ['attachments'] });
    check(
      'attachment cleanup keeps spill-referenced objects and removes only truly unreferenced ones',
      spillAttachDelete.ok === true && spillAttachDelete.failed === 0
        && existsSync(attachmentPath(activeDigest)) && existsSync(attachmentPath(oldDigest))
        && existsSync(attachmentPath(mutableDigest))
        && !existsSync(attachmentPath(orphanDigest)) && !existsSync(attachmentPath(deleteDigest)),
      JSON.stringify(spillAttachDelete),
    );
  } finally {
    rmSync(spillAttachHome, { recursive: true, force: true });
  }

  console.log('\nspill file reference failures');
  const spillFailHome = mkdtempSync(join(tmpdir(), 'asdel-spill-attach-fail-'));
  try {
    const FAIL_SURVIVOR = 'session-99300000-0000-4000-8000-000000000001';
    const failRoot = join(spillFailHome, 'active-spill');
    const failHash = '444444444444';
    const failDigest = createHash('sha256').update('locked-spill-image').digest('hex');
    const failAttachment = join(spillFailHome, 'attachments', 'v1', 'objects', failDigest.slice(0, 2), failDigest);
    writeAgedFile(failAttachment, 'locked image bytes');
    const lockedSpillFile = join(failRoot, 'session-' + failHash, 'locked.txt');
    writeAgedFile(lockedSpillFile, 'full result\n[Image: ' + JSON.stringify(failAttachment) + ']\n');
    const failSessionDir = join(spillFailHome, 'sessions', PROJECT, FAIL_SURVIVOR);
    mkdirSync(failSessionDir, { recursive: true });
    writeFileSync(
      join(failSessionDir, 'session.v4.jsonl'),
      headerLine(FAIL_SURVIVOR, {}) + JSON.stringify({
        data: { text: 'Full formatted result stored at: ' + lockedSpillFile + '. Use read to inspect it.' },
      }) + '\n',
    );
    chmodSync(lockedSpillFile, 0o000);
    let failFileDenied = false;
    try {
      readFileSync(lockedSpillFile);
    } catch (error) {
      failFileDenied = true;
    }
    if (!failFileDenied) {
      console.log('  skip unreadable referenced-spill-file case — this platform/user still reads mode 000');
    } else {
      const failHandlers = createHandlers(
        { get: (name) => (name === 'spillStore' ? { root: failRoot } : undefined) },
        { dshHome: spillFailHome, tmpdir: join(spillFailHome, 'os-temp') },
      );
      const failScan = await failHandlers.cleanupScan({ category: 'attachments' });
      check(
        'an unreadable referenced spill file refuses attachment scanning',
        failScan.ok === false && /referenced spill file/i.test(String(failScan.error)),
        JSON.stringify(failScan),
      );
      const failDelete = await failHandlers.cleanupDelete({ categories: ['attachments'] });
      const failDeleteText = String(failDelete.error
        || (Array.isArray(failDelete.failures) && failDelete.failures[0] ? failDelete.failures[0].error : ''));
      check(
        'an unreadable referenced spill file refuses attachment deletion',
        failDelete.ok === false && /referenced spill file/i.test(failDeleteText) && existsSync(failAttachment),
        JSON.stringify(failDelete),
      );
    }
    chmodSync(lockedSpillFile, 0o600);
    const symlinkTarget = join(spillFailHome, 'outside-dir');
    mkdirSync(symlinkTarget, { recursive: true });
    const linkPath = join(failRoot, 'session-' + failHash, 'linked-outside');
    let symlinkMade = false;
    try {
      symlinkSync(symlinkTarget, linkPath, 'junction');
      symlinkMade = true;
    } catch (error) {
      console.log('  skip non-regular referenced-spill case — this platform refused the link: ' + error.code);
    }
    if (symlinkMade) {
      const linkHandlers = createHandlers(
        { get: (name) => (name === 'spillStore' ? { root: failRoot } : undefined) },
        { dshHome: spillFailHome, tmpdir: join(spillFailHome, 'os-temp') },
      );
      const linkScan = await linkHandlers.cleanupScan({ category: 'attachments' });
      check(
        'a non-regular entry in a referenced spill directory refuses attachment scanning',
        linkScan.ok === false && /non-regular entry/i.test(String(linkScan.error)),
        JSON.stringify(linkScan),
      );
      const linkDelete = await linkHandlers.cleanupDelete({ categories: ['attachments'] });
      const linkDeleteText = String(linkDelete.error
        || (Array.isArray(linkDelete.failures) && linkDelete.failures[0] ? linkDelete.failures[0].error : ''));
      check(
        'a non-regular entry in a referenced spill directory refuses attachment deletion',
        linkDelete.ok === false && /non-regular entry/i.test(linkDeleteText) && existsSync(failAttachment),
        JSON.stringify(linkDelete),
      );
    }
  } finally {
    rmSync(spillFailHome, { recursive: true, force: true });
  }

  console.log('\nshared cleanup inventory and revision');
  const memoHome = mkdtempSync(join(tmpdir(), 'asdel-cleanup-memo-'));
  try {
    const MEMO_DEAD='session-99100000-0000-4000-8000-000000000001';
    const MEMO_CACHE='session-99100000-0000-4000-8000-000000000002';
    const memoSpillRoot=join(memoHome,'spill-root');
    const memoSpillHash = createHash('sha256').update(MEMO_DEAD).digest('hex').slice(0, 12);
    mkdirSync(join(memoSpillRoot,'session-'+memoSpillHash),{recursive:true});
    writeFileSync(join(memoSpillRoot,'session-'+memoSpillHash,'out.txt'),'dead spill');
    mkdirSync(join(memoHome,'storages','session_projcache','sessions'),{recursive:true});
    writeFileSync(join(memoHome,'storages','session_projcache','sessions',MEMO_CACHE+'.json'),'{}');
    let memoListCalls=0;
    const memoPersistence={
      async capabilities(){return {delete:true};},
      async list(){memoListCalls+=1;return [];},
      async reserveDeletion(){return {async delete(){},async release(){}};},
    };
    const memoHandlers=createHandlers(
      { get:(name)=> name==='spillStore'?{root:memoSpillRoot}: name==='sessionPersistence'?memoPersistence:undefined },
      { dshHome:memoHome },
    );
    const allScan=await memoHandlers.cleanupScan({categories:['spill','projcache']});
    check(
      'multi-category scan returns shared revision and reuses one persistence listing',
      allScan.ok===true && typeof allScan.revision==='number'
        && allScan.categories.spill.count===1 && allScan.categories.projcache.count===1
        && memoListCalls===1,
      JSON.stringify({allScan,memoListCalls}),
    );
    const beforeDeleteRevision=allScan.revision;
    const allDelete=await memoHandlers.cleanupDelete({categories:['spill','projcache']});
    check(
      'unified cleanup bumps revision after deleting candidates',
      allDelete.ok===true && allDelete.deleted===2 && typeof allDelete.revision==='number'
        && allDelete.revision>beforeDeleteRevision,
      JSON.stringify({allDelete,beforeDeleteRevision}),
    );
    const afterDeleteScan=await memoHandlers.cleanupScan({category:'spill'});
    check('next scan reports the newer cleanup revision', typeof afterDeleteScan.revision==='number' && afterDeleteScan.revision===allDelete.revision, JSON.stringify(afterDeleteScan));
    const unknownDelete=await memoHandlers.delete({sessionId:'session-unknown-memo'});
    check(
      'a successful session delete bumps cleanupRevision without requiring cache cleanup',
      unknownDelete.ok===true && typeof unknownDelete.cleanupRevision==='number' && unknownDelete.cleanupRevision>allDelete.revision,
      JSON.stringify(unknownDelete),
    );
    const afterSessionDelete=await memoHandlers.cleanupScan({category:'staging'});
    check('cleanup scan revision reflects session deletion', afterSessionDelete.revision===unknownDelete.cleanupRevision, JSON.stringify({afterSessionDelete,unknownDelete}));
  } finally {
    rmSync(memoHome,{recursive:true,force:true});
  }

  // --- structured failure codes --------------------------------------------
  console.log('\nstructured failure codes');
  const codesHome = mkdtempSync(join(tmpdir(), 'asdel-codes-'));
  try {
    const stageDir = join(codesHome, 'attachments', 'v1', 'tmp');
    mkdirSync(stageDir, { recursive: true });
    const stageFile = join(stageDir, 'locked-upload');
    writeFileSync(stageFile, 'staged');
    const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(stageFile, oldTime, oldTime);
    const lockedHandlers = createHandlers(
      { get: () => undefined },
      {
        dshHome: codesHome,
        rm: async () => { throw Object.assign(new Error('injected lock'), { code: 'EBUSY' }); },
      },
    );
    const lockedDelete = await lockedHandlers.cleanupDelete({ categories: ['staging'] });
    check(
      'cleanup failures carry the raw message and a stable filesystem code',
      lockedDelete.ok === false && lockedDelete.failed === 1 && Array.isArray(lockedDelete.failures)
        && lockedDelete.failures[0].code === 'EBUSY' && /injected lock/.test(String(lockedDelete.failures[0].error)),
      JSON.stringify(lockedDelete),
    );
  } finally {
    rmSync(codesHome, { recursive: true, force: true });
  }

  // --- cancellable read-only scans -----------------------------------------
  console.log('\ncancellable read-only scans');
  const cancelHome = mkdtempSync(join(tmpdir(), 'asdel-cancel-'));
  try {
    const cancelSession = 'session-97000000-0000-4000-8000-000000000001';
    const sessionDir = join(cancelHome, 'sessions', '_no-cwd', cancelSession);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'session.v4.jsonl'),
      JSON.stringify({ type: 'session', version: 4, id: cancelSession }) + '\n',
    );
    const oldAsset = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const cancelDigest = createHash('sha256').update('cancel-object').digest('hex');
    const cancelObject = join(cancelHome, 'attachments', 'v1', 'objects', cancelDigest.slice(0, 2), cancelDigest);
    mkdirSync(join(cancelObject, '..'), { recursive: true });
    writeFileSync(cancelObject, 'x');
    utimesSync(cancelObject, oldAsset, oldAsset);
    const cancelHandler = createHandlers({ get: () => undefined }, { dshHome: cancelHome });
    const preAborted = AbortSignal.abort();
    const orphanAborted = await cancelHandler.orphans({}, { signal: preAborted });
    check(
      'orphans with an aborted signal reports cancellation',
      orphanAborted.ok === false && orphanAborted.code === 'cancelled',
      JSON.stringify(orphanAborted),
    );
    const scanAborted = await cancelHandler.cleanupScan({ category: 'attachments' }, { signal: preAborted });
    check(
      'cleanupScan with an aborted signal reports cancellation',
      scanAborted.ok === false && scanAborted.code === 'cancelled',
      JSON.stringify(scanAborted),
    );
    const liveController = new AbortController();
    const inflight = cancelHandler.cleanupScan({ category: 'attachments' }, { signal: liveController.signal });
    liveController.abort();
    const midAborted = await inflight;
    check(
      'aborting in flight cancels the read-only cleanup scan',
      midAborted.ok === false && midAborted.code === 'cancelled',
      JSON.stringify(midAborted),
    );
    const stagingFile = join(cancelHome, 'attachments', 'v1', 'tmp', 'cancel-staged');
    mkdirSync(join(cancelHome, 'attachments', 'v1', 'tmp'), { recursive: true });
    writeFileSync(stagingFile, 'staged');
    utimesSync(stagingFile, oldAsset, oldAsset);
    const deleteWithAbort = await cancelHandler.cleanupDelete({ categories: ['staging'] }, { signal: preAborted });
    check(
      'cleanupDelete ignores an aborted signal and completes',
      deleteWithAbort.ok === true && deleteWithAbort.deleted === 1 && !existsSync(stagingFile),
      JSON.stringify(deleteWithAbort),
    );
    const cancelLog = join(cancelHome, 'cancel-log.jsonl');
    writeFileSync(cancelLog, JSON.stringify({ type: 'event' }) + '\n');
    let logAborted = false;
    try {
      await scanLogFiles([{ file: cancelLog, compressed: false, size: 1024 }], { signal: preAborted });
    } catch (error) {
      logAborted = error !== null && error !== undefined && error.name === 'AbortError';
    }
    check('scanLogFiles rejects with AbortError when pre-aborted', logAborted === true);
  } finally {
    rmSync(cancelHome, { recursive: true, force: true });
  }

  // --- 0.4.1-alpha.2 deletion capability and native announcements -----------
  console.log('\n0.4.1-alpha.2 delete capability and announcements');
  const capabilityHome = mkdtempSync(join(tmpdir(), 'asdel-capability-'));
  try {
    const CAP_SESSION = 'session-9a000000-0000-4000-8000-000000000001';
    const capDir = nativePlant(capabilityHome, CAP_SESSION);
    const capAnnounced = [];
    const capRegistry = {
      ...fakeRegistry([CAP_SESSION], [{ title: 'cap', sessionIds: [CAP_SESSION] }]),
      canDeleteSessions: false,
    };
    const capHandlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? capRegistry : undefined) },
      { dshHome: capabilityHome, emitRemoved: (id) => capAnnounced.push(id) },
    );
    const capDelete = await capHandlers.delete({ sessionId: CAP_SESSION });
    check(
      'canDeleteSessions=false refuses deletion with a stable code before touching files',
      capDelete.ok === false && capDelete.code === 'delete-unsupported'
        && existsSync(capDir) && capAnnounced.length === 0
        && capRegistry.archivedSessionIds.includes(CAP_SESSION),
      JSON.stringify({ capDelete, capAnnounced }),
    );

    // alpha.2-shaped registry: boolean capability + native Session Controller
    // broadcast. The plugin must leave the announcement to the platform.
    const WS_ALPHA2 = 'session-9a000000-0000-4000-8000-000000000002';
    const wsAlpha2Dir = nativePlant(capabilityHome, WS_ALPHA2);
    const alpha2Announced = [];
    const alpha2Calls = [];
    const alpha2Registry = {
      archivedSessionIds: [WS_ALPHA2],
      pinnedSessionIds: [],
      canDeleteSessions: true,
      list() { return []; },
      resolveBySession() { return undefined; },
      async deleteSession(id) {
        alpha2Calls.push(id);
        rmSync(wsAlpha2Dir, { recursive: true, force: true });
        alpha2Registry.archivedSessionIds = [];
        return [id];
      },
      async unarchiveSession() {},
      async unpinSession() {},
    };
    const alpha2Handlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? alpha2Registry : undefined) },
      { dshHome: capabilityHome, emitRemoved: (id) => alpha2Announced.push(id) },
    );
    const alpha2Delete = await alpha2Handlers.delete({ sessionId: WS_ALPHA2 });
    check(
      'alpha.2-shaped registry deletes through deleteSession without a duplicate api-session/removed announcement',
      alpha2Delete.ok === true && alpha2Calls.length === 1 && alpha2Announced.length === 0
        && alpha2Delete.steps.some((s) => String(s).includes('native Session Controller')),
      JSON.stringify({ alpha2Delete, alpha2Calls, alpha2Announced }),
    );

    const nativeEventAnnounced = [];
    const nativeEventHandlers = createHandlers(
      { get: (name) => (name === 'workspaceRegistry' ? alpha2Registry : undefined) },
      { dshHome: capabilityHome, emitRemoved: (id) => nativeEventAnnounced.push(id) },
    );
    const before = await nativeEventHandlers.cleanupScan({ category: 'staging' });
    const nativeEvent = await nativeEventHandlers.workspaceSessionsDeleted({ sessionIds: ['session-gone'] });
    const after = await nativeEventHandlers.cleanupScan({ category: 'staging' });
    check(
      'workspace/session-deleted on alpha.2 bumps the cleanup revision and leaves the announcement to the native controller',
      nativeEvent.ok === true && nativeEventAnnounced.length === 0
        && typeof before.revision === 'number' && typeof after.revision === 'number'
        && after.revision > before.revision
        && nativeEvent.cleanupRevision === after.revision,
      JSON.stringify({ before, nativeEvent, after, nativeEventAnnounced }),
    );

    const oldEventAnnounced = [];
    const oldEventHandlers = createHandlers(
      { get: () => undefined },
      { dshHome: capabilityHome, emitRemoved: (id) => oldEventAnnounced.push(id) },
    );
    const oldEvent = await oldEventHandlers.workspaceSessionsDeleted({ sessionIds: ['session-old'] });
    check(
      'older runtimes keep the plugin api-session/removed announcement on workspace/session-deleted',
      oldEvent.ok === true && JSON.stringify(oldEventAnnounced) === JSON.stringify(['session-old']),
      JSON.stringify({ oldEvent, oldEventAnnounced }),
    );
  } finally {
    rmSync(capabilityHome, { recursive: true, force: true });
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nall checks passed' : '\n' + failures + ' check(s) failed');
process.exit(failures === 0 ? 0 : 1);
