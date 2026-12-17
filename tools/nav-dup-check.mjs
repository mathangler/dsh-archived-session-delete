/**
 * Nav-label duplication check — real browser, needs a running Harness.
 *
 * Guards the regression where DSH 0.2.2 added a `settings.section.icon`
 * sub-slot rendered BEFORE the label inside the nav cell. The plugin used to
 * strip its zero-width identity marker with `cell.querySelector('span')`,
 * which then hit the ICON seat and wrote the label into it, so one row read
 * "已归档会话已归档会话".
 *
 * The zero-width marker and the row-retiring MutationObserver were removed once
 * DSH 0.3.0 stopped shipping an archived-sessions section, so the surviving
 * guarantees are the rendered ones: one row, one label, an untouched icon seat.
 *
 * Assertions:
 *   1. exactly ONE nav cell carries the label;
 *   2. that cell's text contains the label exactly once (not doubled);
 *   3. the icon seat still holds an <svg>, i.e. was not replaced by text;
 *
 * Read-only. Launches its own throwaway Chrome profile and kills only that
 * process, so a browser the user already has open is untouched.
 *
 * Usage:
 *   node tools/nav-dup-check.mjs <url> <chrome>
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2];
const chromePath = process.argv[3];
const port = 9383;
const profile = mkdtempSync(join(tmpdir(), 'asdel-navdup-'));

const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });

let failures = 0;
function check(label, ok, detail) {
  if (ok) { console.log('  ok   ' + label); return; }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

async function waitForDevtools(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return await r.json(); } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('devtools never became ready');
}

const version = await waitForDevtools(20000);
const ws = await new Promise((resolve, reject) => {
  const s = new WebSocket(version.webSocketDebuggerUrl);
  s.addEventListener('open', () => resolve(s), { once: true });
  s.addEventListener('error', () => reject(new Error('ws error')), { once: true });
});
let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
});
const send = (method, params, sessionId) => {
  const id = nextId++;
  const p = { id, method, params: params ?? {} };
  if (sessionId !== undefined) p.sessionId = sessionId;
  ws.send(JSON.stringify(p));
  return new Promise((r) => pending.set(id, r));
};

const created = await send('Target.createTarget', { url: 'about:blank' });
const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
const session = attached.sessionId;
await send('Runtime.enable', {}, session);
await send('Page.enable', {}, session);
await send('Page.navigate', { url }, session);
await new Promise((r) => setTimeout(r, 14000));

async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (reply && reply.exceptionDetails) {
    throw new Error('page threw: ' + String(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
  }
  return reply && reply.result ? reply.result.value : undefined;
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('nav-label duplication check\n');

// Open Settings: the documented shortcut is Ctrl+Alt+, on 0.2.x; fall back to
// clicking a control whose label reads Settings/设置.
async function settingsOpen() {
  return evaluate(
    `(document.body.innerText || '').indexOf('通用设置') !== -1
     || (document.body.innerText || '').indexOf('General') !== -1`,
  );
}

await send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 3, key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188 }, session);
await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 3, key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188 }, session);
await settle(3000);

if (!(await settingsOpen())) {
  const byClick = await evaluate(`(async () => {
    const byAria = (re) => [...document.querySelectorAll('button')].find((b) => re.test(b.getAttribute('aria-label') || ''));
    const direct = byAria(/^设置$|^Settings$/i);
    if (direct) { direct.click(); return 'direct'; }
    const trigger = byAria(/账号菜单|account menu/i);
    if (!trigger) return 'no-trigger';
    trigger.click();
    await new Promise((r) => setTimeout(r, 1200));
    const item = [...document.querySelectorAll('button, [role="menuitem"], a')]
      .find((el) => /^设置|^Settings/i.test((el.textContent || '').trim()));
    if (!item) return 'no-menu-item';
    item.click();
    return 'menu';
  })()`);
  console.log('  settings opened by: ' + byClick);
  await settle(3000);
}

check('the Settings nav is on screen', await settingsOpen());

// Poll for the archived-sessions nav cell.
async function waitForCell(ms) {
  const end = Date.now() + ms;
  for (;;) {
    const n = await evaluate(`[...document.querySelectorAll('[class*="navCell"]')]
      .filter((n) => (n.textContent || '').indexOf('归档管理') !== -1 || (n.textContent || '').indexOf('Archived') !== -1).length`);
    if (n > 0) return n;
    if (Date.now() >= end) return 0;
    await settle(600);
  }
}
await waitForCell(15000);

const report = await evaluate(`(() => {
  const norm = (s) => String(s || '').replace(/\\u200b/g, '');
  const cells = [...document.querySelectorAll('[class*="navCell"]')].filter(
    (n) => norm(n.textContent).indexOf('归档管理') !== -1 || norm(n.textContent).indexOf('Archived') !== -1,
  );
  const rows = cells.map((cell) => {
    const text = norm(cell.textContent).trim();
    const icon = cell.querySelector('[class*="navIcon"]');
    const labelNode = cell.querySelector('[class*="navLabel"]');
    const labelText = norm(labelNode ? labelNode.textContent : '').trim();
    const needle = /归档管理/.test(text) ? '归档管理' : 'Archived sessions';
    const occurrences = text.split(needle).length - 1;
    return {
      text,
      occurrences,
      iconHasSvg: icon ? icon.querySelectorAll('svg').length > 0 : false,
      iconText: icon ? norm(icon.textContent).trim() : null,
      labelText,
    };
  });
  return JSON.stringify(rows, null, 1);
})()`);

const rows = JSON.parse(report);
console.log('  cells found: ' + rows.length);
for (const r of rows) console.log('    text=' + JSON.stringify(r.text) + ' occurrences=' + r.occurrences + ' iconSvg=' + r.iconHasSvg);

check('exactly one archived-sessions nav cell', rows.length === 1, JSON.stringify(rows.map((r) => r.text)));
if (rows.length >= 1) {
  const row = rows[0];
  check('the label appears exactly once in the row', row.occurrences === 1, JSON.stringify(row.text));
  check('the icon seat holds an svg, not the label text', row.iconHasSvg === true, JSON.stringify({ iconText: row.iconText }));
  check('no zero-width marker is left in the rendered label', row.text.indexOf('\u200b') === -1);
}

console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
ws.close();
chrome.kill();
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(failures === 0 ? 0 : 1);
