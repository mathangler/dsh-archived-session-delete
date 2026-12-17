/**
 * cleanup-check.mjs — real browser check of the File cleanup view.
 *
 * Plants one old candidate in every cleanup category under an isolated DSH
 * home (and, when given, an isolated temp root), drives the real page in
 * headless Chrome, and verifies the full scan → preview → select → confirm →
 * rescan flow. It also checks that both the Settings entry and the sidebar
 * entry render the shared Sessions/File cleanup switch.
 *
 * Usage:
 *   node tools/cleanup-check.mjs <url> <chrome> <dshHome> [spillRoot] [screenshot.png]
 *
 * Only run this against a throwaway DSH home and a host whose TEMP/TMP points at
 * spillRoot: it writes fixtures and permanently deletes the candidates it found.
 */
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const url = process.argv[2];
const chromePath = process.argv[3];
const dshHome = process.argv[4];
const spillRoot = process.argv[5] || tmpdir();
const shotPath = process.argv[6];
const port = 9362;
const profile = mkdtempSync(join(tmpdir(), 'asdel-cleanup-ui-'));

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
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, session);
await send('Page.navigate', { url }, session);
await new Promise((r) => setTimeout(r, 12000));

async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (reply && reply.exceptionDetails) {
    throw new Error('page threw: ' + String(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
  }
  return reply && reply.result ? reply.result.value : undefined;
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(expression, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await evaluate(expression);
    if (value) return value;
    if (Date.now() >= end) throw new Error('timed out waiting for ' + label);
    await settle(250);
  }
}

// --- fixtures -------------------------------------------------------------
const OLD = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
const writeAt = (path, data, old) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, data);
  if (old) utimesSync(path, OLD, OLD);
};
const digest = (text) => createHash('sha256').update(text).digest('hex');
const GONE = 'session-99990000-0000-4000-8000-000000000042';
const spillHash = createHash('sha256').update(GONE).digest('hex').slice(0, 12);
const spillDir = join(spillRoot, 'dsh-spill-CLEAN1', 'session-' + spillHash);
const spillFile = join(spillDir, 'tool-output.log');
const objectDigest = digest('cleanup-ui-old-object');
const objectPath = join(dshHome, 'attachments', 'v1', 'objects', objectDigest.slice(0, 2), objectDigest);
const freshDigest = digest('cleanup-ui-fresh-object');
const freshPath = join(dshHome, 'attachments', 'v1', 'objects', freshDigest.slice(0, 2), freshDigest);
const stagingOld = join(dshHome, 'attachments', 'v1', 'tmp', 'old-upload-ui');
const stagingFresh = join(dshHome, 'attachments', 'v1', 'tmp', 'fresh-upload-ui');
const pcOld = join(dshHome, 'storages', 'session_projcache', 'sessions', GONE + '.json');

try {
  writeAt(spillFile, 'old spill output', true);
  writeAt(objectPath, 'old orphan object', true);
  writeAt(freshPath, 'fresh orphan object', false);
  writeAt(stagingOld, 'old staging', true);
  writeAt(stagingFresh, 'fresh staging', false);
  writeAt(pcOld, '{}', true);
} catch (error) {
  console.log('could not plant fixtures: ' + error.message);
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(1);
}

/** Click the sidebar's 归档管理 entry. */
async function openSidebarPage() {
  const clicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /^(归档管理|Archived sessions)$/.test(String(x.getAttribute('aria-label') || '').replace(/\\u200b/g, '').trim()));
    if (!b) return 'not-found';
    b.click();
    return 'clicked';
  })()`);
  await settle(1600);
  return clicked;
}

/** Click a category card's primary button once its label matches. */
async function cardState(category) {
  return JSON.parse(await evaluate(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="${category}"]');
    if (!card) return JSON.stringify({ exists: false });
    const btn = [...card.querySelectorAll('button')].find((b) => b.classList.contains('asdel-clean-scan'));
    const summary = card.querySelector('.asdel-clean-summary');
    const blocked = card.querySelector('.asdel-clean-blocked');
    const checkbox = card.querySelector('input[type="checkbox"]');
    return JSON.stringify({
      exists: true,
      button: btn ? btn.textContent.trim() : null,
      summary: summary ? summary.textContent : null,
      blocked: blocked ? blocked.textContent : null,
      hasCheckbox: checkbox !== null,
      checked: checkbox ? checkbox.checked : false,
      hasDetails: card.querySelector('.asdel-link') !== null,
      detailsOpen: card.querySelector('.asdel-link') ? card.querySelector('.asdel-link').getAttribute('aria-expanded') : null,
    });
  })()`));
}

