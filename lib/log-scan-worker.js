/**
 * Worker-thread entry for `scanLogFiles` in log-scan.js.
 *
 * Each worker runs the same streaming validator/scanner as the sequential
 * fallback and returns only digest strings: no session content crosses back to
 * the host thread.
 */
import { parentPort } from 'node:worker_threads';
import { scanLogFile } from './log-scan.js';

if (parentPort === null) throw new Error('log-scan-worker must run inside a worker thread');

parentPort.on('message', async function (job) {
  try {
    const result = await scanLogFile(job.file, job.compressed);
    parentPort.postMessage({ ok: true, index: job.index, hashes: result.hashes, spillHashes: result.spillHashes });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error && error.message ? error.message : error) });
  }
});
