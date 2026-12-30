/**
 * scroll-focus-check.mjs — real browser check for notice focus and list scroll.
 *
 * Plants many compressed orphan sessions in a throwaway DSH home, opens the
 * sidebar page, and proves that:
 *   1. closing a notice does not move focus to the search input;
 *   2. closing a notice does not jump the scrolled page back to the top;
 *   3. deleting a row preserves the scroll position and does not focus search;
 *   4. letting a notice auto-dismiss neither jumps to the top nor focuses search.
 *
 * Usage:
 *   node tools/scroll-focus-check.mjs <url> <chrome.exe> [dshHome]
 *
 * It writes fixtures into dshHome, so only run it against a throwaway home.
 */
import { mkdirSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { openBrowserPage } from './lib/browser-check.mjs';

const url = process.argv[2];
const chromePath = process.argv[3];
const dshHome = process.argv[4] || process.env.DSH_HOME || join(homedir(), '.dsh');
const PROJECT = '_no-cwd';
const projectDir = join(dshHome, 'sessions', PROJECT);
const FIXTURE_COUNT = 36;
const fixtureIds = Array.from({ length: FIXTURE_COUNT }, (_, index) =>
  'session-90000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'));
let failures = 0;
function check(label, ok, detail) {
  if (ok) { console.log('  ok   ' + label); return; }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

function plant() {
  for (const id of fixtureIds) {
    const dir = join(projectDir, id);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const header = { type: 'session', version: 4, id, createdAt: now - 60000, isSeeded: false, delegationDepth: 0 };
    const events = [
      { type: 'permission/preset', seq: 0, time: now, data: { preset: 'workspace-write' } },
      { type: 'sandbox/mode', seq: 1, time: now + 1, data: { mode: 'workspace-write' } },
      { type: 'approval/policy', seq: 2, time: now + 2, data: { policy: 'ask' } },
    ];
    const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'));
    const eventFrame = zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8'));
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([headerFrame, eventFrame]));
  }
}

