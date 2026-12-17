# tools — verification scripts

Small, dependency-free scripts used while developing this plugin. They are kept
out of the published package (`files[]` in `package.json` lists only `lib/` plus
the patch and README), so they never ship to users.

Each script takes its inputs as arguments and prints a verdict; none of them
hardcode a machine path.

`npm run check` runs the two platform-neutral suites (`host-core-check` and
`route-check`); neither needs a browser or a running DSH.

## `host-core-check.mjs` — no browser, no shell, no arguments

Runs the real `createHandlers()` from `lib/host-core.js` against a synthetic DSH
home in the OS temp directory, covering `inspect`, `orphans` and `delete`, plus
the containment rules (removals stay inside the DSH home; a symlinked session
directory is unlinked, never its target). It also drives all four `cleanupScan` /
`cleanupDelete` categories with injected DSH home and temp roots: orphan spill
directories (including a configured spill root), orphan projection records,
unreferenced attachments (log + live references, 24-hour grace, running-agent
block, alias grouping, re-check at delete time) and expired staging files, plus
fail-closed behaviour for unreadable logs. A multi-log case covers the parallel worker
scan path and per-log cache invalidation after a log changes or a new session appears.
It asserts that no PowerShell transport has crept back into the module.

```bash
node tools/host-core-check.mjs
```

This is the check that catches the Windows-only regression class: it runs
identically on Windows, macOS and Linux, while the old PowerShell transport only
ever ran on Windows.

## `route-check.mjs` — no browser, no arguments

Boots the real `apply()` from `lib/index.js` against a minimal Cordis-like
context, captures the channel handler it registers on `connection.rpc.handle`,
and drives it the way the platform bridge does. Since the transport moved to the
Connection RPC channel, HTTP plumbing is no longer this plugin's job, so what it
proves is what the plugin still owns: the owner-only gate in front of a route
that deletes files, the endpoint/payload-shape/payload-size refusals, cancelled
requests, business failures staying inside the value envelope, and a full delete
including the subagent cascade. It also asserts that the plugin no longer injects
`shell` and does not depend on `webServer`.

```bash
node tools/route-check.mjs
```

## `cleanup-check.mjs` — real browser, throwaway Harness only

Plants one old candidate in each cleanup category under an isolated DSH home and
spill root, opens the plugin's sidebar page, and drives the real cleanup view:
the shared Sessions / File cleanup switch, each category's Scan preview and
expanded details, selecting all categories, the confirmation step, Delete,
automatic re-scan, result summary, deletion of the fixtures, and preservation of
fresh within-grace objects. It also asserts the footer danger button keeps the
exact same rectangle across arming, cancelling and re-arming, and that the result
notice is rendered after the footer. It verifies the result's close button, then
runs a second cleanup to prove a successful notice auto-dismisses after a few
seconds. It checks that the Sessions view is untouched and that Settings renders
the same switch. Finally it removes any fixture the check left behind.

```bash
node tools/cleanup-check.mjs "http://127.0.0.1:3400/?token=<TOKEN>" "<chrome.exe>" "<dshHome>" "<spillRoot>"
```

**Only run it against a throwaway DSH home and a host whose `TEMP`/`TMP` points at
`spillRoot`** — it writes fixtures and permanently deletes what it scans.

## `position-check.mjs` — no browser, no arguments

Checks the rule that the operated row keeps its list position in every phase of
a delete: armed, busy, and after the host's stream update has dropped the row
from the archive set. That last phase is the one that used to jump to the bottom.

```bash
node tools/position-check.mjs
```

Exits non-zero if the row moves.

## `orphan-path-check.mjs` — real browser, needs a running Harness

Reproduces the exact sequence reported from the UI: delete one **orphan**, then
arm a *different* orphan while the result notice is still alive, and check where
everything lands. Rows are addressed by index because arming a row rewrites its
title to the confirmation prompt — a title lookup silently stops matching
mid-flow, which is how an earlier revision of this check reported a spurious pass
while never deleting anything.

It asserts the four invariants the rewrite establishes: the deleted row leaves
immediately rather than on a timer; the result appears in the dedicated notice
area and not inside a list; arming a second row moves neither it nor its
neighbours (compared in pixels); and nothing resurfaces once the notice expires.

```bash
node tools/orphan-path-check.mjs "http://127.0.0.1:3220/?token=<TOKEN>" "<chrome.exe>"
```

It needs planted orphan fixtures — empty directories under
`<dshHome>/sessions/<any-project>/<session-id>/` are enough, since the scan
enumerates directories. **Give them no artifact file**: a stray `session.jsonl`
makes the workspace registry refuse to start (the backend expects
`session.v4.jsonl.zstd`).

