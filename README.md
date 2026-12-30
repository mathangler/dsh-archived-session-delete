# dsh-archived-session-delete

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai) plugin for the web Settings
dialog and sidebar: the **Archived sessions** page gains a permanent **Delete**
action per row, can scan and delete **orphan sessions**. Modern DSH deletes sessions
through its native registry transaction; a separate **File cleanup** view is the unified
safety net for four global leftover classes: unowned spill files, orphan projection-cache
records, unreferenced attachments and expired attachment staging files.

DSH otherwise has no session delete — archiving only hides a session, and the
GUI's only "Delete" removes a *workspace registration* while keeping every
session log.

> **Deletion is permanent.** There is no Recycle Bin, no undo, and no dry-run.

## Requirements

- DSH `0.4.1-alpha.1` (older runtimes keep their fallbacks)
- Node.js `>=20`
- The `web` profile (this plugin ships a browser half)
- **Windows, macOS or Linux** — no PowerShell/`pwsh` and no POSIX shell is
  required (see [Platform support](#platform-support))

Verified on DSH `0.4.1-alpha.1`, pnpm `12.30.1`.

## Install

```sh
dsh plugin --profile web add github:mathangler/dsh-archived-session-delete
```

Restart the profile, then open **Settings → Archived sessions**.

`dsh plugin` forwards to pnpm inside the profile directory, and DSH folds any
dependency declaring `dsh.bundle.patch` into `dsh.profile.bundles`
automatically — no config edit needed.

## Update

```sh
dsh plugin --profile web update dsh-archived-session-delete
```

`update` re-resolves the `github:` spec and moves to the newest commit
(verified: `5465cd8` → `62c56c1` → `4e3db86`, and a second run reports
"Already up to date"). Restart the profile afterwards.

If an `update` ever appears to be a no-op — for example after re-tagging or
force-pushing — fall back to reinstalling the spec:

```sh
dsh plugin --profile web remove dsh-archived-session-delete
dsh plugin --profile web add github:mathangler/dsh-archived-session-delete
```

## Uninstall

```sh
dsh plugin --profile web remove dsh-archived-session-delete
```

Restart the profile. Removing the row removes its route and its Settings page;
nothing else about the composition changes. **Sessions already deleted stay
deleted** — uninstalling does not bring them back.

## Usage

The page is reachable from two places: the **Archived sessions** section in
Settings, and an entry in the **left sidebar's panel list** (the same archive
icon the Settings navigation uses). Both surfaces register at `order: 40`, which
places the entry after 技能 (25/30) and before 用量统计 (40/100). Both open the same page; the sidebar
one renders it as a full main-area page with its own heading and one-line hint.
The entry carries no badge and never scans on its own, and the page starts fresh
each time it is opened from the sidebar.

Each archived row offers **Unarchive** and **Delete**. Delete asks for an
in-row confirmation first: the confirm and cancel buttons occupy the same two
fixed-width slots as the buttons they replace, so the pointer target does not
move between the two clicks. The row leaves only once the host confirms, and a
failure leaves it exactly where it is, back at its idle buttons.
Unarchive ignores repeat clicks while its request is in flight. Pressing **Escape**
cancels an armed session-row or file-cleanup confirmation without deleting
anything; typing targets keep their native Escape behavior (such as clearing the
search box).

Results are reported in a **notice area pinned to the bottom of the panel**, one
message at a time: success and scan outcomes dismiss themselves after three
seconds and offer a close button, while a failure stays until you close it or the
next notice replaces it. The notice is the section's last child, so it is added
*after* every row rather than pushing one down — **no row ever moves because a
result was reported**. The area is an `aria-live` region.
Closing a notice (manually or through auto-dismiss) never moves focus to the
search box and never scrolls the list back to the top.

Below the list, **Orphan sessions** is separated by a divider and offers a
**Scan** button. The scan walks every session directory, so it runs on demand
rather than automatically, and reports its outcome in the same notice area.

The archived list, the orphan list and the cleanup detail list are paginated at
**100 entries**: a "Show more" button at the end names how many remain. Search
filters the full source before pagination, changing the query or rescanning
starts a list at its first page again, and pagination only limits the rendered
DOM — counts, byte totals and what a delete covers always use the full set.
Orphan rows and cleanup details show a relative last-modified time.
While the search box has text it shows the match count and a clear button;
clearing resets pagination and returns focus to the box.

### What a delete removes

Deleting a session removes that session **and every subagent or side-conversation
session beneath it**. Ordinary forks and rewind children stay independent. Per
session in that family:

| Target | Location |
|---|---|
| Session data directory | `<dshHome>/sessions/<project-dir>/<id>/` |
| Cache record | `<dshHome>/storages/session_projcache/sessions/<id>.json*`: the modern native delete no longer removes it; file cleanup's orphan projection-cache category handles it. The legacy `reserveDeletion` / direct-filesystem fallbacks still clean it on a best-effort basis |
| Index entries | `global.archivedSessionIds`, `tables.workspaces[*].sessionIds` |
| Live store entry | the Host's in-memory session store, so a refresh stops listing it |

The confirmation says how many related sessions will go with it whenever that
count is above zero, and the success notice repeats the number.

**Real-time deletion waits only for the native delete and announces removal.** On the modern
path the plugin waits for `workspaceRegistry.deleteSession` to succeed (first releasing a live
writer that blocks it when necessary), immediately announces `api-session/removed` once for
every gone member, and returns. It does not synchronously evict the projection cache, enumerate
or sweep residue directories, or clean spill for that session. The `workspace/session-deleted`
listener likewise only announces removal and never touches caches or files. The unified file
cleanup below handles those leftovers; legacy runtime fallbacks retain their existing cache
and residue cleanup.

**Subagent and side-conversation sessions are never offered separately.** A
session is a *root* when its `origin` is neither `subagent` nor `side`, or when
its parent session no longer exists — and "exists" is answered by the parent's
directory, not by whether its log could be read. So a child of a live session is
never listed, while a subagent child whose parent was deleted becomes a root
itself and is labelled *subagent child (parent session is gone)*. Only roots are
listed; owned children travel with their parent's delete.

**Orphan sessions** are on-disk session directories that no workspace owns, no
archive entry hides, **and that stand on their own**. Before `0.3.0` the first
two clauses were the whole definition, which matched every subagent in the home
— a subagent is never workspace-accounted and never archived — so the list
consisted of live sessions' children and deleting them damaged those sessions.
The scan reports how many children it withheld.

Lineage comes from the `origin` and `parentSession` fields of the header record
at the start of each session log. Only records marked `origin: 'subagent'` or
`origin: 'side'` are followed, matching DSH's native deletion-set rule: an
ordinary fork or `rewind` child that kept a `parentSession` is a session in its
own right and is never removed with its source.

If lineage cannot be read at all, the scan **refuses** and says so rather than
guessing — an unknown parentage must never degrade into "everything is a root"
on a destructive list. The same principle applies per session: a child whose
log/header is unreadable is withheld (counted in `withheld`) rather than
promoted to a root orphan. Custom session ids are decoded from DSH's on-disk
`~XXXX` segment encoding (for example `team:alpha` lives in `team~003Aalpha`);
unknown directory names make destructive cleanup fail closed.

### File cleanup (unified safety net for global leftovers)

The top switch offers **Sessions / File cleanup** and is shared by the Settings
section and the sidebar page; Sessions remains the default. Session deletion owns
the session log and native indexes; file cleanup does not duplicate those steps and
handles **global legacy, failure, externally deleted and unowned leftovers**, including
projection-cache records that the modern native delete no longer evicts immediately.

File cleanup keeps four category cards. A toolbar above them offers **Scan all** and
**Clean all eligible**. Scan all scans the four categories in one request and shares one
read-only inventory inside that request (session-id set, live snapshot, active spill root,
attachment groups and reference scan). Clean all eligible ticks every fresh category that
is not blocked by a safety gate and enters the same confirmation step; the confirmation
button still has to be pressed. Per-category **Scan**, selection and deletion remain.
The host **recomputes every candidate at delete time** rather than trusting the preview,
rescans the selected categories automatically afterwards and shows a result notice.
Successful cleanup notices auto-dismiss after about three
seconds and always offer a close button; failure or partial-failure notices
persist until dismissed or superseded, matching the Sessions notice behaviour.
The timer pauses while the notice is hovered or focused. Failed items remain
listed with a reason.

The host increments a **cleanup generation** after every successful session delete or file
cleanup. Settings and the sidebar may each mount a cleanup view; when any view deletes a
session or finishes a cleanup, older previews in the other views are marked
**"Preview is stale — scan again"**, their selections are cleared and deletion from stale
data is disabled. Nothing rescans automatically, so a real-time delete never triggers an
expensive log scan; press **Scan all** to restore fresh previews.

The footer gives the danger and cancel actions fixed-width slots. The confirmation or
working message appears below the buttons only while armed or busy; idle reserves no
empty line. The button's position and size therefore do not change from **Delete selected**
to its confirmation or after cancelling and re-arming. The result notice is rendered
after the footer and sticks to the bottom, so its appearance never pushes cards or buttons.
A successful cleanup result dismisses itself after about three seconds and always
offers a close button; failure or partial-failure notices persist until dismissed
or superseded, matching the Sessions cleanup notice behaviour.

Controls follow DSH's official visual system: compact outlined buttons (28px high,
8px radius, inset hairline and 2px focus ring), the official segmented control,
16px checkboxes, product-sprite icons and a `FailureNotice`-style notice surface.
Cards use the official `settings-card` fill, stroke and 20px radius. Every color comes
from theme tokens, so dark mode follows automatically. Ordinary danger entry points
use a red outline; the final confirmation button turns solid red. Notice icons, text
and close buttons share one vertical centerline.

