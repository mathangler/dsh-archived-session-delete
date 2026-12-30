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
 *   node tools/cleanup-check.mjs <url> <chrome> <dshHome> [spillRoot] [screenshot.png] [zh|en]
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
  readdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const url = process.argv[2];
const chromePath = process.argv[3];
const dshHome = process.argv[4];
const spillRoot = process.argv[5] || tmpdir();
const shotPath = process.argv[6];
const lang = process.argv[7] === 'en' ? 'en' : 'zh';
const STRINGS = {
  zh: {
    tabSessions: '会话清理',
    tabFiles: '文件清理',
    rescan: '重新扫描',
    found1: '发现 1 项',
    nothing: '没有发现可清理项',
    oneFile: '1 个文件',
    threeDays: '3天',
    delete4: '删除所选（4 类）',
    delete3: '删除所选（3 类）',
    delete1: '删除所选（1 类）',
    confirmYes: '确认删除所选',
    confirmNeedle: '不可恢复',
    cancel: '取消',
    result4: '已删除 4 项',
    result1: '已删除 1 项',
    closeLabel: '关闭提示',
    scanAll: '扫描全部',
    selectAll: '清理全部可清理项',
  },
  en: {
    tabSessions: 'Sessions',
    tabFiles: 'File cleanup',
    rescan: 'Scan again',
    found1: '1 item(s)',
    nothing: 'Nothing to clean',
    oneFile: '1 file(s)',
    threeDays: '3d',
    delete4: 'Delete selected (4)',
    delete3: 'Delete selected (3)',
    delete1: 'Delete selected (1)',
    confirmYes: 'Delete selected',
    confirmNeedle: 'cannot be undone',
    cancel: 'Cancel',
    result4: 'deleted 4 item(s)',
    result1: 'deleted 1 item(s)',
    closeLabel: 'Dismiss notice',
    scanAll: 'Scan all',
    selectAll: 'Clean all eligible',
  },
}[lang];
const port = 9362;
const profile = mkdtempSync(join(tmpdir(), 'asdel-cleanup-ui-'));

const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });

