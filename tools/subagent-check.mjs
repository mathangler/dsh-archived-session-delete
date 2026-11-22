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

const PROJECT = '--asdel-subagent-fixture--';
const PARENT = 'session-00000000-aaaa-4aaa-8aaa-0000000000aa';
const CHILD_1 = '00000000-aaaa-4aaa-8aaa-0000000000c1';
const CHILD_2 = '00000000-aaaa-4aaa-8aaa-0000000000c2';
const CONTROL = 'session-00000000-aaaa-4aaa-8aaa-0000000000bb';

const projectDir = join(dshHome, 'sessions', PROJECT);

/** Write one session directory whose log opens with a real header record. */
function plant(id, extra) {
  const dir = join(projectDir, id);
  mkdirSync(dir, { recursive: true });
  const header = {
    version: 4,
    id: id,
    createdAt: Date.now() - 60000,
    cwd: dshHome,
    isSeeded: false,
    ...extra,
  };
  const log = JSON.stringify({ header: header }) + '\n';
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(log, 'utf8')));
  return dir;
}

let fixturesPlanted = false;
function plantAll() {
  rmSync(projectDir, { recursive: true, force: true });
  plant(PARENT, {});
  plant(CHILD_1, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
  plant(CHILD_2, { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 });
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
      .find((b) => (b.textContent || '').trim() === '已归档会话');
    if (row) row.click();
    return !!row;
  })()`);
  await settle(2500);
  await evaluate(HELPERS);

  check('the Scan button is present', (await evaluate(`window.__asdel.clickByText('扫描')`)) === 'clicked');
  // Read the notice BEFORE its 3s auto-dismiss, or it is gone by the time we look.
  await settle(2000);

  const titles = await evaluate(`JSON.stringify(window.__asdel.titles())`).then(JSON.parse);
  check('lists the orphan family head', titles.indexOf(PARENT) !== -1, JSON.stringify(titles));
  check('lists the unrelated control root', titles.indexOf(CONTROL) !== -1, JSON.stringify(titles));
  check('never lists a subagent child of a listed parent', titles.indexOf(CHILD_1) === -1 && titles.indexOf(CHILD_2) === -1, JSON.stringify(titles));

  const scanNotice = await evaluate(`window.__asdel.notice()`);
  // The home may already hold unrelated orphans, so the count is READ OUT of the
  // message instead of hardcoded: this run planted exactly two children, so the
  // withheld number must be at least two.
  const withheldMatch = /(\d+)\s*个子会话|(\d+)\s*subagent/i.exec(String(scanNotice));
  const withheldReported = withheldMatch === null ? NaN : Number(withheldMatch[1] ?? withheldMatch[2]);
  check(
    'the scan notice reports the withheld children',
    /忽略|ignored/i.test(String(scanNotice)) && Number.isFinite(withheldReported) && withheldReported >= 2,
    JSON.stringify({ notice: scanNotice, withheldReported }),
  );

  // Arm the parent and read the confirmation copy.
  const parentAt = titles.indexOf(PARENT);
  check('armed the family head', (await evaluate(`window.__asdel.clickAt(${parentAt}, '删除')`)) === 'clicked');
  await settle(1200);

  const armed = await extract(`JSON.stringify(window.__asdel.rows())`);
  const armedRow = armed.find((r) => r.title === '确认删除？');
  check('the row enters its confirmation state', armedRow !== undefined, JSON.stringify(armed.map((r) => r.title)));
  check(
    'the confirmation says how many children go with it',
    armedRow !== undefined && /2/.test(armedRow.meta) && /子会话|subagent/i.test(armedRow.meta),
    JSON.stringify(armedRow && armedRow.meta),
  );

  // Confirm: parent AND both children must go; the control must stay.
  check('confirmed the delete', (await evaluate(`window.__asdel.clickAt(${parentAt}, '确认删除')`)) === 'clicked');
  await settle(2000);

  const after = await evaluate(`JSON.stringify(window.__asdel.titles())`).then(JSON.parse);
  check('the family head leaves the list', after.indexOf(PARENT) === -1, JSON.stringify(after));
  check('the control root is untouched in the list', after.indexOf(CONTROL) !== -1, JSON.stringify(after));

  check('the parent data directory is gone', !existsSync(join(projectDir, PARENT)));
  check('child 1 was removed with its parent', !existsSync(join(projectDir, CHILD_1)));
  check('child 2 was removed with its parent', !existsSync(join(projectDir, CHILD_2)));
  check('the control root still exists on disk', existsSync(join(projectDir, CONTROL)));

  const deleteNotice = await evaluate(`window.__asdel.notice()`);
  check('the success notice reports the children', /2/.test(String(deleteNotice)), JSON.stringify(deleteNotice));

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

