# Changelog

All notable changes to this project are documented here. Versions are tagged in
Git; the README covers current behavior in detail.

## 0.8.7

### Compatibility and behavior

- Verified against DSH `0.4.1-alpha.2` and adapted to its native session
  deletion: the sidebar session menu now deletes a session together with its
  subagent sessions, side conversations and bound scheduled tasks, removes its
  projection-cache records, and announces every gone member through the Session
  Controller. The plugin still asks `workspaceRegistry.deleteSession` for its
  own deletes (keeping the live-writer release and stale-writer recovery), and
  keeps the archived page, orphan scan and file cleanup that native DSH lacks.
- `workspace/session-deleted` now bumps the cleanup generation, so a deletion
  started outside this plugin (for example from the native sidebar menu) marks
  open file-cleanup previews stale instead of leaving their counts looking
  fresh. The file-cleanup view also notices a session leaving the session list
  and marks older previews stale without rescanning or acting on them.
- On `0.4.1-alpha.2`, the plugin no longer broadcasts `api-session/removed`
  after a native deletion: the platform's Session Controller already does so,
  and the registry's `canDeleteSessions` capability bit identifies that
  runtime. Older runtimes keep the plugin's announcement (including the
  `workspace/session-deleted` listener).
- A Host that reports `canDeleteSessions: false` (for example SQLite session
  persistence) is refused with the stable `delete-unsupported` code before any
  lineage scan or file work; the client reads `capabilities.sessionDelete` and
  disables the delete actions with a localized explanation. Runtimes without
  the field keep the previous behavior.
- The plugin still refuses to delete a running session (or a running
  descendant) from its own page; use the native sidebar delete when stopping
  running work is intended.

### Documentation and engineering

- Updated README (English and Chinese), architecture docs, TODO and tool notes:
  corrected the stale "DSH has no session delete" and "the native delete does
  not clean projection caches" statements for `0.4.1-alpha.2`, and documented
  the native sidebar delete, scheduled-task cleanup and capability gating.
- Host-core coverage for `canDeleteSessions: false`, alpha.2-shaped registries
  (no duplicate announcement), cleanup-generation bumps from
  `workspace/session-deleted`, and the older-runtime announcement path.

## 0.8.6

### Behavior and robustness

- Session deletion now recovers when a persistence write handle outlives its
  live store entry — for example a session created but never attached to a
  workspace, or a detach whose disposal did not finish closing its writer.
  When `workspaceRegistry.deleteSession` or `SessionPersistence.reserveDeletion`
  refuses with an active-write-handle error, the plugin keeps the existing live
  detach and then closes this process's idle writer through its own `close()`
  path before retrying the native delete. Only in-process handles are touched:
  a lock held by another process, a running session and a backend without a
  writer table still refuse deletion, and the fallback is guarded by feature
  detection.
- `delete-failed` notices now show the host's raw error as a secondary line,
  and cleanup failure rows include it too. Previously every `delete failed: …`
  reason collapsed to the same localized sentence, hiding whether a writer was
  busy, a transaction failed or a log was unreadable.
- The delete response's step log records when a stale persistence writer was
  closed.

### Engineering

- Host-core coverage for stale-writer recovery on both native deletion paths,
  foreign write locks staying refused and running sessions never having their
  writer force-closed.

## 0.8.5

### Behavior and UX

- Host failures now carry a stable `code` alongside the raw message. The client
  maps known codes to English or Chinese reasons and keeps unknown failures
  verbatim; this covers unsupported persistence backends, unreadable session
  logs or live state, unsafe referenced spill entries, unknown lineage, running
  sessions and common filesystem codes (permission, busy, missing, not empty,
  too many open files, disk full, read-only).
- Read-only scans (`orphans`, `cleanupScan`) accept an `AbortSignal` and stop
  when the page is left or the view unmounts, including terminating worker
  threads and file streams. There is no automatic timeout, and session/file
  deletion remains non-cancellable.
- The session search box shows a match count and a clear button while it has
  text; clearing resets pagination and refocuses the input.
