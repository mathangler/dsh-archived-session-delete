/**
 * browser-check.mjs — shared headless-Chrome/CDP driver for the real-browser tools.
 *
 * Launches Chrome with a throwaway profile, opens one page and returns helpers
 * built on the DevTools protocol: `send` for raw commands, `evaluate` for JS,
 * `waitFor` for polling, the attached `session`, collected page exceptions and
 * a synchronous `close()` that removes the profile and kills the browser. The
 * caller owns the page's fixtures and must call `close()` in a `finally`.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Launch headless Chrome and navigate one page.
 *
 * @param options - `{ chromePath, url, port, profilePrefix?, width?, height?, settleMs? }`.
 * @returns `{ send, evaluate, waitFor, settle, session, errors, close }`.
 */
export async function openBrowserPage(options) {
  const chromePath = options.chromePath;
  const url = options.url;
  const port = options.port;
  const profilePrefix = options.profilePrefix === undefined ? 'asdel-browser-' : options.profilePrefix;
  const width = options.width === undefined ? 1280 : options.width;
  const height = options.height === undefined ? 900 : options.height;
  const settleMs = options.settleMs === undefined ? 12000 : options.settleMs;
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });

  /** Page exceptions seen while the check runs. */
  const errors = [];
  let ws = null;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { if (ws !== null) ws.close(); } catch { /* best effort */ }
    try { chrome.kill(); } catch { /* best effort */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  try {
    let version = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (response.ok) { version = await response.json(); break; }
      } catch { /* retry */ }
      await settle(300);
    }
    if (version === null) throw new Error('devtools timeout');
    ws = await new Promise((resolve, reject) => {
      const socket = new WebSocket(version.webSocketDebuggerUrl);
      socket.addEventListener('open', () => resolve(socket), { once: true });
      socket.addEventListener('error', () => reject(new Error('websocket error')), { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message.result);
        pending.delete(message.id);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        errors.push(String(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text));
      }
    });
    const send = (method, params, sessionId) => {
      const id = nextId++;
      const payload = { id, method, params: params === undefined ? {} : params };
      if (sessionId !== undefined) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
      return new Promise((resolve) => pending.set(id, resolve));
    };
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const session = attached.sessionId;
    await send('Runtime.enable', {}, session);
    await send('Page.enable', {}, session);
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, session);
    await send('Page.navigate', { url }, session);
    await settle(settleMs);
    const evaluate = async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
      if (reply && reply.exceptionDetails) {
        throw new Error(String(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
      }
      return reply && reply.result ? reply.result.value : undefined;
    };
    const waitFor = async (expression, ms, label) => {
      const end = Date.now() + ms;
      for (;;) {
        const value = await evaluate(expression);
        if (value) return value;
        if (Date.now() >= end) throw new Error('timed out waiting for ' + label);
        await settle(250);
      }
    };
    return { send, evaluate, waitFor, settle, session, errors, close };
  } catch (error) {
    close();
    throw error;
  }
}
