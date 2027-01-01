# Architecture and implementation notes

[中文](architecture.zh.md) | [README](../README.md)

This document keeps the detailed platform history, transport notes and safety rules that used to live in the README. Installation and day-to-day use are covered in the [README](../README.md).

## Platform support

Windows, macOS and Linux are supported by one code path. The host half does its
filesystem work with `node:fs` and builds every path with `node:path`, so the
separator, the encoding and the delete semantics come from the runtime platform
rather than from a generated script.

This was not always true. Up to `0.1.5` the host half assembled **PowerShell**
scripts and ran them through `ctx.shell`. That seam is not a PowerShell seam:
`@deepseek-ai/dsh-shell` is an *abstract bash executor*, and the host composes
exactly one provider —

| Platform | Provider | What actually ran |
|---|---|---|
| Windows (`win32`) | `@deepseek-ai/dsh-pwsh-*` | `pwsh -NoLogo -NoProfile -NonInteractive -Command <script>` |
| macOS (`darwin`), Linux | `@deepseek-ai/dsh-bash-*` | `bash -c <script>` |

So on macOS and Linux the PowerShell text was handed to bash, which answered
`bash: =: command not found` and `syntax error near unexpected token '('` and
exited non-zero. Every operation failed with *"could not locate the session on
disk"* (or *"could not scan session directories"*). Two smaller Windows-only
assumptions failed for the same reason: a hardcoded `'\\'` path joiner produced
`~/.dsh\sessions` — a legal filename on POSIX, not a directory — and the
`cacheRoot` was spelled with backslashes.

`0.2.0` removes the shell dependency entirely. `ctx.shell` is no longer injected
and the row itself needs nothing but `webServer`; the RPC channel additionally
waits for `connection`.

## Implementation notes

- **Index pruning goes through the live registry**, not the file. The running
  Host holds `workspace.json` in memory and rewrites it wholesale on its next
  mutation, so editing that file is silently reverted. The host half prunes via
  `workspaceRegistry.unarchiveSession` and `Workspace.detachSession`; workspace
  lookups use `workspaceRegistry.resolveBySession(id)` on modern registries and
  fall back to walking `registry.list()` on older ones.
- **Legacy runtime fallbacks keep the original write ordering.** Without native
  `workspaceRegistry.deleteSession`, the plugin clears cache and history first; only
  after history deletion succeeds does it prune indexes: 1. detach from Workspace
  accounting, 2. announce `api-session/removed`, 3. clear the archive entry (and
  pinned entry). If a legacy path fails before history deletion it leaves indexes
  untouched for retry. The modern native path lets DSH prune history, workspace,
  archive and pin state itself; the plugin does not prune them again.

  Two separate traps explain the legacy path's index ordering. The grouped list shows a session when a
  workspace owns it *and* it is not archived — but the **ungrouped** bucket keys
  on the opposite (not owned), so detaching alone would relocate the row rather
  than hide it. And the archive set is what *hides* a session everywhere, so
  clearing it while the browser still holds the session's summary makes the row
  appear. `api-session/removed` is the platform's own signal for "this session
  is gone" (the shipped Session controller emits it from `session/disposed`, and
  the browser side answers it with `handleSessionRemoved`), so announcing it
  before step 3 is what lets the row leave the sidebar. A brief flash while the
  writes land is expected; a row that *remains*, or a cleared archive entry
  pointing at nothing, is not.
- **Nothing is ever rendered INTO a list.** Each list is a plain projection of
  its source filtered by the search box, so a row's position is a function of
  that source order alone. An earlier revision painted the operated row (and its
  result) into the list from a client-owned snapshot, re-inserted at a
  remembered index — and that index was measured against a list that still
  contained the deleted row. The next interaction then captured a position that
  no longer existed, so a second delete landed its row one slot off. Removing
  the remembered index, the snapshot re-insertion and the lingering window
  removes the whole class: there is no second writer that could disagree about
  where a row goes. `tools/orphan-path-check.mjs` drives exactly that reported
  sequence and fails on the old build.
- **Every registry-global id set is pruned, and a missing one degrades quietly.**
  DSH `0.1.7` added `pinnedSessionIds` beside `archivedSessionIds`, giving an id
  a second way to outlive its session; the delete clears whichever set holds it,
  so neither can keep a pointer to a session that no longer exists. A runtime
  with no pin set reads as "nothing is pinned" rather than throwing, which is
  how one package covers `0.1.7` and earlier without a version check.