let activeWs = null;
const fixturePaths = [];
let resourcesCleaned = false;
function cleanupResources() {
  if (resourcesCleaned) return;
  resourcesCleaned = true;
  try { if (activeWs !== null) activeWs.close(); } catch {}
  try { chrome.kill(); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  for (const path of fixturePaths) {
    try { rmSync(path, { recursive: true, force: true }); } catch {}
  }
}
process.on('exit', cleanupResources);
process.on('uncaughtException', (error) => { console.error(error); cleanupResources(); process.exit(1); });
process.on('unhandledRejection', (error) => { console.error(error); cleanupResources(); process.exit(1); });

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
activeWs = ws;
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
// The plugin now only cleans the current host's live spillStore root. A fresh
// throwaway host creates one random `dsh-spill-XXXXXX` root at boot; use the
// newest one present in the isolated temp directory rather than inventing a
// root the plugin would (correctly) refuse to touch.
const spillRootEntries = existsSync(spillRoot)
  ? readdirSync(spillRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^dsh-spill-[A-Za-z0-9]{6}$/.test(entry.name))
  : [];
if (spillRootEntries.length === 0) {
  console.error('cleanup-check: no dsh-spill-* root found under ' + spillRoot + '; is the throwaway host running?');
  process.exit(1);
}
const activeSpillRoot = spillRootEntries
  .map((entry) => ({ path: join(spillRoot, entry.name), mtime: statSync(join(spillRoot, entry.name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime)[0].path;
const spillDir = join(activeSpillRoot, 'session-' + spillHash);
const spillFile = join(spillDir, 'tool-output.log');
const objectDigest = digest('cleanup-ui-old-object');
const objectPath = join(dshHome, 'attachments', 'v1', 'objects', objectDigest.slice(0, 2), objectDigest);
const freshDigest = digest('cleanup-ui-fresh-object');
const freshPath = join(dshHome, 'attachments', 'v1', 'objects', freshDigest.slice(0, 2), freshDigest);
const stagingOld = join(dshHome, 'attachments', 'v1', 'tmp', 'old-upload-ui');
const stagingFresh = join(dshHome, 'attachments', 'v1', 'tmp', 'fresh-upload-ui');
const pcOld = join(dshHome, 'storages', 'session_projcache', 'sessions', GONE + '.json');
fixturePaths.push(spillDir, objectPath, freshPath, stagingOld, stagingFresh, pcOld);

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
    `(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="${category}"]'); const b = card && card.querySelector('.asdel-clean-scan'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)}; })()`,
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
  const panels = root ? [...root.querySelectorAll('.asdel-tabpanel')] : [];
  return JSON.stringify({
    tabs,
    panels: panels.length,
    section: panels.length === 2 && panels[0].querySelector('.asdel-section') !== null,
    cleanMounted: panels.length === 2 && panels[1].querySelector('.asdel-clean') !== null,
    filesHidden: panels.length === 2 ? panels[1].hidden : null,
    sessionsHidden: panels.length === 2 ? panels[0].hidden : null,
  });
})()`));
check('the page shows two switch tabs', initial.tabs.length === 2 && initial.tabs[0].text === STRINGS.tabSessions && initial.tabs[1].text === STRINGS.tabFiles, JSON.stringify(initial.tabs));
check('Sessions is the default visible tab while the file view stays mounted hidden', initial.tabs[0] && initial.tabs[0].selected === 'true' && initial.section === true && initial.cleanMounted === true && initial.filesHidden === true && initial.sessionsHidden === false, JSON.stringify(initial));

const switched = await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  const tabs = root ? [...root.querySelectorAll('.asdel-tab')] : [];
  if (tabs.length < 2) return 'no-tabs';
  tabs[1].click();
  return 'clicked';
})()`);
check('the File cleanup tab could be clicked', switched === 'clicked', switched);
await waitFor(`(() => { const panels = [...document.querySelectorAll('.asdel-page .asdel-tabpanel')]; return panels.length === 2 && panels[1].hidden === false; })()`, 3000, 'file cleanup view');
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
  check('scan of ' + category + ' lists its fixture', state.summary !== null && state.summary.includes(STRINGS.found1) && state.hasCheckbox === true && state.blocked === null, JSON.stringify(state));
}
const styles = JSON.parse(await evaluate(`(() => {
  const button = document.querySelector('.asdel-clean-toolbar .asdel-btn');
  const buttonStyle = getComputedStyle(button);
  const buttonRect = button.getBoundingClientRect();
  const tabs = document.querySelector('.asdel-page .asdel-tabs');
  const tabsStyle = getComputedStyle(tabs);
  const tab = document.querySelector('.asdel-page .asdel-tab');
  const tabStyle = getComputedStyle(tab);
  const card = document.querySelector('.asdel-clean-card');
  const cardStyle = getComputedStyle(card);
  const checkbox = document.querySelector('.asdel-clean-check input');
  const checkboxStyle = getComputedStyle(checkbox);
  const checkboxRect = checkbox.getBoundingClientRect();
  const probeRadius = (token, fallback) => {
    const element = document.createElement('div');
    element.style.position = 'absolute';
    element.style.visibility = 'hidden';
    element.style.borderRadius = 'var(' + token + ', ' + fallback + ')';
    document.body.appendChild(element);
    const value = getComputedStyle(element).borderRadius;
    element.remove();
    return value;
  };
  return JSON.stringify({
    expected: {
      sm: probeRadius('--dsw-radius-sm', '8px'),
      md: probeRadius('--dsw-radius-md', '12px'),
      xl: probeRadius('--dsw-radius-xl', '20px'),
      xs: probeRadius('--dsw-radius-xs', '4px'),
    },
    button: { height: buttonRect.height, radius: buttonStyle.borderRadius, fontSize: buttonStyle.fontSize, paddingLeft: buttonStyle.paddingLeft, boxShadow: buttonStyle.boxShadow },
    tabs: { radius: tabsStyle.borderRadius, indicator: tabs.querySelector('.asdel-tabs-indicator') !== null },
    tab: { fontSize: tabStyle.fontSize, lineHeight: tabStyle.lineHeight, fontWeight: tabStyle.fontWeight, height: tab.getBoundingClientRect().height },
    card: { radius: cardStyle.borderRadius, borderStyle: cardStyle.borderTopStyle },
    checkbox: { appearance: checkboxStyle.appearance, width: checkboxRect.width, height: checkboxRect.height, radius: checkboxStyle.borderRadius },
  });
})()`));
check(
  'buttons use the DSH compact outline geometry and radius token',
  Math.abs(styles.button.height - 28) < 0.01 && styles.button.radius === styles.expected.sm
    && styles.button.fontSize === '12px' && styles.button.paddingLeft === '10px'
    && styles.button.boxShadow.includes('inset'),
  JSON.stringify({ actual: styles.button, expectedRadius: styles.expected.sm }),
);
check(
  'the tabs use the DSH segmented-control geometry and radius token',
  styles.tabs.radius === styles.expected.md && styles.tabs.indicator === true
    && styles.tab.fontSize === '13px' && styles.tab.lineHeight === '20px'
    && styles.tab.fontWeight === '500' && Math.abs(styles.tab.height - 28) < 0.01,
  JSON.stringify({ tabs: styles.tabs, tab: styles.tab, expectedRadius: styles.expected.md }),
);
check(
  'cards and checkboxes use the DSH settings surface and control tokens',
  styles.card.radius === styles.expected.xl && styles.card.borderStyle === 'solid'
    && styles.checkbox.appearance === 'none'
    && Math.abs(styles.checkbox.width - 16) < 0.01 && Math.abs(styles.checkbox.height - 16) < 0.01
    && styles.checkbox.radius === styles.expected.xs,
  JSON.stringify({ card: styles.card, checkbox: styles.checkbox, expected: styles.expected }),
);
// Expand the spill details and assert the displayed name and metadata.
await evaluate(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="spill"]'); card.querySelector('.asdel-link').click(); })()`);
await settle(200);
const details = JSON.parse(await evaluate(`(() => {
  const card = document.querySelector('.asdel-clean-card[data-clean-category="spill"]');
  const item = card.querySelector('.asdel-clean-item');
  return JSON.stringify({ name: item ? item.querySelector('.asdel-clean-item-name').textContent : null, meta: item ? item.querySelector('.asdel-clean-item-meta').textContent : null });
})()`));
check(
  'expanded details show the spill directory, its files and its last-modified time',
  details.name === 'session-' + spillHash
    && String(details.meta || '').includes(STRINGS.oneFile)
    && String(details.meta || '').includes(STRINGS.threeDays),
  JSON.stringify(details),
);
if (shotPath) {
  const shot = await send('Page.captureScreenshot', { format: 'png' }, session);
  if (shot && shot.data) {
    writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('  screenshot: ' + shotPath);
  }
}

// Switching tabs must not unmount either view: scan results stay intact.
await evaluate(`[...document.querySelectorAll('.asdel-page .asdel-tab')][0].click()`);
await settle(250);
await evaluate(`[...document.querySelectorAll('.asdel-page .asdel-tab')][1].click()`);
await settle(250);
const preserved = await cardState('spill');
check('switching tabs preserves scan results and expanded details', preserved.summary !== null && preserved.summary.includes(STRINGS.found1) && preserved.detailsOpen === 'true', JSON.stringify(preserved));

// One-click scan all uses a single request and keeps all four previews fresh.
const toolbar = JSON.parse(await evaluate(`(() => {
  const scanAll = document.querySelector('.asdel-clean-scan-all');
  const selectAll = document.querySelector('.asdel-clean-select-all');
  return JSON.stringify({ scanAll: scanAll ? scanAll.textContent.trim() : null, selectAll: selectAll ? selectAll.textContent.trim() : null });
})()`));
check('the cleanup toolbar exposes Scan all and Clean all eligible', toolbar.scanAll === STRINGS.scanAll && toolbar.selectAll === STRINGS.selectAll, JSON.stringify(toolbar));
await evaluate(`document.querySelector('.asdel-clean-scan-all').click()`);
await waitFor(`(() => { const cards = [...document.querySelectorAll('.asdel-clean-card')]; return cards.length === 4 && cards.every((c) => { const b = c.querySelector('.asdel-clean-scan'); const s = c.querySelector('.asdel-clean-summary'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)} && s && s.textContent.includes(${JSON.stringify(STRINGS.found1)}); }); })()`, 30000, 'scan all categories');
const afterScanAll = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.asdel-clean-card')].map((c) => ({ cat: c.getAttribute('data-clean-category'), summary: c.querySelector('.asdel-clean-summary') ? c.querySelector('.asdel-clean-summary').textContent : null, checked: c.querySelector('input[type="checkbox"]') ? c.querySelector('input[type="checkbox"]').checked : null })))`));
check('Scan all refreshes every category preview', afterScanAll.length === 4 && afterScanAll.every((c) => c.summary && c.summary.includes(STRINGS.found1) && c.checked === false), JSON.stringify(afterScanAll));

// One-click select-all-eligible enters the normal confirmation step.
await evaluate(`document.querySelector('.asdel-clean-select-all').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)}; })()`, 2000, 'bulk select enters confirmation');
const bulkSelected = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.asdel-clean-card input[type="checkbox"]')].map((c) => c.checked))`));
check('Clean all eligible selects all four eligible categories and arms confirmation', bulkSelected.length === 4 && bulkSelected.every(Boolean), JSON.stringify(bulkSelected));
await evaluate(`document.querySelector('.asdel-clean-slot-cancel .asdel-btn').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.delete4)}; })()`, 2000, 'bulk cancel to disarm');

// 3. Confirm, delete, and rescan using the bulk-selected categories.
/** Label and viewport rectangle of the footer's danger button. */
async function primaryState() {
  return JSON.parse(await evaluate(`(() => {
    const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger');
    if (!b) return JSON.stringify({ exists: false });
    const r = b.getBoundingClientRect();
    return JSON.stringify({ exists: true, label: b.textContent.trim(), x: r.x, y: r.y, width: r.width, height: r.height, disabled: b.disabled, solid: b.classList.contains('asdel-btn-danger-solid'), background: getComputedStyle(b).backgroundColor });
  })()`));
}
function sameRect(a, b) {
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01
    && Math.abs(a.width - b.width) < 0.01 && Math.abs(a.height - b.height) < 0.01;
}

// Arming then rescanning one category must disarm and clear that category's
// stale selection instead of leaving an enabled confirm with nothing selected.
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)}; })()`, 2000, 'armed before rescan');
// Escape cancels the confirmation without clearing the selection.
await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
await waitFor(`(() => {
  const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger');
  return b && b.textContent.trim() === ${JSON.stringify(STRINGS.delete4)}
    && document.querySelector('.asdel-clean-message') === null
    && document.querySelector('.asdel-clean-slot-cancel .asdel-btn') === null;
})()`, 2000, 'Escape to disarm');
const afterEscape = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.asdel-clean-card input[type="checkbox"]')].map((c) => c.checked))`));
check('Escape cancels the cleanup confirmation and keeps the selection', afterEscape.length === 4 && afterEscape.every(Boolean), JSON.stringify(afterEscape));
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)}; })()`, 2000, 're-armed before rescan');
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="spill"] .asdel-clean-scan').click()`);
await waitFor(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="spill"]'); const b = card && card.querySelector('.asdel-clean-scan'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)}; })()`, 15000, 'spill rescan while armed');
const afterRescan = JSON.parse(await evaluate(`(() => {
  const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger');
  const m = document.querySelector('.asdel-clean-message');
  const cb = document.querySelector('.asdel-clean-card[data-clean-category="spill"] input[type="checkbox"]');
  return JSON.stringify({ label: b ? b.textContent.trim() : null, message: m ? m.textContent : null, checked: cb ? cb.checked : null });
})()`));
check('rescanning while armed disarms and clears that category', afterRescan.label === STRINGS.delete3 && afterRescan.checked === false && afterRescan.message === null, JSON.stringify(afterRescan));
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="spill"] input[type="checkbox"]').click()`);
await settle(120);