async function scanCategory(category) {
  const before = await cardState(category);
  if (!before.exists) throw new Error('missing card ' + category);
  await evaluate(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="${category}"]');
    const btn = [...card.querySelectorAll('button')].find((b) => b.classList.contains('asdel-clean-scan'));
    btn.click();
  })()`);
  await waitFor(
    `(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="${category}"]'); const b = card && card.querySelector('.asdel-clean-scan'); return b && /^(重新扫描|Scan again)$/.test(b.textContent.trim()); })()`,
    30000,
    'scan of ' + category,
  );
  return cardState(category);
}

console.log('file cleanup UI check\n');

// 1. Sidebar page and shared switch.
const opened = await openSidebarPage();
check('the sidebar entry could be clicked', opened === 'clicked', opened);
const initial = JSON.parse(await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  const tabs = root ? [...root.querySelectorAll('.asdel-tab')].map((b) => ({ text: b.textContent.trim(), selected: b.getAttribute('aria-selected') })) : [];
  return JSON.stringify({ tabs, section: root ? root.querySelector('.asdel-section') !== null : false, clean: root ? root.querySelector('.asdel-clean') !== null : false });
})()`));
check('the page shows two switch tabs', initial.tabs.length === 2 && initial.tabs[0].text === '会话清理' && initial.tabs[1].text === '文件清理', JSON.stringify(initial.tabs));
check('Sessions is the default tab', initial.tabs[0] && initial.tabs[0].selected === 'true' && initial.section === true && initial.clean === false, JSON.stringify(initial));

const switched = await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  const tabs = root ? [...root.querySelectorAll('.asdel-tab')] : [];
  if (tabs.length < 2) return 'no-tabs';
  tabs[1].click();
  return 'clicked';
})()`);
check('the File cleanup tab could be clicked', switched === 'clicked', switched);
await waitFor(`document.querySelector('.asdel-page .asdel-clean') !== null`, 3000, 'file cleanup view');
const layout = JSON.parse(await evaluate(`(() => {
  const root = document.querySelector('.asdel-page .asdel-clean');
  const cards = root ? [...root.querySelectorAll('.asdel-clean-card')].map((c) => c.getAttribute('data-clean-category')) : [];
  return JSON.stringify({ cards, tabs: root ? [...root.querySelectorAll('.asdel-tab')].map((b) => b.getAttribute('aria-selected')) : [] });
})()`));
check('the cleanup view has the four category cards', JSON.stringify(layout.cards) === JSON.stringify(['spill', 'projcache', 'attachments', 'staging']), JSON.stringify(layout));

// 2. Scan and preview every category.
const seen = {};
for (const category of ['spill', 'projcache', 'attachments', 'staging']) {
  const state = await scanCategory(category);
  seen[category] = state;
  check('scan of ' + category + ' lists its fixture', state.summary !== null && /发现 1 项/.test(state.summary) && state.hasCheckbox === true && state.blocked === null, JSON.stringify(state));
}
// Expand the spill details and assert the displayed name and metadata.
await evaluate(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="spill"]'); card.querySelector('.asdel-link').click(); })()`);
await settle(200);
const details = JSON.parse(await evaluate(`(() => {
  const card = document.querySelector('.asdel-clean-card[data-clean-category="spill"]');
  const item = card.querySelector('.asdel-clean-item');
  return JSON.stringify({ name: item ? item.querySelector('.asdel-clean-item-name').textContent : null, meta: item ? item.querySelector('.asdel-clean-item-meta').textContent : null });
})()`));
check('expanded details show the spill directory and its files', details.name === 'session-' + spillHash && /1 个文件/.test(details.meta || ''), JSON.stringify(details));
if (shotPath) {
  const shot = await send('Page.captureScreenshot', { format: 'png' }, session);
  if (shot && shot.data) {
    writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('  screenshot: ' + shotPath);
  }
}

