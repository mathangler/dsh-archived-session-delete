/**
 * route-check.mjs — end-to-end check of the host half's RPC channel.
 *
 * Boots the real `apply()` from `lib/index.js` against a minimal Cordis-like
 * context, captures the channel handler it registers on `connection.rpc.handle`,
 * and drives it over a synthetic DSH home.
 *
 * This is the layer the browser half actually talks to. Since DSH `0.3.0` the
 * transport is the platform's Connection RPC channel, so what needs proving is
 * no longer HTTP plumbing (method/content-type/body guards are the bridge's job
 * now) but the things this plugin still owns:
 *
 *   - the channel name and the `connection` dependency;
 *   - the owner-only authorization gate in front of a route that deletes files;
 *   - endpoint, payload-shape and payload-size refusals;
 *   - business failures staying inside the envelope instead of throwing;
 *   - the delete rules themselves (cascade, archive bookkeeping, announcement).
 *
 * Usage:
 *   node tools/route-check.mjs
 *
 * Exits 0 when every assertion holds, 1 otherwise.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, inject, CHANNEL } from '../lib/index.js';

let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log('  ok   ' + label);
    return;
  }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

const home = mkdtempSync(join(tmpdir(), 'asdel-route-'));
const PROJECT = '--tmp-project--';
const ARCHIVED = 'session-55555555-5555-4555-8555-555555555555';

function plant(id, bytes, extra) {
  const dir = join(home, 'sessions', PROJECT, id);
  mkdirSync(dir, { recursive: true });
  // A real session log whose first line is the header record. The orphan scan
  // reads these to tell a subagent child from a true orphan, and refuses to
  // answer when it cannot read any of them.
  const header = {
    type: 'session',
    version: 4,
    id: id,
    createdAt: 0,
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  };
  writeFileSync(join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n' + 'x'.repeat(bytes));
  writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', id + '.json'), '{}');
  return dir;
}

process.env.DSH_HOME = home;

const registry = {
  archivedSessionIds: [ARCHIVED],
  list: () => [],
  unarchiveSession: async (id) => {
    const at = registry.archivedSessionIds.indexOf(id);
    if (at !== -1) registry.archivedSessionIds.splice(at, 1);
  },
};

const OWNER = { principal: { kind: 'owner' } };
const REMOTE = { principal: { kind: 'remote' } };

const emitted = [];
const listeners = new Map();
/** The channel registration captured from `connection.rpc.handle(...)`. */
let registered = null;
/** Names the plugin awaited through `ctx.inject(...)`. */
const awaited = [];
const ctx = {
  get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
  emit: (event, payload) => emitted.push([event, payload]),
  on: (event, listener) => {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  },
  effect: (fn) => {
    fn();
  },
  inject: (names, callback) => {
    awaited.push(names.join(','));
    callback({
      connection: {
        rpc: {
          handle: (channel, handler) => {
            registered = { channel: channel, handler: handler };
            return async () => {};
          },
        },
      },
    });
  },
};

apply(ctx);

if (registered === null) {
  console.log('apply() registered no channel');
  process.exit(1);
}

/** Drive one endpoint the way the bridge does. */
function call(endpoint, payload, options) {
  const settings = options ?? {};
  const peer = settings.peer === undefined ? OWNER : settings.peer;
  const signal = settings.signal ?? new AbortController().signal;
  return registered.handler(endpoint, payload, signal, peer);
}

console.log('route-check on ' + process.platform + ' — channel ' + registered.channel);

