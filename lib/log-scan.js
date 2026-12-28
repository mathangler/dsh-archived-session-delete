/**
 * Streaming JSONL session-log scanner used by the attachment and spill reachability pass.
 *
 * Each non-empty line must be valid JSON and is searched for
 * `sha256:<64 hex>` tokens and spill-directory names `session-<12 hex>`.
 * A malformed or unreadable log throws: cleanup must fail closed rather than
 * silently omitting references. Compression is zstd, with plain JSONL accepted
 * for older homes.
 *
 * Large scans are spread across a bounded worker pool; each worker runs the
 * same `scanLogFile` function, so results are identical to the sequential path.
 * Worker infrastructure is optional: if threads cannot be started the caller
 * gets a sequential result instead of a failure.
 */
import { createReadStream } from 'node:fs';
import { availableParallelism, cpus } from 'node:os';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Worker } from 'node:worker_threads';
import * as nodeZlib from 'node:zlib';

/** Upper bound on scan threads; leaves cores free for the DSH host itself. */
const MAX_SCAN_WORKERS = 8;

/** Refuse pathological newline-free logs instead of buffering without bound. */
const MAX_LOG_LINE_CHARS = 32 * 1024 * 1024;

/** Marker property for failures raised by a worker's scan (not by its plumbing). */
function scanFailure(message) {
  const error = new Error(message);
  error.code = 'DSH_ASDEL_LOG_SCAN_ERROR';
  return error;
}

/** Marker property for worker-pool infrastructure failures. */
function workerFailure(message) {
  const error = new Error(message);
  error.code = 'DSH_ASDEL_WORKER_FAILURE';
  return error;
}

/**
 * Validate and scan one JSONL session log without buffering the whole log.
 * @param file - absolute path to one session log.
 * @param compressed - whether the file is zstd-framed.
 * @returns `{ hashes, spillHashes }`: distinct lowercase attachment digests and
 *   distinct 12-hex spill directory hashes referenced by the log.
 */
export async function scanLogFile(file, compressed) {
  const raw = createReadStream(file);
  const streams = [raw];
  let source = raw;
  let forwardRawError;
  try {
    if (compressed) {
      if (typeof nodeZlib.createZstdDecompress !== 'function') {
        throw new Error('zstd decompression is unavailable in this Node runtime');
      }
      const inflate = nodeZlib.createZstdDecompress();
      streams.push(inflate);
      // A pipe does not forward source errors. Without this listener a missing
      // or unreadable compressed log raises an unhandled 'error' on `raw` and
      // terminates the whole DSH host process.
      forwardRawError = function (error) {
        if (!inflate.destroyed) inflate.destroy(error);
      };
      raw.on('error', forwardRawError);
      source = raw.pipe(inflate);
    }
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let lineNumber = 0;
    let records = 0;
    const found = new Set();
    const spillFound = new Set();
    const consumeLine = function (rawLine) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.trim() === '') return;
      if (line.length > MAX_LOG_LINE_CHARS) {
        throw new Error('log line exceeds ' + MAX_LOG_LINE_CHARS + ' characters in ' + basename(file));
      }
      lineNumber += 1;
      try {
        JSON.parse(line);
      } catch (error) {
        throw new Error('invalid JSON at line ' + lineNumber + ' of ' + basename(file));
      }
      records += 1;
      const pattern = /sha256:([0-9a-fA-F]{64})/g;
      let match;
      while ((match = pattern.exec(line)) !== null) found.add(match[1].toLowerCase());
      const spillPattern = /session-([0-9a-f]{12})(?![0-9a-f])/g;
      while ((match = spillPattern.exec(line)) !== null) spillFound.add(match[1]);
    };
    for await (const chunk of source) {
      pending += decoder.write(chunk);
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        consumeLine(line);
      }
      if (pending.length > MAX_LOG_LINE_CHARS) {
        throw new Error('log line exceeds ' + MAX_LOG_LINE_CHARS + ' characters in ' + basename(file));
      }
    }
    pending += decoder.end();
    if (pending !== '') consumeLine(pending);
    if (records === 0) {
      throw new Error('session log ' + basename(file) + ' contains no JSON records');
    }
    return { hashes: [...found], spillHashes: [...spillFound] };
  } finally {
    if (forwardRawError !== undefined) raw.removeListener('error', forwardRawError);
    for (const stream of streams) stream.destroy();
  }
}