| Category | Candidate rule | Notes |
|---|---|---|
| Orphan spill files | `session-<first 12 hex of sha256(session id)>/` under the **current live `spillStore` root only**, matching no existing session directory or live session and referenced by no surviving session log or readable live state | `dsh-spill-*` roots in the shared OS temp directory carry no home/process ownership marker, so unknown roots are left to DSH's own age sweep instead of risking another DSH home's live spill data; never removes the spill root itself; no age threshold; blocked while any agent is running; refused if any surviving log is unreadable/unparseable or the persistence backend is unsupported; references are re-checked at delete time |
| Orphan projection cache | `storages/session_projcache/sessions/<id>.json*` whose id has no existing session | Evicts in-memory records through `storageDomain` before removing files: batches records in one `deleteMany` when the table supports it (falling back to per-record `delete` on failure/unavailability while preserving per-record failures); deleted-session records are handled here too because the modern native delete only transacts history/indexes; surviving sessions are untouched |
| Unreferenced attachments | Objects under the active attachment store root (the live `LocalAttachmentStore.root`, or `attachments/v1/` for older/test contexts), in `objects/`, `file-objects/` or `files/`, referenced by no surviving session log (or readable live session state), by no referenced spill full-result file, and unmodified for more than 24 hours | Blocked while any agent is running; refused with an error if any surviving log is unreadable/unparseable, contains a newline-free line over 32M characters, belongs to a non-JSONL persistence backend this scan cannot read, or if a referenced spill file is unreadable or a referenced spill directory contains a non-regular entry; references and the 24-hour condition are re-checked at delete time |
| Expired attachment staging files | Leftovers in `attachments/v1/tmp/` unmodified for more than 24 hours | Normally empty because a completed upload cleans its own staging file; not blocked by the running-agent gate and judged only by the 24-hour mtime threshold |

