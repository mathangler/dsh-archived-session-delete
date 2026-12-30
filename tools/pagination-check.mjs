/**
 * pagination-check.mjs — real browser check for the 100-row page size.
 *
 * Plants more than one page of compressed orphan sessions and old attachment
 * staging files in a throwaway DSH home, then drives the sidebar page:
 *   1. the orphan list renders 100 rows with a "show more" button that names
 *      how many remain; clicking it reveals the next page;
 *   2. the search input filters the full list and resets pagination;
 *   3. the file-cleanup detail list is paginated per category and shows the
 *      last-modified time;
 *   4. rescanning that category starts from the first page again.
 *
 * Usage:
 *   node tools/pagination-check.mjs <url> <chrome.exe> <dshHome> [zh|en]
 *
 * It writes fixtures into dshHome and clears that home's attachment staging
 * files, so only run it against a throwaway home.
 */
import { spawn } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, statSync, utimesSync, existsSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

const url = process.argv[2];
const chromePath = process.argv[3];
const dshHome = process.argv[4] || process.env.DSH_HOME || join(homedir(), '.dsh');
const lang = process.argv[5] === 'en' ? 'en' : 'zh';
const PAGE_SIZE = 100;
const FIXTURE_COUNT = 130;
const PROJECT = '_no-cwd';
const projectDir = join(dshHome, 'sessions', PROJECT);
const stagingDir = join(dshHome, 'attachments', 'v1', 'tmp');
const STAGING_PREFIX = 'asdel-page-';
const fixtureIds = Array.from({ length: FIXTURE_COUNT }, (_, index) =>
  'session-91000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'));
const port = 9367;
const profile = mkdtempSync(join(tmpdir(), 'asdel-pagination-'));
const S = {
  zh: {
    scan: '扫描',
    tabFiles: '文件清理',
    rescan: '重新扫描',
    found: '发现 ',
    foundSuffix: ' 项',
    details: (n) => '查看明细（' + n + '）',
    showMore: (n) => '显示更多（剩余 ' + n + ' 条）',
    timeOld: '3天',
  },
  en: {
    scan: 'Scan',
    tabFiles: 'File cleanup',
    rescan: 'Scan again',
    found: '',
    foundSuffix: ' item(s)',
    details: (n) => 'Show details (' + n + ')',
    showMore: (n) => 'Show more (' + n + ' remaining)',
    timeOld: '3d',
  },
}[lang];

