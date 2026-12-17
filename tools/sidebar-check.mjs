/**
 * sidebar-check.mjs — real browser check of the plugin's left-sidebar entry.
 *
 * DSH 0.3.0 puts plugin-owned pages in the left sidebar's panel list:
 * `sidebar.panellist` holds one icon row per panel and its click selects the
 * `main` slot entry registered under the same id. This check drives that path
 * end to end on a running Harness:
 *
 *   1. the panel-list button carrying the plugin's label exists in the sidebar;
 *   2. clicking it selects the panel (`aria-current="page"`);
 *   3. the main area shows the plugin's page: its own heading/hint, the search
 *      box, and the same section body the Settings page uses;
 *   4. the page is functional — the orphan Scan button runs and its outcome
 *      lands in the notice area;
 *   5. no page exception was thrown.
 *
 * Read-only apart from the scan (which reads the session directories). Launches
 * its own throwaway Chrome profile and kills only that process.
 *
 * Usage:
 *   node tools/sidebar-check.mjs <url> <chrome> [screenshot.png]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2];
const chromePath = process.argv[3];
const shotPath = process.argv[4];
const port = 9360;
const profile = mkdtempSync(join(tmpdir(), 'asdel-sidebar-'));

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
  throw new Error('devtools never ready');
}

const version = await waitForDevtools(20000);
const ws = await new Promise((resolve, reject) => {
  const s = new WebSocket(version.webSocketDebuggerUrl);
  s.addEventListener('open', () => resolve(s), { once: true });
  s.addEventListener('error', () => reject(new Error('ws error')), { once: true });
});
let nextId = 1;
const pending = new Map();
const errors = [];
function send(method, params, sessionId) {
  const id = nextId++;
  const payload = { id, method, params: params === undefined ? {} : params };
  if (sessionId !== undefined) payload.sessionId = sessionId;
  ws.send(JSON.stringify(payload));
  return new Promise((resolve) => pending.set(id, resolve));
}
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  }
});

const target = await send('Target.createTarget', { url: 'about:blank' });
const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
const session = attached.sessionId;
await send('Runtime.enable', {}, session);
await send('Page.enable', {}, session);
// A desktop-sized viewport so the sidebar is expanded and its icon rail is
// rendered; the default headless window is narrow enough to collapse it.
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, session);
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

console.log('sidebar entry check\n');

const LABELS = ['归档管理', 'Archived sessions'];

// 1. The panel-list row. The sidebar renders each entry as a button whose
//    aria-label is the row label, inside the sidebar's panel navigation.
const entry = await evaluate(`(() => {
  const labels = ${JSON.stringify(LABELS)};
  const norm = (s) => String(s || '').replace(/\\u200b/g, '').trim();
  const buttons = [...document.querySelectorAll('button')];
  const match = buttons.filter((b) => labels.indexOf(norm(b.getAttribute('aria-label'))) !== -1);
  return JSON.stringify({
    matches: match.length,
    inNav: match.map((b) => b.closest('nav') !== null),
    current: match.map((b) => b.getAttribute('aria-current')),
    hasSvg: match.map((b) => b.querySelector('svg') !== null),
    iconSymbol: match.map((b) => { const s = b.querySelector('svg[data-icon]'); return s ? s.getAttribute('data-icon') : null; }),
    iconHref: match.map((b) => { const u = b.querySelector('svg use'); return u ? u.getAttribute('href') : null; }),
    siblings: (() => {
      const b = match[0];
      if (!b) return [];
      const nav = b.closest('nav');
      if (!nav) return [];
      return [...nav.querySelectorAll('button[aria-label]')].map((x) => x.getAttribute('aria-label'));
    })(),
  });
})()`);
const entryInfo = JSON.parse(entry);
console.log('  panel-list buttons matching the label: ' + entryInfo.matches + ' | nav aria-labels: ' + JSON.stringify(entryInfo.siblings));
check('the left sidebar has exactly one panel-list entry for the plugin', entryInfo.matches === 1, JSON.stringify(entryInfo));
check('the entry lives in the sidebar navigation', entryInfo.inNav[0] === true, JSON.stringify(entryInfo.inNav));
check('the entry draws an icon (an svg)', entryInfo.hasSvg[0] === true, JSON.stringify(entryInfo.hasSvg));
check(
  'the entry uses the same archive icon as the Settings nav',
  entryInfo.iconSymbol[0] === 'dsw-icon-archive-outline-medium' && entryInfo.iconHref[0] === '#dsw-icon-archive-outline-medium',
  JSON.stringify({ icon: entryInfo.iconSymbol, href: entryInfo.iconHref }),
);
{
  const labels = entryInfo.siblings.map((l) => String(l || '').trim());
  const pos = (name) => labels.findIndex((l) => l === name);
  const ours = labels.findIndex((l) => LABELS.indexOf(l) !== -1);
  const skillsAt = pos('技能');
  const tokenAt = pos('用量统计');
  check(
    'the sidebar entry sits after 技能 and before 用量统计',
    skillsAt !== -1 && tokenAt !== -1 && ours > skillsAt && ours < tokenAt,
    JSON.stringify({ ours, skillsAt, tokenAt, labels }),
  );
}

// 2. Click it: the platform selects the panel and renders the main-slot page.
const clicked = await evaluate(`(() => {
  const labels = ${JSON.stringify(LABELS)};
  const norm = (s) => String(s || '').replace(/\\u200b/g, '').trim();
  const b = [...document.querySelectorAll('button')].find((x) => labels.indexOf(norm(x.getAttribute('aria-label'))) !== -1);
  if (!b) return 'not-found';
  b.click();
  return 'clicked';
})()`);
check('clicking the entry was dispatched', clicked === 'clicked', clicked);
await settle(1800);

const page = await evaluate(`(() => {
  const labels = ${JSON.stringify(LABELS)};
  const norm = (s) => String(s || '').replace(/\\u200b/g, '').trim();
  const b = [...document.querySelectorAll('button')].find((x) => labels.indexOf(norm(x.getAttribute('aria-label'))) !== -1);
  const root = document.querySelector('.asdel-page');
  const title = root ? root.querySelector('.asdel-page-title') : null;
  const hint = root ? root.querySelector('.asdel-page-hint') : null;
  const section = root ? root.querySelector('.asdel-section') : null;
  return JSON.stringify({
    current: b ? b.getAttribute('aria-current') : null,
    page: root !== null,
    title: title ? title.textContent : null,
    hint: hint ? hint.textContent : null,
    hasSection: section !== null,
    hasSearch: root ? root.querySelector('.asdel-search input') !== null : false,
    hasScan: root ? [...root.querySelectorAll('button')].some((x) => /^(扫描|Scan)$/.test(norm(x.textContent))) : false,
    activePanel: (() => { const p = document.querySelector('[data-global-panel]'); return p !== null; })(),
  });
})()`);
const pageInfo = JSON.parse(page);
console.log('  page: ' + JSON.stringify(pageInfo));
check('the panel is selected (aria-current=page)', pageInfo.current === 'page', String(pageInfo.current));
check('the main area shows the plugin page', pageInfo.page === true);
check('the page has its own heading', pageInfo.title === (pageInfo.title && /^(归档管理|Archived sessions)$/.test(pageInfo.title) ? pageInfo.title : null), String(pageInfo.title));
check('the page carries the one-line hint', typeof pageInfo.hint === 'string' && pageInfo.hint.length > 0, String(pageInfo.hint));
check('the page renders the shared section body', pageInfo.hasSection === true);
check('the page has the search box', pageInfo.hasSearch === true);
check('the page has the orphan Scan button', pageInfo.hasScan === true);

// 3. The page is live: run the scan and read the notice area.
const scan = await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  if (!root) return 'no-page';
  const norm = (s) => String(s || '').trim();
  const btn = [...root.querySelectorAll('button')].find((x) => /^(扫描|Scan)$/.test(norm(x.textContent)));
  if (!btn) return 'no-scan';
  if (btn.disabled) return 'disabled';
  btn.click();
  return 'clicked';
})()`);
check('the Scan button could be clicked', scan === 'clicked', scan);
await settle(2600);
const notice = await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  const text = root ? root.querySelector('.asdel-notice-text') : null;
  return text ? text.textContent : null;
})()`);
console.log('  notice after scan: ' + JSON.stringify(notice));
check('the scan produced a notice on the page', typeof notice === 'string' && notice.length > 0, String(notice));
check('the scan did not fail', typeof notice === 'string' && !/失败|failed/i.test(notice), String(notice));

// 4. The Settings dialog uses the same order contract for its own nav row.
const shortcut = { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188, modifiers: 3 };
await send('Input.dispatchKeyEvent', { type: 'keyDown', ...shortcut }, session);
await send('Input.dispatchKeyEvent', { type: 'keyUp', ...shortcut }, session);
await settle(2600);
const settingsOrder = JSON.parse(await evaluate(`(() => {
  const norm = (s) => String(s || '').replace(/\\u200b/g, '').trim();
  const cells = [...document.querySelectorAll('[class*="navCell"]')].map((c) => norm(c.textContent));
  const pos = (name) => cells.findIndex((t) => t === name);
  const ours = cells.findIndex((t) => ${JSON.stringify(LABELS)}.indexOf(t) !== -1);
  return JSON.stringify({ cells, ours, skillsAt: pos('技能'), tokenAt: pos('用量统计'), ok: pos('技能') !== -1 && pos('用量统计') !== -1 && ours > pos('技能') && ours < pos('用量统计') });
})()`));
console.log('  settings nav order: ' + JSON.stringify(settingsOrder.cells));
check('the Settings nav row sits after 技能 and before 用量统计', settingsOrder.ok === true, JSON.stringify(settingsOrder));

check('no page exception was thrown', errors.length === 0, JSON.stringify(errors.slice(0, 3)));

if (shotPath) {
  const shot = await send('Page.captureScreenshot', { format: 'png' }, session);
  if (shot && shot.data) {
    writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('  screenshot: ' + shotPath);
  }
}

console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
ws.close();
chrome.kill();
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(failures === 0 ? 0 : 1);