Validated both ways: it passes on the current build and **fails on the previous
one** (8 failed checks, including the misplacement itself), so it genuinely
discriminates rather than merely passing.

## `subagent-check.mjs` — real browser, subagent lineage

Guards the two data-loss defects fixed in `0.3.0`:

1. the orphan scan matched **every** subagent session in the home, because a
   subagent is never workspace-accounted and never archived — on a real machine
   that made the list 100% children of healthy sessions;
2. deleting a session removed only that session, leaving its children behind as
   parentless logs the next scan then offered again.

It plants a real fixture family in the DSH home (a root, two subagent children,
and an unrelated root), drives the Settings UI, and asserts that the scan lists
only the two roots, that it reports the withheld children, that the confirmation
names the child count, and that confirming removes parent **and** children while
leaving the control root alone. Everything it plants is deleted in a `finally`.

```bash
node tools/subagent-check.mjs "http://127.0.0.1:3400/?token=<TOKEN>" "<chrome.exe>" [dshHome]
```

**It writes into the real DSH home** (unlike the other browser checks), so run it
against a Harness you do not mind touching; the fixture project directory is
removed on exit either way.

Fixture logs are zstd-framed `session.v4.jsonl.zstd`, which is what the
configured backend expects: a plain `.jsonl` in this home makes the workspace
registry complain ("uses .jsonl, but this backend is configured for compression
zstd").

Verified to be discriminating: against the pre-fix host half it fails six checks,
and its scan reports 25 orphans where the fixed build reports 0 plus 21 withheld.

## `bundle-load.mjs` — no browser

Loads the real client bundles with a `window.__ModuleLoader__` stub and a
minimal Cordis-like context, then calls `apply()` on each. This proves the
classic-script bundle contract (the loader id equals the package name, the
factory returns `apply`/`inject`) and that neither registrant throws.

```bash
node tools/bundle-load.mjs \
  <shipped-unarchive-sessions>/lib/client.js \
  lib/client.js
```

It also prints the resulting `settings.section` entries, which is how the
duplicate-id priority requirement was found: on DSH `0.1.6` both plugins
registered id `archived-sessions`, and a `list` slot rejects a duplicate **at
the same priority**. That is why this package registers with `priority: -1`.
On `0.1.7` the shipped page no longer exists, so the id is this package's alone
— the priority and the nav dedup are kept as insurance, not because of a
current collision.

## `boot-check.mjs` — real browser, exits non-zero on failure

Drives headless Chrome over the DevTools protocol, loads a running `dsh web`,
and asserts that the boot banner is absent and the shell painted. Use it after
changing anything the client half registers.

```bash
node tools/boot-check.mjs "http://127.0.0.1:3150/?token=<TOKEN>" "<chrome.exe>"
```

## `nav-check.mjs` — real browser, nav verification

Opens Settings and reports the boot verdict plus every nav row carrying the
Archived-sessions label: how many there are and their text.

Use it after a DSH upgrade, or whenever the nav could regress. The expected
result is **one** row reading `归档管理` / `Archived sessions` with no `<ZWSP>`
left. On DSH `0.1.7` the shipped page is gone, so a second row would mean a
duplicate arrived from somewhere else. (The old zero-width marker and
`data-asdel-nav` attribute were removed in 0.3.5 together with the client-side
observer that consumed them.)

```bash
node tools/nav-check.mjs "http://127.0.0.1:3200/?token=<TOKEN>" "<chrome.exe>"
```

## `nav-dup-check.mjs` — real browser, nav-label duplication

Guards the DSH `0.2.2` regression where one nav row read **`已归档会话已归档会话`**.

`0.2.2` gave the nav cell a `settings.section.icon` sub-slot rendered *before*
the label, so the cell's first `<span>` became the icon seat. The plugin used to
strip its zero-width identity marker with `cell.querySelector('span')`, which
then wrote the label into the icon seat as well, and the row showed the name
twice. The fix targets only the span that actually carries the marker.

```bash
node tools/nav-dup-check.mjs "http://127.0.0.1:3200/?token=<TOKEN>" "<chrome.exe>"
```

Asserts: exactly one archived-sessions nav cell; the label occurs exactly once
in its text; the icon seat still holds an `<svg>`; no zero-width marker is left
in the rendered label.

Verified to be discriminating — on the pre-fix `lib/client.js` it reports
`text="已归档会话已归档会话" occurrences=2 iconSvg=false` and fails two checks.

## `sidebar-check.mjs` — real browser, left-sidebar entry

Drives the plugin's left-sidebar entry: it finds the panel-list button carrying
the plugin label in the sidebar navigation, clicks it, and asserts the platform
selected the panel (`aria-current="page"`), the main area shows the plugin's own
page (heading, one-line hint, shared section body, search box, Scan button) and
that an orphan scan from that page lands in its notice area without a page
exception. It also asserts the entry's position — after 技能 and before
用量统计 — in the sidebar panel list and again in the Settings navigation.
Read-only apart from the scan.

```bash
node tools/sidebar-check.mjs "http://127.0.0.1:3290/?token=<TOKEN>" "<chrome.exe>" [screenshot.png]
```

## Opening Settings in the browser checks

Every browser check must first open Settings, and that entry point has moved
twice: `0.2` hid it inside the account menu, and `0.2.2` no longer opens that
menu from a synthetic in-page click. The checks therefore try, in order:

1. the documented shortcut **Ctrl+Alt+,**, dispatched as a *trusted* CDP
   `Input.dispatchKeyEvent` (the only method that works on `0.2.2`);
2. a control whose `aria-label` reads `设置` / `Settings`;
3. the account menu, for older builds.

If a future build moves the entry again, extend the ladder in all four checks:
`boot-check`, `nav-check`, `nav-dup-check`, `metadata-check`,
`orphan-path-check`.

## `metadata-check.mjs` — real browser, display metadata

Plugin Manager and Settings read a bundle's title and description from its
**exported locale JSON** (`locale/*.json`) without activating the plugin, so
installation alone does not establish what a person sees. This opens Settings,
goes to the Plugins page, and asserts that the localized title and description
appear, that the raw package name is not used as the title, and that the shown
locale matches the active UI language.

```bash
node tools/metadata-check.mjs "http://127.0.0.1:3310/?token=<TOKEN>" "<chrome.exe>" [package] [browser-lang]
```

The Plugins inventory loads asynchronously — it needs a few seconds before the
rows exist, which is why the check waits rather than sampling immediately.

**Second locale.** DSH resolves the language from `LOCALE_IDS` (`zh`, `en`) and
the active locale id is the *filename stem* of the matching `locale/<id>.json`.
The active language comes from a **preference stored in the Host settings
document**, so it cannot be forced from the browser: `--lang` and
`Emulation.setLocaleOverride` both leave `navigator.language` overridden but do
**not** change DSH's choice when an explicit preference exists. To exercise the
other locale, switch the language in Settings, run this check, then switch back.
The optional `browser-lang` argument only helps on a Host with no stored
preference, where DSH auto-detects.

## `browser-diag.mjs` — real browser, diagnostics

The same harness, but instead of asserting it dumps every captured console
entry, exception, and unhandled rejection. Use it when `boot-check.mjs` fails
and you need the underlying cause.

```bash
node tools/browser-diag.mjs "http://127.0.0.1:3150/?token=<TOKEN>" "<chrome.exe>"
```

## Verifying the live-store forget (manual)

`host-core-check.mjs` covers the rule and every guard with a store double. There is
deliberately **no browser script** for it, because automating it is not honest
cheaply:

- the symptom needs a session that is **live in the Host**, and the platform
  creates a session lazily — clicking *New session* only opens a blank draft
  (`data-conversation-session` keeps pointing at the previous id) until a first
  message is sent, so a test would have to spend a real model call;
- the alternative is deleting one of the user's real sessions, which a test must
  never do;
- an isolated `DSH_HOME` boots fine, but carries its own empty `profiles/`, so the
  plugin would have to be installed into it first — more machinery than the
  assertion is worth.

Verify it by hand instead, on a session you were already using:

1. delete an **archived** session from Settings → Archived sessions;
2. the success notice no longer says a restart is needed;
3. **reload the page (F5)** — the row must not reappear under the ungrouped
   bucket, and no `dsh web` restart is required.

If a restart note still appears, the store seam was refused: the session was
running, or the runtime renamed `SessionStore.store` / `entry.detach`, and the
delete fell back to the old behaviour. The step log in the delete response names
which case it was (`skipped-running`, `unavailable`, `failed`).

## Notes

- Every browser script launches Chrome with its own throwaway
  `--user-data-dir` under the temp directory and kill only that process, so they
  never touch a browser the user already has open.
- `dsh` on PATH is a POSIX shell script on Windows, so start the server with
  `node <nodejs>/node_modules/@deepseek-ai/dsh/lib/bin.js web --port <n> --no-open`
  and scrape the printed `?token=` for the URL.
- A profile installed with `file:` holds a **copy**, not a link, so re-run
  `dsh plugin --profile web remove <pkg>` then `add` after editing `lib/`.