const beforeArm = await primaryState();
check('the footer shows the selected-category count', beforeArm.exists && beforeArm.label === STRINGS.delete4, JSON.stringify(beforeArm));
const idleFooter = JSON.parse(await evaluate(`(() => {
  const footer = document.querySelector('.asdel-clean-footer');
  const actions = document.querySelector('.asdel-clean-actions');
  const f = footer.getBoundingClientRect();
  const a = actions.getBoundingClientRect();
  return JSON.stringify({
    messageExists: document.querySelector('.asdel-clean-message') !== null,
    spaceAboveActions: a.top - f.top,
    solid: document.querySelector('.asdel-clean-footer .asdel-btn-danger').classList.contains('asdel-btn-danger-solid'),
  });
})()`));
check(
  'an idle cleanup footer has no empty message slot above the buttons',
  idleFooter.messageExists === false && idleFooter.spaceAboveActions < 20 && idleFooter.solid === false,
  JSON.stringify(idleFooter),
);

// Geometry must stay stable in both languages and at narrow Settings widths,
// where the confirmation message wraps to a second line.
for (const width of [1280, 800, 520]) {
  await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, session);
  await settle(180);
  const idle = await primaryState();
  await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
  await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); const m = document.querySelector('.asdel-clean-message'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)} && m && m.textContent.includes(${JSON.stringify(STRINGS.confirmNeedle)}); })()`, 2000, 'confirmation prompt at ' + width);
  const armedState = await primaryState();
  check('arming at ' + width + 'px does not move or resize the danger button', sameRect(idle, armedState), JSON.stringify({ width, idle, armedState }));
  if (width === 1280) {
    const promptLayout = JSON.parse(await evaluate(`(() => {
      const actions = document.querySelector('.asdel-clean-actions');
      const prompt = document.querySelector('.asdel-clean-message');
      const button = document.querySelector('.asdel-clean-footer .asdel-btn-danger');
      return JSON.stringify({
        afterActions: prompt !== null && (actions.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        belowActions: prompt !== null && prompt.getBoundingClientRect().top >= actions.getBoundingClientRect().bottom - 0.01,
        solid: button.classList.contains('asdel-btn-danger-solid'),
        background: getComputedStyle(button).backgroundColor,
      });
    })()`));
    check(
      'the confirmation prompt appears below the buttons and the danger action turns solid',
      promptLayout.afterActions === true && promptLayout.belowActions === true
        && promptLayout.solid === true && promptLayout.background !== idle.background,
      JSON.stringify({ width, promptLayout, idleBackground: idle.background }),
    );
    const confirmText = await evaluate(`document.querySelector('.asdel-clean-message').textContent`);
    check('the confirmation says the delete is permanent', confirmText.includes(STRINGS.confirmNeedle), confirmText);
    const cancelState = JSON.parse(await evaluate(`(() => { const b = document.querySelector('.asdel-clean-slot-cancel .asdel-btn'); return JSON.stringify({ exists: b !== null, label: b ? b.textContent.trim() : null }); })()`));
    check('the reserved cancel slot shows a Cancel button while armed', cancelState.exists === true && cancelState.label === STRINGS.cancel, JSON.stringify(cancelState));
  }
  await evaluate(`document.querySelector('.asdel-clean-slot-cancel .asdel-btn').click()`);
  await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.delete4)} && document.querySelector('.asdel-clean-message') === null; })()`, 2000, 'cancel to disarm at ' + width);
  const disarmedState = await primaryState();
  check('cancelling at ' + width + 'px keeps the danger button rectangle', sameRect(idle, disarmedState), JSON.stringify({ width, idle, disarmedState }));
  check('cancelling at ' + width + 'px returns the danger action to outline', disarmedState.solid === false, JSON.stringify(disarmedState));
}
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, session);
await settle(180);
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)}; })()`, 2000, 'final confirmation');
check('re-arming still leaves the danger button in place', sameRect(beforeArm, await primaryState()));
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);

// Capture the success notice IMMEDIATELY: the four automatic rescans may take
// longer than its 3-second lifetime.
await waitFor(`(() => { const box = document.querySelector('.asdel-clean-result'); return box !== null && box.querySelector('.asdel-clean-result-text').textContent.includes(${JSON.stringify(STRINGS.result4)}); })()`, 30000, 'four-item cleanup result');
const result = JSON.parse(await evaluate(`(() => {
  const box = document.querySelector('.asdel-clean-result');
  const footer = document.querySelector('.asdel-clean-footer');
  const afterFooter = box !== null && footer !== null && (footer.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return JSON.stringify({ text: box ? box.querySelector('.asdel-clean-result-text').textContent : null, ok: box ? box.classList.contains('asdel-clean-result-ok') : false, afterFooter });
})()`));
check('the result summary reports four deleted items', result.text !== null && result.text.includes(STRINGS.result4) && result.ok === true, JSON.stringify(result));
check('the result notice sits after the footer so its appearance cannot push the buttons', result.afterFooter === true, JSON.stringify(result));
const resultLayout = JSON.parse(await evaluate(`(() => {
  const box = document.querySelector('.asdel-clean-result');
  if (!box) return JSON.stringify({ exists: false });
  const icon = box.querySelector('.asdel-clean-result-head .asdel-notice-icon');
  const text = box.querySelector('.asdel-clean-result-text');
  const close = box.querySelector('.asdel-notice-close');
  const center = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
  const use = icon ? icon.querySelector('use') : null;
  return JSON.stringify({
    exists: true,
    boxMid: center(box),
    iconMid: icon ? center(icon) : null,
    textMid: text ? center(text) : null,
    closeMid: close ? center(close) : null,
    iconHref: use ? use.getAttribute('href') : null,
    closeText: close ? close.textContent.trim() : null,
    closeHref: close && close.querySelector('use') ? close.querySelector('use').getAttribute('href') : null,
  });
})()`));
check(
  'the cleanup result centers its official icon, text and close button',
  resultLayout.exists === true
    && Math.abs(resultLayout.iconMid - resultLayout.boxMid) <= 0.75
    && Math.abs(resultLayout.textMid - resultLayout.boxMid) <= 0.75
    && Math.abs(resultLayout.closeMid - resultLayout.boxMid) <= 0.75
    && resultLayout.iconHref === '#dsw-icon-check-circle-outline-regular'
    && resultLayout.closeText === ''
    && resultLayout.closeHref === '#dsw-icon-close-outline-regular',
  JSON.stringify(resultLayout),
);
const closeControl = JSON.parse(await evaluate(`(() => {
  const close = document.querySelector('.asdel-clean-result .asdel-notice-close');
  const use = close ? close.querySelector('use') : null;
  return JSON.stringify({ exists: close !== null, label: close ? close.getAttribute('aria-label') : null, text: close ? close.textContent.trim() : null, iconHref: use ? use.getAttribute('href') : null });
})()`));
check(
  'the cleanup result has a 24px close button with the official icon',
  closeControl.exists === true && closeControl.label === STRINGS.closeLabel
    && closeControl.text === '' && closeControl.iconHref === '#dsw-icon-close-outline-regular',
  JSON.stringify(closeControl),
);
const closeBox = JSON.parse(await evaluate(`(() => { const r = document.querySelector('.asdel-clean-result .asdel-notice-close').getBoundingClientRect(); return JSON.stringify({ w: r.width, h: r.height }); })()`));
check('the close target is at least 24x24 px', closeBox.w >= 24 && closeBox.h >= 24, JSON.stringify(closeBox));
await evaluate(`document.querySelector('.asdel-clean-result .asdel-notice-close').click()`);
await settle(150);
check('clicking the close button dismisses the result immediately', await evaluate(`document.querySelector('.asdel-clean-result') === null`));
const focusAfterResultClose = JSON.parse(await evaluate(`(() => {
  const active = document.activeElement;
  return JSON.stringify({
    type: active ? active.getAttribute('type') : null,
    cls: active ? String(active.className || '') : '',
    label: active ? active.getAttribute('aria-label') : null,
  });
})()`));
check(
  'closing a cleanup result does not move focus to the delete button or search',
  focusAfterResultClose.type !== 'search' && !/\basdel-btn-danger\b/.test(focusAfterResultClose.cls),
  JSON.stringify(focusAfterResultClose),
);

// Wait for the four automatic rescans AFTER capturing/closing the notice.
await waitFor(`(() => { const cards = [...document.querySelectorAll('.asdel-clean-card')]; return cards.length === 4 && cards.every((c) => { const b = c.querySelector('.asdel-clean-scan'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)}; }); })()`, 30000, 'rescan after first cleanup');
const summaries = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('.asdel-clean-card')].map((c) => ({ cat: c.getAttribute('data-clean-category'), summary: c.querySelector('.asdel-clean-summary') ? c.querySelector('.asdel-clean-summary').textContent : null })))`));
check('all categories were rescanned to empty', summaries.every((s) => s.summary === STRINGS.nothing), JSON.stringify(summaries));
check('deleted fixture files are gone', !existsSync(spillFile) && !existsSync(objectPath) && !existsSync(stagingOld) && !existsSync(pcOld));
check('fresh objects inside the grace period survive', existsSync(freshPath) && existsSync(stagingFresh));