function removeFixtures() {
  for (const id of fixtureIds) {
    try { rmSync(join(projectDir, id), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try {
    if (existsSync(projectDir) && readdirSync(projectDir).length === 0) rmSync(projectDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

let browser;
try {
  plant();
  browser = await openBrowserPage({ chromePath, url, port: 9366, profilePrefix: 'asdel-scroll-focus-' });
  const { send, evaluate, waitFor, settle, session } = browser;
  const pageState = async () => JSON.parse(await evaluate(`(() => {
    const page = document.querySelector('.asdel-page');
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const rows = section ? [...section.querySelectorAll('.asdel-row')] : [];
    const notice = section ? section.querySelector('.asdel-notice') : null;
    const active = document.activeElement;
    return JSON.stringify({
      scrollTop: page ? page.scrollTop : null,
      scrollHeight: page ? page.scrollHeight : null,
      clientHeight: page ? page.clientHeight : null,
      rows: rows.length,
      notice: notice ? (notice.querySelector('.asdel-notice-text') || notice).textContent : null,
      activeTag: active ? active.tagName : null,
      activeType: active ? active.getAttribute('type') : null,
      activeClass: active ? String(active.className || '') : '',
      activeLabel: active ? active.getAttribute('aria-label') : null,
    });
  })()`));
  const scrollToBottom = async () => {
    await evaluate(`(() => { const page = document.querySelector('.asdel-page'); if (page) page.scrollTop = page.scrollHeight; })()`);
    await settle(300);
  };

  console.log('notice focus and scroll check\n');
  check('the sidebar entry can be clicked', (await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((node) =>
      /^(归档管理|Archived sessions)$/.test(String(node.getAttribute('aria-label') || '').replace(/\\u200b/g, '').trim()));
    if (!button) return 'not-found';
    button.click();
    return 'clicked';
  })()`)) === 'clicked');
  await settle(1600);
  check('the Scan button is present', (await evaluate(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const button = section && [...section.querySelectorAll('button')].find((node) => /^(扫描|Scan)$/.test(node.textContent.trim()));
    if (!button) return 'not-found';
    button.click();
    return 'clicked';
  })()`)) === 'clicked');
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && section.querySelectorAll('.asdel-row').length >= ${FIXTURE_COUNT - 1};
  })()`, 20000, 'planted orphan rows');
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && !!section.querySelector('.asdel-notice');
  })()`, 5000, 'scan notice');

  // 1. Close the scan notice manually while the page is scrolled far down.
  await scrollToBottom();
  const beforeClose = await pageState();
  await evaluate(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const close = section && section.querySelector('.asdel-notice-close');
    if (!close) return 'not-found';
    close.focus();
    close.click();
    return 'clicked';
  })()`);
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && !section.querySelector('.asdel-notice');
  })()`, 2000, 'manual notice close');
  await settle(200);
  const afterClose = await pageState();
  check('closing a notice does not focus the search input', afterClose.activeType !== 'search' && !/asdel-search/.test(afterClose.activeClass), JSON.stringify(afterClose));
  check(
    'closing a notice keeps the list scrolled near its previous position',
    afterClose.scrollTop !== null && afterClose.scrollTop >= 100 && afterClose.scrollTop >= beforeClose.scrollTop - 120,
    JSON.stringify({ before: beforeClose.scrollTop, after: afterClose.scrollTop }),
  );

  // 2. Delete one row with real focus on its action buttons.
  await scrollToBottom();
  const beforeDelete = await pageState();
  await evaluate(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const rows = section ? [...section.querySelectorAll('.asdel-row')] : [];
    const row = rows[rows.length - 2];
    const button = row && [...row.querySelectorAll('button')].find((node) => /^(删除|Delete)$/.test(node.textContent.trim()));
    if (!button) return 'not-found';
    button.focus();
    button.click();
    return 'clicked';
  })()`);
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && !!section.querySelector('.asdel-row-armed');
  })()`, 2000, 'armed row');
  await evaluate(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const button = section && [...section.querySelectorAll('.asdel-row-armed button')].find((node) => /^(确认删除|Confirm delete|Delete)$/.test(node.textContent.trim()));
    if (!button) return 'not-found';
    button.focus();
    button.click();
    return 'clicked';
  })()`);
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && section.querySelectorAll('.asdel-row').length === ${FIXTURE_COUNT - 1} && !!section.querySelector('.asdel-notice');
  })()`, 10000, 'deleted row and notice');
  await settle(250);
  const afterDelete = await pageState();
  check('deleting a row does not focus the search input', afterDelete.activeType !== 'search' && !/asdel-search/.test(afterDelete.activeClass), JSON.stringify(afterDelete));
  check(
    'deleting a row does not jump the list back to the top',
    afterDelete.scrollTop !== null && afterDelete.scrollTop >= 100 && afterDelete.scrollTop >= beforeDelete.scrollTop - 120,
    JSON.stringify({ before: beforeDelete.scrollTop, after: afterDelete.scrollTop }),
  );

  // 3. Let the notice auto-dismiss without focusing its close button.
  await settle(3500);
  const afterAutoDismiss = await pageState();
  check('auto-dismissing a notice does not focus the search input', afterAutoDismiss.notice === null && afterAutoDismiss.activeType !== 'search' && !/asdel-search/.test(afterAutoDismiss.activeClass), JSON.stringify(afterAutoDismiss));
  check(
    'auto-dismissing a notice does not jump the list back to the top',
    afterAutoDismiss.scrollTop !== null && afterAutoDismiss.scrollTop >= 100,
    JSON.stringify({ scrollTop: afterAutoDismiss.scrollTop }),
  );

  // 4. Escape cancels an armed row without deleting it.
  const rowsBeforeEscape = afterAutoDismiss.rows;
  check('a row can be armed for the Escape check', (await evaluate(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    const row = section && section.querySelector('.asdel-row');
    const button = row && [...row.querySelectorAll('button')].find((node) => /^(删除|Delete)$/.test(node.textContent.trim()));
    if (!button) return 'not-found';
    button.click();
    return 'clicked';
  })()`)) === 'clicked');
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && !!section.querySelector('.asdel-row-armed');
  })()`, 2000, 'armed row for Escape');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, session);
  await waitFor(`(() => {
    const section = [...document.querySelectorAll('.asdel-section')].find((node) => node.offsetParent !== null);
    return !!section && !section.querySelector('.asdel-row-armed');
  })()`, 2000, 'Escape to cancel armed row');
  const afterEscape = await pageState();
  check(
    'Escape cancels an armed row without deleting it',
    afterEscape.rows === rowsBeforeEscape && afterEscape.notice === null,
    JSON.stringify({ before: rowsBeforeEscape, after: afterEscape.rows, notice: afterEscape.notice }),
  );

  console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
} finally {
  try { if (browser) browser.close(); } catch { /* best effort */ }
  removeFixtures();
}
process.exit(failures === 0 ? 0 : 1);
