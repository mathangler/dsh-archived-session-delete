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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createHandlers } from '../lib/host-core.js';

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
  const header = { version: 4, id: id, createdAt: 0, isSeeded: false, ...extra };
  return JSON.stringify({ header: header }) + '\n';
}

/** Exact on-disk size `plant()` produces for one session. */
function plantedBytes(id, filler, extra) {
  return Buffer.byteLength(headerLine(id, extra)) + filler + 16;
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

  // --- inspect -------------------------------------------------------------
  console.log('\ninspect');
  const inspected = await handlers.inspect({ sessionId: ARCHIVED });
  check('reports the planted data dir', inspected.dirs === 1, JSON.stringify(inspected));
  check('reports the planted cache record', inspected.cache === 1, JSON.stringify(inspected));
  check('reports the archive flag', inspected.archived === true);
  check('reports the owning workspace title', inspected.owners.join(',') === 'beta');
  check('rejects a malformed session id', await handlers.inspect({ sessionId: '../etc' }).then(() => false, () => true));

  // --- orphans -------------------------------------------------------------
  console.log('\norphans');
  const found = await handlers.orphans();
  check('scans every session directory', found.scanned === 8, 'scanned=' + found.scanned);
  check('hides an archived session from the orphan list', found.orphans.every((o) => o.id !== ARCHIVED));
  check('hides a workspace-accounted session', found.orphans.every((o) => o.id !== LIVE));
  check('finds the untracked session', found.orphans.some((o) => o.id === ORPHAN), JSON.stringify(found.orphans));
  const orphan = found.orphans.find((o) => o.id === ORPHAN);
  check('sizes the tree recursively', orphan !== undefined && orphan.bytes === plantedBytes(ORPHAN, 33), 'bytes=' + (orphan && orphan.bytes));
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
  plant(RUNNING, 10);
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
  check('never forgets a RUNNING session', runningStore.detached.length === 0, JSON.stringify(runningStore.detached));
  check('says the forget was skipped because it runs', runningDelete.steps.some((s) => String(s).indexOf('skipped-running') !== -1), JSON.stringify(runningDelete.steps));
  check('still reports it as live', runningDelete.live === true, JSON.stringify(runningDelete));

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
    check('refuses to list when lineage is unknown', blind.ok === false, JSON.stringify(blind));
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
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nall checks passed' : '\n' + failures + ' check(s) failed');
process.exit(failures === 0 ? 0 : 1);