- The in-process reference caches are bounded LRU caches (512 files / 100,000
  digests each), and a scan that finds no surviving spill references clears its
  spill cache immediately instead of waiting for a later scan.

### Engineering

- Shared `useNotice` hook replaces the duplicated notice state and pausable
  timers in both views.
- Removed the unused host-side `humanSize` duplicate; the client owns the only
  implementation.
- Real-browser checks share `tools/lib/browser-check.mjs` for Chrome/CDP setup,
  page evaluation and cleanup.
- New `tools/release-check.mjs` downloads a release tarball twice, verifies
  determinism and prints/validates the pnpm integrity string.
- README split: usage stays in `README.md` / `README.zh.md`; platform history and
  implementation notes moved to `docs/architecture.md` /
  `docs/architecture.zh.md`.

## 0.8.4

### Behavior and UI

- Pagination for the archived list, the orphan list and the file-cleanup detail
  list: 100 entries initially, 100 more per "show more" click, with the remaining
  count on the button. Search filters the full source before pagination, a
  changed query or rescan returns to the first page, and counts, byte totals and
  delete scope still use the full candidate set.
- Orphan rows and cleanup detail rows show a relative last-modified time. The
  host now returns the newest file mtime for each orphan.
- Unarchive ignores repeat clicks while its request is in flight.
- Escape cancels an armed session-row or file-cleanup confirmation without
  deleting anything; typing targets keep their native Escape behavior.
- Copy fixes: the session confirmation hint and the file-cleanup introduction
  now match the real-time delete behavior (logs and indexes are removed, the
  projection cache is left to file cleanup). Chinese and English updated.

### Performance

- Attachment inventory skips `lstat` for digests already known to be referenced
  and reads metadata for the remaining candidates with a bounded pool, while
  keeping paths in directory order.
- Projection-cache batch eviction deduplicates with a `Set` instead of repeatedly
  scanning an array (removes an O(n²) path).
- Log scanning uses the worker pool only when the total input reaches about
  4 MiB; smaller scans stay on the main thread and avoid thread startup cost.
- Per-line log scanning reuses the two regexes and skips them when the line has
  no `sha256:` or `session-` marker.
- An orphan scan and a cleanup request each reuse one session-directory listing
  (and one lineage read) per request instead of enumerating twice.

### Engineering

- Added this changelog.

## 0.8.3

- Closing a session or cleanup notice (manually or by auto-dismiss) no longer
  moves focus to the search box or the delete button, so a scrolled long list no
  longer jumps back to the top.
- New `tools/scroll-focus-check.mjs` browser regression for focus and scroll
  stability on a long orphan list; `cleanup-check` also asserts the cleanup
  result does not refocus the delete button.

## 0.8.2

- Attachment reference scanning also reads referenced spill result files
  (including the active root and the current user's prior default `dsh-spill-*`
  roots, read-only) and extracts bare 64-hex attachment digests; unreadable or
  non-regular referenced entries fail closed.
- Projection-cache cleanup prefers batch `deleteMany` eviction and keeps
  per-item failures and byte accounting as a fallback.
- The attachment root prefers the active attachments service's `root`.
- Browser style assertions read the current `--dsw-radius-*` tokens instead of
  hard-coding pixel radii.

## 0.8.1

- Aligned buttons, segmented tabs, checkboxes, icons, cards, notices and danger
  states with the DSH settings visual system (light and dark themes).
- The cleanup confirmation prompt appears below the actions only while armed;
  the danger button keeps its exact rectangle across arm/cancel/re-arm.

## 0.8.0

- Real-time session deletion waits only for the native
  `workspaceRegistry.deleteSession` transaction and announces removed sessions;
  cache and spill leftovers are handled by the unified file-cleanup view.
- Unified file cleanup keeps four categories (spill, projcache, attachments,
  staging), adds Scan all / Clean all eligible, shares read-only inventory per
  request, recomputes candidates at delete time, and marks older previews stale
  after deletions or cleanups.
