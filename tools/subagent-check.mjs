/**
 * Subagent lineage check — real browser, needs a running Harness.
 *
 * Guards two data-loss defects that existed before 0.3.0:
 *
 *   1. The orphan scan matched EVERY subagent session in the home, because a
 *      subagent is never workspace-accounted and never archived. On a real
 *      machine that made the orphan list 100% subagent children of healthy
 *      sessions, and deleting them tore those children out of live sessions.
 *   2. Deleting one session removed only that session, leaving its children
 *      behind as parentless logs the next scan then offered again.
 *
 * The script plants a real fixture family in the DSH home — a root with two
 * subagent children plus an unrelated root — then drives the Settings UI:
 *
 *   - the scan lists the two roots and NEVER the children;
 *   - the scan notice reports how many children it withheld;
 *   - arming the parent says how many children the delete would take with it;
 *   - confirming removes the parent AND both children, leaving the control root.
 *
 * Fixture logs are zstd-framed `session.v4.jsonl.zstd`, matching what the
 * configured backend expects: a plain `.jsonl` in this home breaks the workspace
 * registry ("uses .jsonl, but this backend is configured for compression zstd").
 *
 * Everything it plants is removed in a `finally`, so an assertion failure cannot
 * leave test sessions behind.
 *
 * Usage:
 *   node tools/subagent-check.mjs <url> <chrome.exe> [dshHome]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

const url = process.argv[2];
const chromePath = process.argv[3];
const dshHome = process.argv[4] || process.env.DSH_HOME || join(homedir(), '.dsh');

// Native persistence validates that a log sits under the project directory its
// header cwd identifies. With no cwd, the real directory key is `_no-cwd`.
const PROJECT = '_no-cwd';
const PARENT = 'session-00000000-aaaa-4aaa-8aaa-0000000000aa';
const CHILD_1 = '00000000-aaaa-4aaa-8aaa-0000000000c1';
const CHILD_2 = '00000000-aaaa-4aaa-8aaa-0000000000c2';
const SIDE = '00000000-aaaa-4aaa-8aaa-0000000000d1';
const CONTROL = 'session-00000000-aaaa-4aaa-8aaa-0000000000bb';

const projectDir = join(dshHome, 'sessions', PROJECT);

/** Write one session directory whose log opens with a real header record. */
function plant(id, extra) {
  const dir = join(projectDir, id);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: id,
    createdAt: Date.now() - 60000,
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  };
  const now = Date.now();
  // A header-only log is not enough for the real Session controller to build
  // its cold summaries: include the same tiny baseline event prefix a newly
  // configured real Session writes. Without it useSessions never becomes ready
  // in the isolated host and the Sessions section stays in its loading state.
  const events = [
    { type: 'permission/preset', seq: 0, time: now, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time: now + 1, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: now + 2, data: { policy: 'ask' } },
  ];
  // The native backend writes the header as its own Zstandard frame followed by
  // event frames; its list reader validates the first frame as header-only.
  const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'));
  const eventFrame = zstdCompressSync(Buffer.from(events.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8'));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([headerFrame, eventFrame]));
  return dir;
}

let fixturesPlanted = false;
function plantAll() {
  rmSync(projectDir, { recursive: true, force: true });
  plant(PARENT, {});
  plant(CHILD_1, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
  plant(CHILD_2, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
  plant(SIDE, { origin: 'side', parentSession: PARENT });
  plant(CONTROL, {});
  fixturesPlanted = true;
}

let failures = 0;
function check(label, ok, detail) {
  if (ok) { console.log('  ok   ' + label); return; }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

const port = 9391;
const profile = mkdtempSync(join(tmpdir(), 'asdel-subagent-'));

const HELPERS = `
window.__asdel = {
  list() {
    const lists = [...document.querySelectorAll('ul.asdel-list')];
    return lists.length ? lists[lists.length - 1] : null;
  },
  nodes() {
    const list = this.list();
    return list ? [...list.querySelectorAll('li.asdel-row')] : [];
  },
  rows() {
    return this.nodes().map((li) => {
      const title = li.querySelector('.asdel-title');
      const meta = li.querySelector('.asdel-meta');
      return {
        title: title ? title.textContent : '',
        meta: meta ? meta.textContent : '',
        actions: [...li.querySelectorAll('button')].map((b) => b.textContent),
      };
    });
  },
  titles() { return this.rows().map((r) => r.title); },
  indexOf(id) { return this.titles().indexOf(id); },
  clickAt(index, label) {
    const li = this.nodes()[index];
    if (!li) return 'no-row-at-' + index;
    for (const b of li.querySelectorAll('button')) {
      if (b.textContent === label) {
        if (b.disabled) return 'disabled';
        b.click();
        return 'clicked';
      }
    }
    return 'no-button:' + [...li.querySelectorAll('button')].map((b) => b.textContent).join('|');
  },
  clickByText(text) {
    const el = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    if (!el) return 'not-found';
    if (el.disabled) return 'disabled';
    el.click();
    return 'clicked';
  },
  notice() {
    const el = document.querySelector('.asdel-notice-text');
    return el ? el.textContent : null;
  },
};
'ok';
`;

let chrome;
try {
  plantAll();

  chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });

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
  const extract = (expr) => evaluate(expr).then(JSON.parse);

  console.log('subagent lineage check\n');

  // Open Settings (documented shortcut, trusted CDP key event).
  const shortcut = { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188, modifiers: 3 };
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...shortcut }, session);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...shortcut }, session);
  await settle(3000);

  // Open the plugin's page in the Settings nav.
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('button')]
      .find((b) => (b.textContent || '').trim() === '归档管理');
    if (row) row.click();
    return !!row;
  })()`);
  await settle(2500);
  await evaluate(HELPERS);

  // The file-cleanup view is mounted-but-hidden with its own "扫描" buttons, so
  // a whole-document first-text lookup could click a hidden cleanup card while
  // the Sessions section is still loading. Wait for the visible Sessions scan.
  let scanClicked = 'not-found';
  const readyDeadline = Date.now() + 15000;
  while (Date.now() < readyDeadline) {
    scanClicked = await evaluate(`(() => {
      const b = [...document.querySelectorAll('.asdel-section .asdel-btn')]
        .find((x) => x.offsetParent !== null && (x.textContent || '').trim() === '扫描');
      if (!b) return 'not-found';
      if (b.disabled) return 'disabled';
      b.click();
      return 'clicked';
    })()`);
    if (scanClicked !== 'not-found') break;
    await settle(150);
  }
  check('the Scan button is present', scanClicked === 'clicked', scanClicked);
  // Read the notice BEFORE its 3s auto-dismiss, and poll for completion rather
  // than assuming a fixed latency (real native persistence listing/header
  // validation can take longer than the old synthetic fixture path).
  let titles = [];
  let scanNotice = null;
  const scanDeadline = Date.now() + 15000;
  while (Date.now() < scanDeadline) {
    const snapshot = JSON.parse(await evaluate(`JSON.stringify({ notice: window.__asdel.notice(), titles: window.__asdel.titles() })`));
    if (snapshot.titles.length > 0 || snapshot.notice !== null) {
      titles = snapshot.titles;
      scanNotice = snapshot.notice;
      if (titles.length > 0) break;
      if (snapshot.notice !== null && Date.now() + 300 < scanDeadline) {
        // A scan error persists in the notice area; the title list stays empty.
        break;
      }
    }
    await settle(100);
  }
  check('lists the orphan family head', titles.indexOf(PARENT) !== -1, JSON.stringify(titles));
  check('lists the unrelated control root', titles.indexOf(CONTROL) !== -1, JSON.stringify(titles));
  check(
    'never lists subagent or side-conversation children of a listed parent',
    titles.indexOf(CHILD_1) === -1 && titles.indexOf(CHILD_2) === -1 && titles.indexOf(SIDE) === -1,
    JSON.stringify(titles),
  );

  // The home may already hold unrelated orphans, so the count is READ OUT of the
  // message instead of hardcoded: this run planted exactly three related
  // children (two subagents + one side conversation), so the withheld number
  // must be at least three.
  const withheldMatch = /(\d+)\s*个(?:关联)?子会话|(\d+)\s*(?:related\s+)?(?:subagent|child)/i.exec(String(scanNotice));
  const withheldReported = withheldMatch === null ? NaN : Number(withheldMatch[1] ?? withheldMatch[2]);
  check(
    'the scan notice reports the withheld children',
    /忽略|ignored/i.test(String(scanNotice)) && Number.isFinite(withheldReported) && withheldReported >= 3,
    JSON.stringify({ notice: scanNotice, withheldReported }),
  );
  const noticeLayout = JSON.parse(await evaluate(`(() => {
    const box = document.querySelector('.asdel-notice');
    if (!box) return JSON.stringify({ exists: false });
    const icon = box.querySelector('.asdel-notice-icon');
    const text = box.querySelector('.asdel-notice-text');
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
    'the scan notice centers its official icon, text and close button',
    noticeLayout.exists === true
      && Math.abs(noticeLayout.iconMid - noticeLayout.boxMid) <= 0.75
      && Math.abs(noticeLayout.textMid - noticeLayout.boxMid) <= 0.75
      && Math.abs(noticeLayout.closeMid - noticeLayout.boxMid) <= 0.75
      && noticeLayout.iconHref === '#dsw-icon-check-circle-outline-regular'
      && noticeLayout.closeText === ''
      && noticeLayout.closeHref === '#dsw-icon-close-outline-regular',
    JSON.stringify(noticeLayout),
  );

  // Prepare a file-cleanup preview before deleting the session; the delete
  // should bump the cleanup revision and mark that preview stale.
  const openFilesTab = async () => evaluate(`(() => {
    const tab = [...document.querySelectorAll('.asdel-tab')]
      .find((b) => b.offsetParent !== null && (b.textContent || '').trim() === '文件清理');
    if (!tab) return 'not-found';
    tab.click();
    return 'clicked';
  })()`);
  const openSessionsTab = async () => evaluate(`(() => {
    const tab = [...document.querySelectorAll('.asdel-tab')]
      .find((b) => b.offsetParent !== null && (b.textContent || '').trim() === '会话清理');
    if (!tab) return 'not-found';
    tab.click();
    return 'clicked';
  })()`);
  check('the File cleanup tab can be opened before deleting', (await openFilesTab()) === 'clicked');
  await settle(250);
  const scanAllClicked = await evaluate(`(() => {
    const clean = [...document.querySelectorAll('.asdel-clean')].find((x) => x.offsetParent !== null);
    const b = clean && clean.querySelector('.asdel-clean-scan-all');
    if (!b) return 'not-found';
    b.click();
    return 'clicked';
  })()`);
  let scanAllReady = false;
  const previewDeadline = Date.now() + 15000;
  while (Date.now() < previewDeadline) {
    scanAllReady = await evaluate(`(() => {
      const clean = [...document.querySelectorAll('.asdel-clean')].find((x) => x.offsetParent !== null);
      if (!clean) return false;
      const cards = [...clean.querySelectorAll('.asdel-clean-card')];
      return cards.length === 4 && cards.every((c) => {
        const b = c.querySelector('.asdel-clean-scan');
        return b && b.textContent.trim() === '重新扫描';
      });
    })()`);
    if (scanAllReady) break;
    await settle(150);
  }
  check('Scan all completes a file-cleanup preview before the session delete', scanAllClicked === 'clicked' && scanAllReady, JSON.stringify({ scanAllClicked, scanAllReady }));
  check('the Sessions tab can be reopened', (await openSessionsTab()) === 'clicked');
  await settle(250);

  // Arm the parent and read the confirmation copy.
  const parentAt = titles.indexOf(PARENT);
  check('armed the family head', (await evaluate(`window.__asdel.clickAt(${parentAt}, '删除')`)) === 'clicked');
  await settle(1200);

  const armed = await extract(`JSON.stringify(window.__asdel.rows())`);
  const armedRow = armed.find((r) => r.title === '确认删除？');
  check('the row enters its confirmation state', armedRow !== undefined, JSON.stringify(armed.map((r) => r.title)));
  const armedButton = JSON.parse(await evaluate(`(() => {
    const row = document.querySelector('.asdel-row-armed .asdel-btn-danger');
    return JSON.stringify({
      exists: row !== null,
      solid: row ? row.classList.contains('asdel-btn-danger-solid') : false,
      background: row ? getComputedStyle(row).backgroundColor : null,
    });
  })()`));
  check(
    'the row danger action turns solid in confirmation',
    armedButton.exists === true && armedButton.solid === true && armedButton.background !== 'rgba(0, 0, 0, 0)',
    JSON.stringify(armedButton),
  );
  check(
    'the confirmation says how many children go with it',
    armedRow !== undefined && /3/.test(armedRow.meta) && /关联会话|related sessions|子会话|subagent/i.test(armedRow.meta),
    JSON.stringify(armedRow && armedRow.meta),
  );

  // Confirm: parent AND all related children must go; the control must stay.
  check('confirmed the delete', (await evaluate(`window.__asdel.clickAt(${parentAt}, '确认删除')`)) === 'clicked');
  await settle(2000);

  const after = await evaluate(`JSON.stringify(window.__asdel.titles())`).then(JSON.parse);
  check('the family head leaves the list', after.indexOf(PARENT) === -1, JSON.stringify(after));
  check('the control root is untouched in the list', after.indexOf(CONTROL) !== -1, JSON.stringify(after));

  check('the parent data directory is gone', !existsSync(join(projectDir, PARENT)));
  check('child 1 was removed with its parent', !existsSync(join(projectDir, CHILD_1)));
  check('child 2 was removed with its parent', !existsSync(join(projectDir, CHILD_2)));
  check('the side-conversation child was removed with its parent', !existsSync(join(projectDir, SIDE)));
  check('the control root still exists on disk', existsSync(join(projectDir, CONTROL)));

  const deleteNotice = await evaluate(`window.__asdel.notice()`);
  check('the success notice reports the related sessions', /3/.test(String(deleteNotice)), JSON.stringify(deleteNotice));
  const focusAfterDelete = JSON.parse(await evaluate(`(() => {
    const a = document.activeElement;
    return JSON.stringify({ tag: a ? a.tagName : null, type: a ? a.getAttribute('type') : null, cls: String(a && a.className || '') });
  })()`));
  check(
    'deleting a session does not jump focus into the search box',
    focusAfterDelete.type !== 'search' && !/(^|\s)asdel-search(\s|$)/.test(focusAfterDelete.cls),
    JSON.stringify(focusAfterDelete),
  );

  check('the File cleanup tab can be reopened after deleting', (await openFilesTab()) === 'clicked');
  await settle(300);
  const stalePreview = JSON.parse(await evaluate(`(() => {
    const clean = [...document.querySelectorAll('.asdel-clean')].find((x) => x.offsetParent !== null);
    if (!clean) return JSON.stringify({ exists: false });
    const cards = [...clean.querySelectorAll('.asdel-clean-card')];
    return JSON.stringify({
      exists: true,
      stale: cards.map((c) => { const b = c.querySelector('.asdel-clean-blocked'); return b ? b.textContent : ''; }),
      controls: clean.querySelectorAll('.asdel-clean-check').length,
    });
  })()`));
  check(
    'deleting a session marks older file-cleanup previews stale',
    stalePreview.exists === true && stalePreview.stale.length === 4
      && stalePreview.stale.every((text) => /预览已过期|Preview is stale/.test(String(text)))
      && stalePreview.controls === 0,
    JSON.stringify(stalePreview),
  );
  const rescanAllClicked = await evaluate(`(() => {
    const clean = [...document.querySelectorAll('.asdel-clean')].find((x) => x.offsetParent !== null);
    const b = clean && clean.querySelector('.asdel-clean-scan-all');
    if (!b) return 'not-found';
    b.click();
    return 'clicked';
  })()`);
  let rescanAllFresh = false;
  const rescanDeadline = Date.now() + 15000;
  while (Date.now() < rescanDeadline) {
    rescanAllFresh = await evaluate(`(() => {
      const clean = [...document.querySelectorAll('.asdel-clean')].find((x) => x.offsetParent !== null);
      if (!clean) return false;
      const cards = [...clean.querySelectorAll('.asdel-clean-card')];
      return cards.length === 4 && cards.every((c) => {
        const b = c.querySelector('.asdel-clean-scan');
        return b && b.textContent.trim() === '重新扫描';
      }) && !/预览已过期|Preview is stale/.test(clean.textContent || '');
    })()`);
    if (rescanAllFresh) break;
    await settle(150);
  }
  check('Scan all clears stale previews after the session delete', rescanAllClicked === 'clicked' && rescanAllFresh, JSON.stringify({ rescanAllClicked, rescanAllFresh }));

  console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
  ws.close();
} finally {
  if (chrome) chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  if (fixturesPlanted) rmSync(projectDir, { recursive: true, force: true });
  const leftovers = existsSync(projectDir);
  if (leftovers) console.log('WARNING: fixture directory still exists: ' + projectDir);
}

process.exit(failures === 0 ? 0 : 1);
