/**
 * release-check.mjs — verify a release and print its tarball integrity.
 *
 * Resolves a tag, commit or HEAD in this checkout, downloads the matching
 * GitHub codeload tarball twice, proves both downloads are byte-identical, and
 * prints the base64 SHA-512 integrity used in pnpm-lock.yaml. When the argument
 * is a `vX.Y.Z` tag it must point at that commit and match package.json's
 * version. Optional `--expected <integrity>` fails on a mismatch.
 *
 * Usage:
 *   node tools/release-check.mjs <tag|commit|HEAD> [--expected sha512-...]
 *
 * Read-only except for network access; no GitHub token is required.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = process.argv[2] || 'HEAD';
let expected = null;
const expectedAt = process.argv.indexOf('--expected');
if (expectedAt !== -1) {
  expected = process.argv[expectedAt + 1] || null;
  if (expected === null) throw new Error('--expected needs an integrity value');
}

function git(args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

const commit = git(['rev-parse', arg + '^{commit}']);
const pkg = JSON.parse(git(['show', commit + ':package.json']));
const tagObject = /^v\d+\.\d+\.\d+/.test(arg)
  ? git(['rev-parse', '--verify', 'refs/tags/' + arg])
  : null;
if (tagObject !== null) {
  if (git(['rev-parse', tagObject + '^{commit}']) !== commit) {
    throw new Error(arg + ' does not point at ' + commit);
  }
  if (arg !== 'v' + pkg.version) {
    throw new Error('tag ' + arg + ' does not match package version ' + pkg.version);
  }
}

const remote = (() => {
  try { return git(['remote', 'get-url', 'origin']); } catch { return ''; }
})();
const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
if (match === null) throw new Error('could not parse a GitHub owner/repo from origin: ' + remote);
const owner = match[1];
const name = match[2];
const url = `https://codeload.github.com/${owner}/${name}/tar.gz/${commit}`;

const downloads = [];
for (let index = 0; index < 2; index += 1) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error('tarball download failed: HTTP ' + response.status + ' ' + response.statusText);
  downloads.push(Buffer.from(await response.arrayBuffer()));
}
const hashes = downloads.map((buffer) => createHash('sha512').update(buffer).digest('base64'));
const deterministic = downloads[0].length === downloads[1].length && hashes[0] === hashes[1];
if (!deterministic) throw new Error('the two tarball downloads differ; integrity is not reproducible');
const integrity = 'sha512-' + hashes[0];
if (expected !== null && expected !== integrity) {
  throw new Error('integrity mismatch: expected ' + expected + ', got ' + integrity);
}

console.log(JSON.stringify({
  tag: tagObject !== null ? arg : null,
  tagObject: tagObject,
  commit: commit,
  version: pkg.version,
  url: url,
  bytes: downloads[0].length,
  deterministic: deterministic,
  integrity: integrity,
  enginesDsh: pkg.engines && pkg.engines.dsh !== undefined
    ? pkg.engines.dsh
    : null,
  expectedMatched: expected === null ? null : true,
}, null, 2));