try {
  mkdirSync(join(home, 'sessions', PROJECT), { recursive: true });
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  const archivedDir = plant(ARCHIVED, 128);

  console.log('\nwiring');
  check('the channel path is the client channel', registered.channel === CHANNEL, String(registered.channel));
  check('the plugin no longer injects the shell service', inject.indexOf('shell') === -1, inject.join(','));
  check('the channel waits for the connection service', awaited.indexOf('connection') !== -1, awaited.join(' | '));
  check('the channel does not depend on webServer', awaited.indexOf('webServer') === -1, awaited.join(' | '));
  check(
    'the plugin listens for native workspace/session-deleted notifications',
    typeof listeners.get('workspace/session-deleted') === 'function',
    JSON.stringify([...listeners.keys()]),
  );

  // --- authorization -------------------------------------------------------
  // The channel admits any live Peer; this one deletes files, so the owner check
  // is the plugin's own job and has to be pinned.
  console.log('\nauthorization');
  const noPeer = await call('orphans', {}, { peer: null });
  check('a call with no peer is refused', noPeer.ok === false, JSON.stringify(noPeer));
  check('the refusal names authorization', noPeer.ok === false && noPeer.error.code === 'archived-session-delete/forbidden', JSON.stringify(noPeer));
  const remote = await call('delete', { sessionId: ARCHIVED }, { peer: REMOTE });
  check('a non-owner peer cannot delete', remote.ok === false, JSON.stringify(remote));
  check('a non-owner refusal does not touch the session', existsSync(archivedDir));

  console.log('\npayload guards');
  const unknown = await call('nope', {});
  check('an unknown endpoint is refused', unknown.ok === false && unknown.error.code === 'archived-session-delete/unknown-endpoint', JSON.stringify(unknown));
  const badShape = await call('inspect', 'not-an-object');
  check('a non-object payload is refused', badShape.ok === false && badShape.error.code === 'archived-session-delete/bad-payload', JSON.stringify(badShape));
  const huge = await call('inspect', { pad: 'z'.repeat(70 * 1024) });
  check('an oversized payload is refused', huge.ok === false && huge.error.code === 'archived-session-delete/too-large', JSON.stringify(huge).slice(0, 160));
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await call('orphans', {}, { signal: aborted.signal });
  check('a cancelled request is refused', cancelled.ok === false && cancelled.error.code === 'archived-session-delete/aborted', JSON.stringify(cancelled));

  console.log('\ninspect');
  const inspected = await call('inspect', { sessionId: ARCHIVED });
  check('answers ok', inspected.ok === true, JSON.stringify(inspected));
  const inspectedValue = inspected.ok === true ? inspected.value : null;
  check('locates the on-disk session dir', inspectedValue !== null && inspectedValue.dirs === 1, JSON.stringify(inspectedValue));
  check('locates the projcache record', inspectedValue !== null && inspectedValue.cache === 1, JSON.stringify(inspectedValue));
  check('does not modify anything', existsSync(archivedDir));

  const badId = await call('inspect', { sessionId: '../../etc' });
  check(
    'a path-like id is treated literally without escaping the home',
    badId.ok === true && badId.value.ok === true && badId.value.dirs === 0 && badId.value.cache === 0,
    JSON.stringify(badId),
  );

  console.log('\nfile cleanup endpoints');
  const staged = join(home, 'attachments', 'v1', 'tmp', 'old-upload');
  mkdirSync(join(home, 'attachments', 'v1', 'tmp'), { recursive: true });
  writeFileSync(staged, 'old');
  const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  utimesSync(staged, oldTime, oldTime);
  const cleanupPreview = await call('cleanupScan', { category: 'staging' });
  check('cleanupScan answers through the channel', cleanupPreview.ok === true && cleanupPreview.value.ok === true, JSON.stringify(cleanupPreview));
  check(
    'cleanupScan previews the expired staging file',
    cleanupPreview.ok === true && cleanupPreview.value.count === 1 && cleanupPreview.value.items[0].name === 'old-upload',
    JSON.stringify(cleanupPreview),
  );
  check('the cleanup preview leaves the file in place', existsSync(staged));
  const cleanupDelete = await call('cleanupDelete', { categories: ['staging'] });
  check('cleanupDelete answers ok and removes the file', cleanupDelete.ok === true && cleanupDelete.value.ok === true && !existsSync(staged), JSON.stringify(cleanupDelete));
  check('cleanupDelete reports deleted count and bytes', cleanupDelete.ok === true && cleanupDelete.value.deleted === 1 && cleanupDelete.value.bytes === 3, JSON.stringify(cleanupDelete));
  const badCleanup = await call('cleanupScan', { category: 'not-a-category' });
  check('an unknown cleanup category is a business failure', badCleanup.ok === true && badCleanup.value.ok === false, JSON.stringify(badCleanup));
  const remoteCleanup = await call('cleanupDelete', { categories: ['staging'] }, { peer: REMOTE });
  check('a non-owner peer cannot run file cleanup', remoteCleanup.ok === false && remoteCleanup.error.code === 'archived-session-delete/forbidden', JSON.stringify(remoteCleanup));

  console.log('\norphans');
  const orphans = await call('orphans', {});
  check('answers ok', orphans.ok === true, JSON.stringify(orphans));
  check('counts the scanned session', orphans.ok === true && orphans.value.scanned === 1, JSON.stringify(orphans.value));
  check('the archived session is not an orphan', orphans.ok === true && orphans.value.orphans.length === 0, JSON.stringify(orphans.value));

  console.log('\ndelete');
  const deleted = await call('delete', { sessionId: ARCHIVED });
  check('answers ok', deleted.ok === true, JSON.stringify(deleted));
  check('reports success', deleted.ok === true && deleted.value.ok === true, JSON.stringify(deleted.value));
  check('removes the data directory', !existsSync(archivedDir));
  check('drops the archive entry', registry.archivedSessionIds.indexOf(ARCHIVED) === -1);
  check('announces api-session/removed', emitted.length === 1 && emitted[0][0] === 'api-session/removed' && emitted[0][1] === ARCHIVED, JSON.stringify(emitted));
  check('reports the ordered steps', deleted.ok === true && Array.isArray(deleted.value.steps) && deleted.value.steps.length >= 3, JSON.stringify(deleted.ok === true ? deleted.value.steps : deleted));
  check('carries the liveness flag through the envelope', deleted.ok === true && typeof deleted.value.live === 'boolean', JSON.stringify(deleted.value));

  // --- subagent lineage over the channel -----------------------------------
  // `inspect` is what the UI asks when arming an ARCHIVED row, whose subagent
  // count the scan never sees, so its number has to be right.
  console.log('\nsubagent lineage');
  const PARENT = 'session-99990000-0000-4000-8000-0000000000aa';
  const CHILD = '99990000-0000-4000-8000-0000000000c1';
  const parentDir = plant(PARENT, 32);
  const childDir = plant(CHILD, 32, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });

  const lineageInspect = await call('inspect', { sessionId: PARENT });
  check(
    'inspect reports the subagent subtree behind a row',
    lineageInspect.ok === true && lineageInspect.value.subagents === 1,
    JSON.stringify(lineageInspect.value),
  );
  check('inspect names the lineage source', lineageInspect.ok === true && lineageInspect.value.lineage === 'disk', JSON.stringify(lineageInspect.value));

  const lineageOrphans = await call('orphans', {});
  const listed = lineageOrphans.ok === true ? lineageOrphans.value.orphans.map((o) => o.id) : [];
  check('the scan withholds a child of a listed parent', listed.indexOf(CHILD) === -1, JSON.stringify(listed));
  check('the scan still lists the family head', listed.indexOf(PARENT) !== -1, JSON.stringify(listed));
  check('the scan counts what it withheld', lineageOrphans.ok === true && lineageOrphans.value.withheld === 1, JSON.stringify(lineageOrphans.value));

  const lineageDelete = await call('delete', { sessionId: PARENT });
  check('the delete takes the child with it', lineageDelete.ok === true && !existsSync(childDir), JSON.stringify(lineageDelete.value));
  check('the delete reports the child count', lineageDelete.ok === true && lineageDelete.value.subagents === 1, JSON.stringify(lineageDelete.value));
  check('the parent is gone too', !existsSync(parentDir));
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nall checks passed' : '\n' + failures + ' check(s) failed');
process.exit(failures === 0 ? 0 : 1);