let failures = 0;
function check(label, ok, detail) {
  if (ok) { console.log('  ok   ' + label); return; }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

/** Compressed sessions whose header and baseline events match the real backend. */
function plantOrphans() {
  for (let index = 1; index <= FIXTURE_COUNT; index += 1) {
    const id = fixtureIds[index - 1];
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

function removeOrphanFixtures() {
  for (const id of fixtureIds) {
    try { rmSync(join(projectDir, id), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try {
    if (existsSync(projectDir) && readdirSync(projectDir).length === 0) rmSync(projectDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

/** Existing old top-level staging files, so foreign fixtures are not miscounted. */
function countPreExistingOldStaging() {
  if (!existsSync(stagingDir)) return 0;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let count = 0;
  for (const entry of readdirSync(stagingDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(STAGING_PREFIX)) continue;
    try {
      if (statSync(join(stagingDir, entry.name)).mtimeMs < cutoff) count += 1;
    } catch { /* best effort */ }
  }
  return count;
}

function plantStaging() {
  mkdirSync(stagingDir, { recursive: true });
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  for (let index = 1; index <= FIXTURE_COUNT; index += 1) {
    const file = join(stagingDir, STAGING_PREFIX + String(index).padStart(3, '0') + '.bin');
    writeFileSync(file, 'staged-' + index);
    utimesSync(file, old, old);
  }
}

function removeStagingFixtures() {
  if (!existsSync(stagingDir)) return;
  for (const entry of readdirSync(stagingDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith(STAGING_PREFIX)) {
      try { rmSync(join(stagingDir, entry.name), { force: true }); } catch { /* best effort */ }
    }
  }
}

let chrome;
let ws;
try {
  const preExistingOldStaging = countPreExistingOldStaging();
  const expectedStagingTotal = preExistingOldStaging + FIXTURE_COUNT;
  plantOrphans();
  plantStaging();

  chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });

  const waitForDevtools = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (response.ok) return await response.json();
      } catch { /* retry */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error('devtools timeout');
  };
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const version = await waitForDevtools(20000);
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, session);
  await send('Page.navigate', { url }, session);
  await settle(12000);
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
  const sectionState = async () => JSON.parse(await evaluate(`(() => {
    const page = document.querySelector('.asdel-page');
    const rows = page ? [...page.querySelectorAll('.asdel-section .asdel-row')] : [];
    const more = page ? page.querySelector('.asdel-section .asdel-more button') : null;
    return JSON.stringify({
      rows: rows.length,
      more: more ? more.textContent.trim() : null,
      titles: rows.map((row) => (row.querySelector('.asdel-title') || {}).textContent || ''),
    });
  })()`));
  const cleanupState = async () => JSON.parse(await evaluate(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]');
    if (!card) return JSON.stringify({ exists: false });
    const items = [...card.querySelectorAll('.asdel-clean-item')];
    const more = card.querySelector('.asdel-more button');
    const firstMeta = items[0] ? items[0].querySelector('.asdel-clean-item-meta').textContent : null;
    return JSON.stringify({
      exists: true,
      summary: card.querySelector('.asdel-clean-summary') ? card.querySelector('.asdel-clean-summary').textContent : null,
      scanLabel: card.querySelector('.asdel-clean-scan') ? card.querySelector('.asdel-clean-scan').textContent.trim() : null,
      details: card.querySelector('.asdel-clean-body .asdel-link') ? card.querySelector('.asdel-clean-body .asdel-link').textContent.trim() : null,
      items: items.length,
      more: more ? more.textContent.trim() : null,
      firstMeta: firstMeta,
    });
  })()`));

  console.log('pagination check\n');
  check('the sidebar entry can be clicked', (await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((node) =>
      /^(归档管理|Archived sessions)$/.test(String(node.getAttribute('aria-label') || '').replace(/\\u200b/g, '').trim()));
    if (!button) return 'not-found';
    button.click();
    return 'clicked';
  })()`)) === 'clicked');
  await settle(1600);
  check('the orphan Scan button is present', (await evaluate(`(() => {
    const page = document.querySelector('.asdel-page');
    const button = page && [...page.querySelectorAll('.asdel-section button')].find((node) => /^(扫描|Scan)$/.test(node.textContent.trim()));
    if (!button) return 'not-found';
    button.click();
    return 'clicked';
  })()`)) === 'clicked');
  await waitFor(`(() => {
    const rows = document.querySelectorAll('.asdel-page .asdel-section .asdel-row');
    return rows.length === ${PAGE_SIZE} && !!document.querySelector('.asdel-page .asdel-section .asdel-more button');
  })()`, 30000, 'first page of orphans');
  const firstPage = await sectionState();
  check(
    'the orphan list renders one page and names how many remain',
    firstPage.rows === PAGE_SIZE && firstPage.more === S.showMore(FIXTURE_COUNT - PAGE_SIZE),
    JSON.stringify({ rows: firstPage.rows, more: firstPage.more, expected: S.showMore(FIXTURE_COUNT - PAGE_SIZE) }),
  );
  await evaluate(`document.querySelector('.asdel-page .asdel-section .asdel-more button').click()`);
  await waitFor(`(() => {
    const page = document.querySelector('.asdel-page');
    return page.querySelectorAll('.asdel-section .asdel-row').length === ${FIXTURE_COUNT}
      && !page.querySelector('.asdel-section .asdel-more button');
  })()`, 5000, 'second page of orphans');
  const afterMore = await sectionState();
  check(
    'show more reveals the next page and hides itself at the end',
    afterMore.rows === FIXTURE_COUNT && afterMore.more === null,
    JSON.stringify({ rows: afterMore.rows, more: afterMore.more }),
  );

  // Search filters the whole source, not just the rendered page, then resets
  // pagination when the query changes.
  const lastId = fixtureIds[FIXTURE_COUNT - 1];
  await evaluate(`(() => {
    const input = document.querySelector('.asdel-page .asdel-search input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(lastId)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`(() => {
    const rows = document.querySelectorAll('.asdel-page .asdel-section .asdel-row');
    return rows.length === 1;
  })()`, 5000, 'filtered orphan row');
  const filtered = await sectionState();
  check(
    'search finds a row beyond the first page',
    filtered.rows === 1 && filtered.titles[0] === lastId && filtered.more === null,
    JSON.stringify({ rows: filtered.rows, title: filtered.titles[0] }),
  );
  await evaluate(`(() => {
    const input = document.querySelector('.asdel-page .asdel-search input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`(() => {
    const page = document.querySelector('.asdel-page');
    return page.querySelectorAll('.asdel-section .asdel-row').length === ${PAGE_SIZE}
      && !!page.querySelector('.asdel-section .asdel-more button');
  })()`, 5000, 'pagination reset after clearing search');
  const afterClear = await sectionState();
  check(
    'clearing the search resets pagination to the first page',
    afterClear.rows === PAGE_SIZE && afterClear.more === S.showMore(FIXTURE_COUNT - PAGE_SIZE),
    JSON.stringify({ rows: afterClear.rows, more: afterClear.more }),
  );

  // File cleanup: the staging detail list is paginated per category and shows
  // each entry's last-modified time.
  check('the File cleanup tab can be clicked', (await evaluate(`(() => {
    const page = document.querySelector('.asdel-page');
    const tab = page && [...page.querySelectorAll('.asdel-tab')].find((node) => node.textContent.trim() === ${JSON.stringify(S.tabFiles)});
    if (!tab) return 'not-found';
    tab.click();
    return 'clicked';
  })()`)) === 'clicked');
  await waitFor(`(() => {
    const clean = document.querySelector('.asdel-page .asdel-clean');
    return !!clean && clean.offsetParent !== null;
  })()`, 3000, 'cleanup view visible');
  await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-scan').click()`);
  await waitFor(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]');
    const scan = card && card.querySelector('.asdel-clean-scan');
    const summary = card && card.querySelector('.asdel-clean-summary');
    return scan && scan.textContent.trim() === ${JSON.stringify(S.rescan)}
      && summary && summary.textContent.includes(${JSON.stringify(String(expectedStagingTotal))});
  })()`, 20000, 'staging scan result');
  await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-body .asdel-link').click()`);
  await waitFor(`document.querySelectorAll('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-item').length === ${PAGE_SIZE}`, 5000, 'first page of staging details');
  const firstDetails = await cleanupState();
  check(
    'staging details show one page with the remaining count and a modified time',
    firstDetails.items === PAGE_SIZE
      && firstDetails.more === S.showMore(expectedStagingTotal - PAGE_SIZE)
      && String(firstDetails.firstMeta || '').includes(S.timeOld),
    JSON.stringify({ items: firstDetails.items, more: firstDetails.more, meta: firstDetails.firstMeta, expectedMore: S.showMore(expectedStagingTotal - PAGE_SIZE) }),
  );
  await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-more button').click()`);
  await waitFor(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]');
    return card.querySelectorAll('.asdel-clean-item').length === ${expectedStagingTotal}
      && !card.querySelector('.asdel-more button');
  })()`, 5000, 'all staging details');
  const allDetails = await cleanupState();
  check(
    'show more reveals every cleanup entry and hides itself',
    allDetails.items === expectedStagingTotal && allDetails.more === null,
    JSON.stringify({ items: allDetails.items, more: allDetails.more }),
  );

  await evaluate(`document.querySelector('.asdel-clean-card[data-clean-category="staging"] .asdel-clean-scan').click()`);
  await waitFor(`(() => {
    const card = document.querySelector('.asdel-clean-card[data-clean-category="staging"]');
    const scan = card && card.querySelector('.asdel-clean-scan');
    return scan && scan.textContent.trim() === ${JSON.stringify(S.rescan)}
      && card.querySelectorAll('.asdel-clean-item').length === ${PAGE_SIZE};
  })()`, 20000, 'rescanned details reset to the first page');
  const rescanned = await cleanupState();
  check(
    'rescanning a category resets its detail list to the first page',
    rescanned.items === PAGE_SIZE && rescanned.more === S.showMore(expectedStagingTotal - PAGE_SIZE),
    JSON.stringify({ items: rescanned.items, more: rescanned.more }),
  );

  console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
} finally {
  try { if (ws) ws.close(); } catch { /* best effort */ }
  try { if (chrome) chrome.kill(); } catch { /* best effort */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  removeOrphanFixtures();
  removeStagingFixtures();
}
process.exit(failures === 0 ? 0 : 1);