// 3. Select every category, confirm, delete, and rescan.
for (const category of ['spill', 'projcache', 'attachments', 'staging']) {
  await evaluate(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="${category}"]'); card.querySelector('input[type="checkbox"]').click(); })()`);
  await settle(100);
}
/** Label and viewport rectangle of the footer's danger button. */
async function primaryState() {
  return JSON.parse(await evaluate(`(() => {
    const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger');
    if (!b) return JSON.stringify({ exists: false });
    const r = b.getBoundingClientRect();
    return JSON.stringify({ exists: true, label: b.textContent.trim(), x: r.x, y: r.y, width: r.width, height: r.height, disabled: b.disabled });
  })()`));
}
function sameRect(a, b) {
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01
    && Math.abs(a.width - b.width) < 0.01 && Math.abs(a.height - b.height) < 0.01;
}

const beforeArm = await primaryState();
check('the footer shows the selected-category count', beforeArm.exists && beforeArm.label === '删除所选（4 类）', JSON.stringify(beforeArm));
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); const m = document.querySelector('.asdel-clean-message'); return b && b.textContent.trim() === '确认删除所选' && m && /不可恢复/.test(m.textContent); })()`, 2000, 'confirmation prompt');
const armedState = await primaryState();
const confirmText = await evaluate(`document.querySelector('.asdel-clean-message').textContent`);
check('the confirmation says the delete is permanent', /不可恢复/.test(confirmText), confirmText);
check('arming the confirmation does not move or resize the danger button', sameRect(beforeArm, armedState), JSON.stringify({ beforeArm, armedState }));
const cancelState = JSON.parse(await evaluate(`(() => { const b = document.querySelector('.asdel-clean-slot-cancel .asdel-btn'); return JSON.stringify({ exists: b !== null, label: b ? b.textContent.trim() : null }); })()`));
check('the reserved cancel slot shows a Cancel button while armed', cancelState.exists === true && cancelState.label === '取消', JSON.stringify(cancelState));
await evaluate(`document.querySelector('.asdel-clean-slot-cancel .asdel-btn').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === '删除所选（4 类）'; })()`, 2000, 'cancel to disarm');
const disarmedState = await primaryState();
check('cancelling keeps the danger button in the same rectangle', sameRect(beforeArm, disarmedState), JSON.stringify({ beforeArm, disarmedState }));
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === '确认删除所选'; })()`, 2000, 'confirmation prompt again');
check('re-arming still leaves the danger button in place', sameRect(beforeArm, await primaryState()));
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const cards = [...document.querySelectorAll('.asdel-clean-card')]; return cards.length === 4 && cards.every((c) => { const b = c.querySelector('.asdel-clean-scan'); return b && /^(扫描|重新扫描)$/.test(b.textContent.trim()) && !/扫描中/.test(b.textContent); }); })() && document.querySelector('.asdel-clean-result') !== null`, 30000, 'cleanup completion and rescan');
await settle(300);
const result = JSON.parse(await evaluate(`(() => {
  const box = document.querySelector('.asdel-clean-result');
  const summaries = [...document.querySelectorAll('.asdel-clean-card')].map((c) => ({ cat: c.getAttribute('data-clean-category'), summary: c.querySelector('.asdel-clean-summary') ? c.querySelector('.asdel-clean-summary').textContent : null, blocked: c.querySelector('.asdel-clean-blocked') ? c.querySelector('.asdel-clean-blocked').textContent : null }));
  const footer = document.querySelector('.asdel-clean-footer');
  const afterFooter = box !== null && footer !== null && (footer.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return JSON.stringify({ text: box ? box.querySelector('.asdel-clean-result-text').textContent : null, ok: box ? box.classList.contains('asdel-clean-result-ok') : false, summaries, afterFooter });
})()`));
check('the result summary reports four deleted items', result.text !== null && /已删除 4 项/.test(result.text) && result.ok === true, JSON.stringify(result));
check('the result notice sits after the footer so its appearance cannot push the buttons', result.afterFooter === true, JSON.stringify(result));
check('all categories were rescanned to empty', result.summaries.every((s) => s.summary === '没有发现可清理项'), JSON.stringify(result.summaries));
check('deleted fixture files are gone', !existsSync(spillFile) && !existsSync(objectPath) && !existsSync(stagingOld) && !existsSync(pcOld));
check('fresh objects inside the grace period survive', existsSync(freshPath) && existsSync(stagingFresh));

// 3b. Result notice: close button plus auto-dismiss for success.
const closeControl = JSON.parse(await evaluate(`(() => {
  const close = document.querySelector('.asdel-clean-result .asdel-notice-close');
  return JSON.stringify({ exists: close !== null, label: close ? close.getAttribute('aria-label') : null, text: close ? close.textContent.trim() : null });
})()`));
check('the cleanup result has a close button', closeControl.exists === true && closeControl.label === '关闭提示' && closeControl.text === '×', JSON.stringify(closeControl));
await evaluate(`document.querySelector('.asdel-clean-result .asdel-notice-close').click()`);
await settle(150);
check('clicking the close button dismisses the result immediately', await evaluate(`document.querySelector('.asdel-clean-result') === null`));

// A second success run (one staging file) proves the timer auto-dismisses.
writeAt(stagingOld, 'old staging again', true);
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-scan').click()`);
await waitFor(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]'); const s = card && card.querySelector('.asdel-clean-summary'); const b = card && card.querySelector('.asdel-clean-scan'); return s && /发现 1 项/.test(s.textContent) && b && /^(重新扫描|Scan again)$/.test(b.textContent.trim()); })()`, 10000, 'second staging scan');
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] input[type="checkbox"]').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === '删除所选（1 类）'; })()`, 2000, 'one selected category');
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === '确认删除所选'; })()`, 2000, 'second confirmation');
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const box = document.querySelector('.asdel-clean-result'); return box !== null && /已删除 1 项/.test(box.querySelector('.asdel-clean-result-text').textContent); })()`, 15000, 'second cleanup result');
const secondText = await evaluate(`document.querySelector('.asdel-clean-result .asdel-clean-result-text').textContent`);
check('the second cleanup reports one deleted item', /已删除 1 项/.test(secondText) && !existsSync(stagingOld), String(secondText));
await settle(3600);
check('a successful cleanup result auto-dismisses after a few seconds', await evaluate(`document.querySelector('.asdel-clean-result') === null`));