Scanning unreferenced attachments and orphan spill files decompresses and validates every uncached surviving
session log. It uses a bounded worker pool only when the total log input reaches about 4 MiB
(up to 8 workers, largest logs first; smaller scans stay on the main thread to avoid thread
startup overhead, with an in-process sequential fallback when threads are unavailable); unchanged logs are cached
in the host process by `size/mtime/ctime/inode`, while new or modified logs are rescanned
and unreadable/unparseable logs are never cached. A cold scan can still take seconds on a
large history; repeated scans are usually a few hundred milliseconds. The running-agent
check and readable live-session state cover only the current DSH host process; do not run
attachment or spill cleanup while several hosts share the same DSH home.

Scans and previews are read-only and **cancellable**: the orphan scan and cleanup
scans receive an `AbortSignal` and stop when the page is left or the view unmounts.
There is no automatic timeout, so a slow home can still finish; deleting sessions
and files is never cancelled midway. The in-process reference caches are bounded
LRU caches (512 files / 100,000 digests each), and a scan that finds no surviving
spill references clears its spill cache immediately. Failure notices use stable
host error codes with English or Chinese wording; unknown failures keep the raw
host message.

`dsh-spill-policy` writes over-budget tool results into a full result file and records the readable attachment
paths of omitted images there; the session log may retain only the spill path. Attachment reference scanning
therefore also **read-only** inspects regular files in spill directories referenced by surviving sessions,
collecting attachment refs from their contents (including bare 64-hex attachment digests without a `sha256:`
prefix). Results are cached by `size/mtime/ctime/inode`. The inspected roots are the active `spillStore` root
plus the current user's prior default `dsh-spill-*` roots under the OS temp directory; prior roots and their
spill files are never deleted. If a referenced spill file is unreadable, or a referenced spill directory
contains a symlink or other non-regular entry, attachment cleanup fails closed. An unreferenced spill
directory does not protect the attachments mentioned inside it.