// 3b. A second success run proves the timer auto-dismisses. Hover over the
// notice first to prove the timer pauses, then leave to let it finish.
writeAt(stagingOld, 'old staging again', true);
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-scan').click()`);
await waitFor(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]'); const s = card && card.querySelector('.asdel-clean-summary'); const b = card && card.querySelector('.asdel-clean-scan'); return s && s.textContent.includes(${JSON.stringify(STRINGS.found1)}) && b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)}; })()`, 10000, 'second staging scan');
await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] input[type="checkbox"]').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.delete1)}; })()`, 2000, 'one selected category');
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const b = document.querySelector('.asdel-clean-footer .asdel-btn-danger'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.confirmYes)}; })()`, 2000, 'second confirmation');
await evaluate(`document.querySelector('.asdel-clean-footer .asdel-btn-danger').click()`);
await waitFor(`(() => { const box = document.querySelector('.asdel-clean-result'); return box !== null && box.querySelector('.asdel-clean-result-text').textContent.includes(${JSON.stringify(STRINGS.result1)}); })()`, 15000, 'second cleanup result');
const secondText = await evaluate(`document.querySelector('.asdel-clean-result .asdel-clean-result-text').textContent`);
check('the second cleanup reports one deleted item', secondText.includes(STRINGS.result1) && !existsSync(stagingOld), String(secondText));
// Pause while hovered: still visible well past the normal 3-second window.
await evaluate(`document.querySelector('.asdel-clean-result').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); document.querySelector('.asdel-clean-result').dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));`);
await settle(3600);
check('hovering the success notice pauses its auto-dismiss timer', await evaluate(`document.querySelector('.asdel-clean-result') !== null`));
await evaluate(`document.querySelector('.asdel-clean-result').dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); document.querySelector('.asdel-clean-result').dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));`);
await settle(4500);
check('after leaving, the success notice auto-dismisses', await evaluate(`document.querySelector('.asdel-clean-result') === null`));
await waitFor(`(() => { const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]'); const b = card && card.querySelector('.asdel-clean-scan'); return b && b.textContent.trim() === ${JSON.stringify(STRINGS.rescan)}; })()`, 20000, 'rescan after second cleanup');

// 4. Back to Sessions: the original section is still intact.
await evaluate(`(() => { const tabs = [...document.querySelectorAll('.asdel-page .asdel-tab')]; tabs[0].click(); })()`);
await settle(400);
const back = JSON.parse(await evaluate(`(() => {
  const root = document.querySelector('.asdel-page');
  const panels = root ? [...root.querySelectorAll('.asdel-tabpanel')] : [];
  return JSON.stringify({
    section: panels.length === 2 && panels[0].querySelector('.asdel-section') !== null,
    search: panels.length === 2 && panels[0].querySelector('.asdel-search input') !== null,
    sessionsHidden: panels.length === 2 ? panels[0].hidden : null,
    filesHidden: panels.length === 2 ? panels[1].hidden : null,
  });
})()`));
check('switching back restores the untouched Sessions view and hides file cleanup', back.section === true && back.search === true && back.sessionsHidden === false && back.filesHidden === true, JSON.stringify(back));

// 5. Settings entry renders the same switch.
// Dismiss any onboarding dialog first: while it is open, the Settings shortcut
// never reaches the app and the only nav rows belong to the sidebar.
if (await evaluate(`document.querySelectorAll('[role="dialog"]').length > 0`)) {
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
  await settle(700);
}
const shortcut = { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188, modifiers: 3 };
await send('Input.dispatchKeyEvent', { type: 'keyDown', ...shortcut }, session);
await send('Input.dispatchKeyEvent', { type: 'keyUp', ...shortcut }, session);
await settle(2000);
const settings = JSON.parse(await evaluate(`(() => {
  const dialogs = [...document.querySelectorAll('[role="dialog"]')];
  const dialog = dialogs.find((d) => d.querySelector('[class*="navCell"]')) || null;
  const cell = dialog && [...dialog.querySelectorAll('[class*="navCell"]')].find((c) => /^(归档管理|Archived sessions)$/.test(c.textContent.replace(/\\u200b/g, '').trim()));
  if (cell) cell.click();
  return JSON.stringify({ dialog: dialog !== null, found: cell !== null, text: cell ? cell.textContent.trim() : null });
})()`));
check('the Settings nav row for the plugin exists', settings.dialog === true && settings.found === true, JSON.stringify(settings));
await settle(900);
const settingsTabs = JSON.parse(await evaluate(`(() => {
  const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.querySelector('.asdel-tabs')) || null;
  const tabs = dialog ? [...dialog.querySelectorAll('.asdel-tab')].map((b) => b.textContent.trim()) : [];
  return JSON.stringify({ tabs, inDialog: dialog !== null, instances: document.querySelectorAll('.asdel-tabs').length });
})()`));
check('Settings shows the same shared two-tab switch', settingsTabs.inDialog === true && settingsTabs.tabs.length === 2 && settingsTabs.tabs[0] === STRINGS.tabSessions && settingsTabs.tabs[1] === STRINGS.tabFiles, JSON.stringify(settingsTabs));

check('no page exception was thrown', errors.length === 0, JSON.stringify(errors.slice(0, 3)));

// Cleanup any fixture that was not deleted by the UI (e.g. on failure).
cleanupResources();
console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
process.exit(failures === 0 ? 0 : 1);