// 4. Back to Sessions: the original section is still intact.
await evaluate(`(() => { const tabs = [...document.querySelectorAll('.asdel-page .asdel-tab')]; tabs[0].click(); })()`);
await settle(400);
const back = JSON.parse(await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  return JSON.stringify({ section: root ? root.querySelector('.asdel-section') !== null : false, search: root ? root.querySelector('.asdel-search input') !== null : false, clean: root ? root.querySelector('.asdel-clean') !== null : false });
})()`));
check('switching back restores the untouched Sessions view', back.section === true && back.search === true && back.clean === false, JSON.stringify(back));

// 5. Settings entry renders the same switch.
const shortcut = { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188, modifiers: 3 };
await send('Input.dispatchKeyEvent', { type: 'keyDown', ...shortcut }, session);
await send('Input.dispatchKeyEvent', { type: 'keyUp', ...shortcut }, session);
await settle(2000);
const settings = JSON.parse(await evaluate(`(() => {
  const cell = [...document.querySelectorAll('[class*="navCell"]')].find((c) => /^(归档管理|Archived sessions)$/.test(c.textContent.replace(/\\u200b/g, '').trim()));
  if (cell) cell.click();
  return JSON.stringify({ found: cell !== null, text: cell ? cell.textContent.trim() : null });
})()`));
check('the Settings nav row for the plugin exists', settings.found === true, JSON.stringify(settings));
await settle(900);
const settingsTabs = JSON.parse(await evaluate(`(() => {
  const tabs = [...document.querySelectorAll('.asdel-tabs .asdel-tab')].map((b) => b.textContent.trim());
  return JSON.stringify({ tabs, page: document.querySelectorAll('.asdel-tabs').length });
})()`));
check('Settings shows the same shared two-tab switch', settingsTabs.tabs.length === 2 && settingsTabs.tabs[0] === '会话清理' && settingsTabs.tabs[1] === '文件清理', JSON.stringify(settingsTabs));

check('no page exception was thrown', errors.length === 0, JSON.stringify(errors.slice(0, 3)));

// Cleanup any fixture that was not deleted by the UI (e.g. on failure).
for (const path of [spillDir, objectPath, freshPath, stagingOld, stagingFresh, pcOld]) {
  try { rmSync(path, { recursive: true, force: true }); } catch {}
}
console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
ws.close();
chrome.kill();
try { rmSync(profile, { recursive: true, force: true }); } catch {}
process.exit(failures === 0 ? 0 : 1);
