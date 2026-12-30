# Changelog

All notable changes to this project are documented here. Versions are tagged in
Git; the README covers current behavior in detail.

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