- **This package owns the `archived-sessions` section id.** No shipped package
  has registered that page since `0.1.7` (DSH `0.3.0` retired the archived view
  in favour of the sidebar's archive filter), so the section is this package's
  alone; the platform still maps that id to the archive nav icon in the Settings
  shell, which is why the id is kept rather than invented. The `priority: -1`
  registration is retained as cheap insurance in case a future release restores
  a shipped page for the same id. The old nav-row dedup — a zero-width marker
  plus a body-wide MutationObserver that had to run on every DOM mutation until
  the row was found — was removed in 0.3.5: with no sibling page there was
  nothing to retire, and the observer cost a full-document query on every
  mutation while Settings had not been opened yet.
- **Lineage prefers the native session listing.** On modern DSH runtimes
  (`SessionPersistence.capabilities` + `reserveDeletion`) `sessionPersistence.list()`
  supplies the normalized logical headers (`origin`, `parentSession`, …), so the
  plugin does not have to parse every healthy log itself. The disk directory
  census still runs for every scan and raw headers are read only for sessions the
  native listing omitted; an unreadable/corrupt log is therefore still withheld,
  never promoted to a root orphan. Older runtimes keep the pooled raw-header
  reader (`SCAN_CONCURRENCY`). The parent→child index is built once per lineage
  read instead of once per `descendantsOf` call.
- **Deletion prefers `workspaceRegistry.deleteSession`.**
  The native registry collects the whole subagent + side-conversation family,
  dispatches `workspace/session-stop` to release live holders (on DSH
  `0.4.1-alpha.2` also stopping bound scheduled tasks), takes every member's write
  lock, deletes stored history descendants-first, prunes header
  index/workspace/archive/pin state and emits `workspace/session-deleted`. In
  alpha.2 the Schedule service forgets the deleted sessions' remaining tasks and the
  projection cache drops their records on that event; older runtimes only had the
  pre-delete stop. The plugin keeps its running-session veto and returns as soon as
  the native delete succeeds, without waiting for cache eviction, residue sweeps or
  spill cleanup. Announcements follow the runtime: alpha.2's Session Controller
  emits `api-session/removed` for every gone member itself, so the plugin does not
  announce again when the registry exposes the alpha.2 `canDeleteSessions`
  capability bit; older runtimes still get the plugin's announcement. A listener
  on `workspace/session-deleted` bumps the file-cleanup generation for every
  deletion (including the native sidebar menu, which never enters this plugin's
  RPC) and, on older runtimes, announces removal; it never touches caches or
  files. If a
  live root writer blocks the registry, the plugin detaches the live store entry
  and briefly retries; when the writer outlived its live entry (or a detach did
  not finish closing it), the plugin closes this process's idle handle through
  the JSONL backend's `tracker.writers` and retries. A lock held by another
  process has no in-process entry and stays refused, and a running session is
  never touched. The client shows the raw host error below a `delete-failed`
  summary; a delete refused by the alpha.2 capability bit (`canDeleteSessions` /
  client `capabilities.sessionDelete` false) is returned as `delete-unsupported`
  with its actions disabled in the UI. `WorkspaceUnknownSessionError` keeps the old idempotent
  stale-index cleanup. On older runtimes without `deleteSession`, the plugin
  falls back to its per-target `SessionPersistence.reserveDeletion`
  path (cross-process lock, native residue handling, the same live-writer
  detach and stale-writer release, and cache eviction/residue sweeping),
  and older still without that API keep the direct-filesystem path. Native
  `~deleting-*` residue directories are skipped by strict cleanup and left for
  the backend's next listing.
- **Transport.** One RPC channel (`/archived-session-delete`) registered with
  `connection.rpc.handle`, the same seam the shipped Timeline plugin uses. The
  platform's Connection service owns the mount, the Host/Origin authority check,
  the browser credential check, the JSON envelopes and `rpcId` correlation, so the
  plugin keeps only what is its own: an **owner-only** gate
  (`peer.principal.kind === 'owner'`, because the channel admits every live Peer
  and this one deletes files), a 64 KiB payload ceiling, endpoint validation, and
  business failures inside the value envelope so they reach the notice area
  instead of turning into a transport error.
- **Filesystem work lives in `lib/host-core.js` on `node:fs`.** That module is
  transport-free and platform-free, which keeps the channel adapter a thin,
  auditable shim and lets the delete rules be exercised with no browser, no
  shell and no DSH process (see [Development](../README.md#development)). Removals are
  confined to the DSH home, symlinked directories are counted but never
  traversed, and `fs.rm` removes a symlink rather than what it points at.
- **Legacy fallbacks sweep a live session after forgetting it.** Since DSH `0.3.0`,
  disposing a session writes again: the projection cache re-puts its checkpoint
  on `session/disposed` and the JSONL persistence provider closes its writer,
  which drains one final time. Both can recreate exactly what the delete just
  removed, so the `reserveDeletion` and direct-filesystem fallbacks re-check and
  sweep residue instead of trusting the first pass. The modern native delete
  does not do this in the real-time path; on alpha.2 the native transaction also
  removes projection cache records and scheduled tasks, and residue left by older
  runtimes, spill and attachments is handled by unified file cleanup.
- **The on-disk layout this plugin reads is the JSONL one.** Session directories
  and their log headers remain the fallback lineage source and the fail-closed
  census for raw log scanning. A profile with a non-JSONL persistence backend can
  still load and use the archived list, but session deletion is explicitly
  refused when `capabilities().delete` is false, and attachment and spill cleanup are refused
  because their raw scans cannot verify references stored only in a database.
- **The projection cache is evicted through its owning domain, not by deleting
  its file.** Unified file cleanup (and legacy delete fallbacks) treats
  `session_projcache` as follows. It is a *write-behind* store: the record lives in
  the storage domain's in-memory table and `<id>.json` is only its durable
  image. Removing the file alone left the record behind, so the next write-back
  — a 5 s checkpoint, a `turn/end`, or even the first cold read — wrote the file
  straight back and the deletion silently came undone. Cleanup therefore calls
  `storageDomain.get('session_projcache').table('sessions').delete(id)`, which
  drops both, and only then sweeps whatever files remain. This is the same rule
  legacy index pruning already follows: **go through the live owner, not the file.**
  A cached record is a cache rather than truth, so an absent or degraded domain
  is not an error for legacy deletes — they proceed and simply remove the files.
  Unified cleanup reports a failure item and keeps it if it cannot evict the record.