**Not included:** the derived request-image cache `cache/attachments/request-images/`
(recorded in [TODO.md](TODO.md) for later evaluation), `dsh-subprocess-*` logs,
Office Kit outputs, other plugins' state and files in session working directories.
Orphan session directories remain handled by the Orphan sessions scan on the
Sessions tab.

**Cross-platform:** cleanup uses only Node's `node:path`, `node:os` and
`node:fs/promises` — no PowerShell, bash or platform command. The only spill root
considered is the one exposed by the current host's live `spillStore` service.
Windows read-only attributes/busy files and POSIX permission failures are reported
as failed items without blocking other candidates.

## Known limitations

- **Permanent by design.** No undo, no Recycle Bin, no dry-run.
- **Orphan detection is on demand**, not a background sweep.
- **A live session is asked to leave the Host's memory, through an internal
  seam.** The UI's session list is `sessionQuery.listSessions()`, which **merges
  the Host's in-memory Session store** with what is on disk, so a session that was
  activated in this process kept being listed after its files were gone — and
  surfaced under the ungrouped bucket, since its archive and workspace entries
  had just been cleared. Historically only a restart removed it. Since `0.3.2` the
  delete asks the store to forget the entry, using the detach closure the store's
  own record carries, which is the same teardown the platform runs when an agent's
  owning fiber unloads: it drops the entry, clears the weak attachment and emits
  `session/disposed` so other subsystems release their caches.

  Those members (`SessionStore.store`, `entry.detach`) are internals, not
  documented service methods, so every access is optional and every refusal is
  reported as data. A session that is **running** is never forgotten (`append`
  and `flush` require a live entry), and if a future runtime renames those members
  the delete degrades to the previous behaviour instead of throwing. The delete
  response still carries `live`, so the success notice says when a row will need a
  restart after all.

  **The modern native delete transaction itself is complete** — history, native
  indexes and the in-memory listing are removed. That session's projection cache
  and spill residue are no longer handled synchronously; unified file cleanup
  handles them. Legacy fallbacks still best-effort clean cache, residue and indexes
  during deletion.
- **A stale in-process writer is closed through the backend's own path.** If a
  persistence write handle outlived its live session entry (for example after
  a failed creation or an incomplete detach), the native delete refuses with
  "already owned by an active write handle". The plugin then closes that
  process's idle writer through `sessionPersistence.tracker.writers` and
  retries, so the session stays deletable without a Host restart. This is an
  internal seam like `SessionStore.store`: every access is guarded, a backend
  without that table degrades to the previous refusal, a lock held by
  **another process** is never broken, and a running session is never touched.
  When deletion still fails, the `delete-failed` notice shows the host's raw
  error on a second line instead of only the localized summary.

## Development

`tools/` holds the verification scripts and is excluded from the published
package — see [tools/README.md](tools/README.md). From a checkout, `npm run
check` runs the client static/dictionary suite, the host-core suite and the
RPC-route suite.

Deletion, lineage and file-cleanup internals are documented in
[docs/architecture.md](docs/architecture.md). `tools/release-check.mjs <tag>`
re-downloads a release tarball twice and prints the pnpm integrity string.

Working from a local checkout, install with `file:` instead; it is linked, so
edits apply without reinstalling. `file:` and `github:` specs replace each
other, so switch back to `github:` before verifying a release.

## License

MIT — see [LICENSE](LICENSE).