/** Sequential in-process fallback. @returns a Map from file to scan result. */
async function scanSequential(tasks) {
  const results = new Map();
  for (const task of tasks) {
    try {
      results.set(task.file, await scanLogFile(task.file, task.compressed));
    } catch (error) {
      throw scanFailure(String(error && error.message ? error.message : error));
    }
  }
  return results;
}

/** Scan tasks across a bounded pool of worker threads. */
async function scanWithWorkers(tasks, width) {
  const workerUrl = new URL('./log-scan-worker.js', import.meta.url);
  const results = new Map();
  const workers = [];
  let next = 0;
  let completed = 0;
  let settled = false;
  try {
    await new Promise(function (resolve, reject) {
      const finish = function (error) {
        if (settled) return;
        settled = true;
        for (const worker of workers) worker.terminate().catch(function () {});
        if (error) reject(error);
        else resolve();
      };
      const feed = function (worker) {
        if (settled || next >= tasks.length) return;
        const task = tasks[next];
        next += 1;
        worker.postMessage({ index: task.index, file: task.file, compressed: task.compressed });
      };
      for (let index = 0; index < width; index += 1) {
        let worker;
        try {
          // Do not inherit host CLI flags (for example `--input-type=module`);
          // this file is plain ESM and needs no custom loader in the worker.
          worker = new Worker(workerUrl, { execArgv: [] });
        } catch (error) {
          finish(workerFailure('could not start a log scan worker: ' + String(error && error.message ? error.message : error)));
          return;
        }
        workers.push(worker);
        worker.on('message', function (message) {
          if (settled) return;
          if (message === null || typeof message !== 'object') {
            finish(workerFailure('a log scan worker returned a malformed message'));
            return;
          }
          if (message.ok !== true) {
            finish(scanFailure(String(message.error || 'a log scan worker failed')));
            return;
          }
          const file = tasks[message.index] && tasks[message.index].file;
          if (file === undefined || !Array.isArray(message.hashes) || !Array.isArray(message.spillHashes)) {
            finish(workerFailure('a log scan worker returned malformed results'));
            return;
          }
          results.set(file, { hashes: message.hashes, spillHashes: message.spillHashes });
          completed += 1;
          if (completed === tasks.length) {
            finish();
            return;
          }
          feed(worker);
        });
        worker.on('error', function (error) {
          finish(workerFailure('a log scan worker failed: ' + String(error && error.message ? error.message : error)));
        });
        worker.on('exit', function (code) {
          if (!settled && completed < tasks.length) {
            finish(workerFailure('a log scan worker exited before finishing (code ' + String(code) + ')'));
          }
        });
        feed(worker);
      }
    });
  } catch (error) {
    if (error && error.code === 'DSH_ASDEL_LOG_SCAN_ERROR') throw error;
    if (error && error.code === 'DSH_ASDEL_WORKER_FAILURE') return await scanSequential(tasks);
    throw error;
  }
  return results;
}

/**
 * Scan a list of log tasks. Uses a bounded worker pool when more than one task
 * exists and threads are available; falls back to sequential in-process work.
 * @param tasks - `{ file, compressed }[]`.
 * @returns a Map from absolute file path to `{ hashes, spillHashes }`.
 */
export async function scanLogFiles(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return new Map();
  for (let index = 0; index < tasks.length; index += 1) tasks[index].index = index;
  const cores = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
  const width = Math.min(MAX_SCAN_WORKERS, Math.max(1, cores), tasks.length);
  if (width < 2 || process.env.DSH_ASDEL_SINGLE_THREAD === '1') return await scanSequential(tasks);
  return await scanWithWorkers(tasks, width);
}
