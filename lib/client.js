/**
 * dsh-archived-session-delete — browser half.
 *
 * NOT an ES module. A DSH client bundle is a classic script registering one
 * lazy-CJS factory on the page-global facade:
 *   window.__ModuleLoader__.load({ id, factory: (require) => exports })
 * `id` must equal the package name. `require` resolves only against the platform
 * module table and this package's `dsh.client.external` suppliers, so only
 * `react` is required here.
 *
 * This half owns the `archived-sessions` Settings section — on DSH 0.1.7 no
 * shipped package provides that page any more, though the platform still maps
 * the id to the archive nav icon — and adds:
 *   - a permanent Delete action on every archived row;
 *   - an orphan-sessions group that can be scanned and deleted;
 *   - one result notice, in its own area below the lists.
 * The same page is also reachable from the left sidebar: a `sidebar.panellist`
 * entry (order 40) and a `main` page registered under the id `archived-sessions`
 * — the mechanism the shipped Plugins and Schedules panels use.
 * It talks to the host half over the package's own route, and to the Workspace
 * model over `ctx.uiWorkspace`, so no Host object ever crosses as data.
 *
 * Interaction stability rules — each one exists because an earlier revision got
 * it wrong and the user watched the layout move:
 *
 *   - A row keeps a FIXED height in EVERY state, and the action cell and each
 *     button have constant widths. Arming a confirmation, entering the busy
 *     state and removing a row therefore never move a neighbour, and the
 *     destructive target stays under the same pointer for both clicks.
 *
 *   - A row is removed only AFTER the host confirms, in the same turn as that
 *     confirmation — never optimistically, and never on a timer.
 *
 *   - The result renders in a dedicated notice area that is the section's LAST
 *     child and `position:sticky` to the panel bottom, so appearing adds height
 *     *after* every row instead of pushing one down.
 *
 * Two earlier designs shipped and were both wrong, and the second one is why
 * the rules above are absolute. Rendering the result ON the operated row
 * required re-inserting that row into its list at a remembered index, which in
 * turn required holding the row in the list for the notice's whole lifetime.
 * That index memory was the defect: the deleted row stayed put while the next
 * interaction captured its position, so the captured number described a list
 * that no longer existed and every later re-insertion landed one slot off — the
 * corruption the user saw after operating a second row. An in-flow results
 * banner above the list was no better, pushing every row down by its height.
 * With no remembered index, no snapshot re-insertion and no lingering row,
 * placement is a pure function of the source order and cannot drift.
 *
 * @module dsh-archived-session-delete/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-archived-session-delete',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');

    /** RPC channel owned by the host half; must match lib/index.js. */
    const CHANNEL = '/archived-session-delete';

    /** Settings section id to take over (the shipped Archived sessions page). */
    const SECTION_ID = 'archived-sessions';

    /** Left-sidebar panel id; the panel-list entry and its main page share it. */
    const PANEL_ID = 'archived-sessions';

    /** Constant action-cell width and per-button slot width (px). */
    const ACTION_COL = '248px';
    const BTN_SLOT = '116px';

    /**
     * How long a SUCCESS notice stays before dismissing itself.
     *
     * Deliberately not applied to failures: they are low-frequency and need
     * action, so they persist until closed or superseded. This is no longer the
     * row's lifetime — a deleted row is gone the moment the host confirms.
     */
    const NOTICE_MS = 3000;

    /**
     * How many rows / detail entries are rendered before a "show more" button.
     * Search filters the full source first; pagination only limits the DOM.
     */
    const PAGE_SIZE = 100;

    /**
     * Shared cleanup-generation sync across React roots. Settings and the
     * sidebar page can mount separate PluginViews trees in the same document;
     * publishing the host's monotonic revision lets every FileCleanupSection
     * mark old previews stale instead of acting on misleading counts.
     */
    const cleanupSync = { revision: 0, listeners: new Set() };
    function publishCleanupRevision(value) {
      if (typeof value !== 'number' || !isFinite(value) || value <= cleanupSync.revision) return;
      cleanupSync.revision = value;
      for (const listener of [...cleanupSync.listeners]) {
        try { listener(cleanupSync.revision); } catch (error) { /* listener is UI-local */ }
      }
    }
    function subscribeCleanupRevision(listener) {
      cleanupSync.listeners.add(listener);
      return function () { cleanupSync.listeners.delete(listener); };
    }

    /** Simplified Chinese dictionary and key source of truth. */
    const ZH = {
      nav: '归档管理',
      pageHint: '删除已归档会话、清理孤儿会话与残留文件',
      search: '搜索会话',
      searchClear: '清除搜索',
      searchMatches: '匹配 {n} 条',
      loading: '正在读取会话…',
      empty: '暂无已归档会话。',
      emptySearch: '没有匹配的会话。',
      unarchive: '取消归档',
      unarchiving: '取消归档中…',
      unarchiveNamed: '取消归档 {title}',
      remove: '删除',
      removeNamed: '永久删除 {title}',
      removeUnavailableNamed: '当前会话存储不支持永久删除 {title}',
      confirmShort: '确认删除？',
      confirmHint: '会话数据与索引，不可恢复',
      confirmYes: '确认删除',
      cancel: '取消',
      cancelNamed: '取消删除 {title}',
      busy: '删除中…',
      ungrouped: '未分组',
      deleted: '已删除：{title}',
      deletedLiveHint: '该会话仍驻留内存，侧边栏条目将在重启 dsh 后消失',
      unarchived: '已取消归档：{title}',
      deleteFailed: '删除失败：{reason}',
      deleteUnsupportedHint: '当前会话存储不支持永久删除，删除按钮已禁用',
      scanDone: '扫描完成，发现 {n} 个孤儿会话',
      scanNone: '扫描完成，没有孤儿会话',
      scanFailed: '扫描失败：{reason}',
      fail: '操作失败：{reason}',
      noticeClose: '关闭提示',
      showMore: '显示更多（剩余 {n} 条）',
      orphanTitle: '孤儿会话',
      orphanHint: '磁盘上无归属、未归档的会话目录',
      orphanEmpty: '没有孤儿会话。',
      orphanScan: '扫描',
      orphanScanning: '扫描中…',
      confirmHintChildren: '不可恢复 · 另删 {n} 个关联会话',
      deletedFamily: '已删除：{title}（含 {n} 个关联会话）',
      detachedChild: '子会话（主会话已不存在）',
      scanDoneWithheld: '扫描完成，发现 {n} 个孤儿会话（已忽略 {m} 个关联子会话）',
      scanNoneWithheld: '没有孤儿会话（已忽略 {m} 个关联子会话）',
      tabSessions: '会话清理',
      tabFiles: '文件清理',
      tabsLabel: '归档管理功能切换',
      cleanIntro: '删除会话时会移除会话日志与索引；DSH 0.4.1-alpha.2 起原生删除还会处理关联子会话、侧边对话、定时任务与投影缓存。历史、外部删除或旧运行时遗留的投影缓存等残留由下面的文件清理统一兜底；它只处理全局历史、异常和无主残留，每类先扫描预览再选择清理，不会改动仍存在的会话。',
      cleanSpillTitle: '无主溢写临时文件',
      cleanSpillHint: '当前 spill 根目录中不被任何现存会话日志或 live 状态引用、且无主的工具输出文件',
      cleanProjcacheTitle: '无主投影缓存',
      cleanProjcacheHint: '已没有对应会话目录的 session_projcache 投影缓存记录（历史、外部删除或旧运行时残留）',
      cleanAttachmentsTitle: '无引用附件',
      cleanAttachmentsHint: '不再被任何现存会话日志引用的图片或文件对象（仅限超过 24 小时未修改）',
      cleanStagingTitle: '过期附件暂存文件',
      cleanStagingHint: 'attachments/v1/tmp 中超过 24 小时仍未完成的暂存残留',
      cleanScan: '扫描',
      cleanRescan: '重新扫描',
      cleanScanning: '扫描中…',
      cleanScanAll: '扫描全部',
      cleanSelectAll: '清理全部可清理项',
      cleanStale: '预览已过期，请重新扫描',
      cleanScanFailed: '扫描失败：{reason}',
      cleanFound: '发现 {n} 项，共 {size}',
      cleanNothing: '没有发现可清理项',
      cleanShowDetails: '查看明细（{n}）',
      cleanHideDetails: '收起明细',
      cleanSelect: '选择清理此类',
      cleanBlockedActive: '有 {n} 个运行中的会话，引用安全清理暂不可用，请等待任务结束后重新扫描',
      cleanBlockedUnknown: '无法确认是否有运行中的会话，引用安全清理暂不可用',
      cleanBlockedGeneric: '当前无法清理此类别，请稍后重新扫描',
      cleanDeleteSelected: '删除所选',
      cleanDeleteSelectedCount: '删除所选（{n} 类）',
      cleanConfirmTitle: '确认永久删除所选类别的全部候选项？此操作不可恢复。',
      cleanConfirmYes: '确认删除所选',
      cleanCancel: '取消',
      cleanWorking: '正在清理…',
      cleanSummary: '文件清理完成：已删除 {n} 项，释放 {size}',
      cleanSummaryPartial: '文件清理完成：已删除 {n} 项，释放 {size}；{failed} 项未清理',
      cleanSummaryBlocked: '文件清理未完成：所选类别暂时被阻止，请查看类别提示',
      cleanFailed: '文件清理失败：{reason}',
      errUnsupportedBackend: '当前会话持久化后端不是可验证的 JSONL 布局',
      errPersistenceUnavailable: '无法读取会话持久化信息',
      errSessionLogUnreadable: '有会话日志无法读取或解析',
      errLiveSessionUnreadable: '有运行中会话的状态无法读取',
      errSessionDirInvalid: '存在无法识别的会话目录名',
      errReferencedSpillUnreadable: '被引用的 spill 文件或目录无法读取',
      errReferencedSpillUnsafe: '被引用的 spill 目录包含非普通条目或扫描中发生变化',
      errLineageUnavailable: '无法读取会话血缘，无法区分孤儿与子会话',
      errSessionRunning: '会话或其关联子会话正在运行',
      errDeleteFailed: '宿主未能完成删除',
      errDeleteUnsupported: '当前会话存储不支持永久删除',
      errCacheEvictFailed: '无法驱逐投影缓存记录',
      errPathRefused: '路径不在允许删除的目录内',
      errCancelled: '操作已取消',
      errPermission: '没有权限读取或删除文件',
      errBusy: '文件正被其他程序占用',
      errMissing: '目标已不存在',
      errNotEmpty: '目录非空，无法删除',
      errTooManyFiles: '同时打开的文件过多',
      errNoSpace: '磁盘空间不足',
      errReadOnly: '文件系统是只读的',
      cleanItemFiles: '{n} 个文件',
      cleanKindImage: '图片',
      cleanKindFile: '文件',
      cleanKindMixed: '图片/文件',
      'time.now': '刚刚',
      'time.minutes': '{n}分钟',
      'time.hours': '{n}小时',
      'time.days': '{n}天',
      'time.months': '{n}个月',
      'time.years': '{n}年',
    };

    /** English dictionary, kept key-for-key with the Chinese one. */
    const EN = {
      nav: 'Archived sessions',
      pageHint: 'Delete archived sessions, clean up orphan sessions and leftover files',
      search: 'Search sessions',
      searchClear: 'Clear search',
      searchMatches: '{n} match(es)',
      loading: 'Reading sessions…',
      empty: 'No archived sessions.',
      emptySearch: 'No matching sessions.',
      unarchive: 'Unarchive',
      unarchiving: 'Unarchiving…',
      unarchiveNamed: 'Unarchive {title}',
      remove: 'Delete',
      removeNamed: 'Permanently delete {title}',
      removeUnavailableNamed: 'Permanent deletion is unavailable for {title}',
      confirmShort: 'Delete this session?',
      confirmHint: 'session data + index; cannot be undone',
      confirmYes: 'Delete',
      cancel: 'Cancel',
      cancelNamed: 'Cancel deleting {title}',
      busy: 'Deleting…',
      ungrouped: 'Ungrouped',
      deleted: 'Deleted: {title}',
      deletedLiveHint: 'still resident in memory; the sidebar entry clears after a dsh restart',
      unarchived: 'Unarchived: {title}',
      deleteFailed: 'Delete failed: {reason}',
      deleteUnsupportedHint: 'Permanent deletion is not supported by the current session storage; delete actions are disabled',
      scanDone: 'Scan complete — {n} orphan session(s) found',
      scanNone: 'Scan complete — no orphan sessions',
      scanFailed: 'Scan failed: {reason}',
      fail: 'Operation failed: {reason}',
      noticeClose: 'Dismiss notice',
      showMore: 'Show more ({n} remaining)',
      orphanTitle: 'Orphan sessions',
      orphanHint: 'on-disk session directories no workspace owns and no archive hides',
      orphanEmpty: 'No orphan sessions.',
      orphanScan: 'Scan',
      orphanScanning: 'Scanning…',
      confirmHintChildren: 'cannot be undone · +{n} related sessions',
      deletedFamily: 'Deleted: {title} (+{n} related sessions)',
      detachedChild: 'subagent child (parent session is gone)',
      scanDoneWithheld: 'Scan complete — {n} orphan session(s) found ({m} related child session(s) ignored)',
      scanNoneWithheld: 'Scan complete — no orphan sessions ({m} related child session(s) ignored)',
      tabSessions: 'Sessions',
      tabFiles: 'File cleanup',
      tabsLabel: 'Archived sessions feature switch',
      cleanIntro: 'Deleting a session removes its log and indexes; since DSH 0.4.1-alpha.2 the native delete also handles related subagent sessions, side conversations, scheduled tasks and the projection cache. Leftovers from historical, external or older-runtime deletions are handled below. File cleanup covers global legacy, failure and unowned leftovers only; scan a category to preview it, then choose what to clean — existing sessions are never touched.',
      cleanSpillTitle: 'Orphan spill files',
      cleanSpillHint: 'Tool-output spill files under the active spill root that belong to no existing session and are referenced by no surviving log or live state',
      cleanProjcacheTitle: 'Orphan projection cache',
      cleanProjcacheHint: 'session_projcache records whose session directory no longer exists (historical, external-delete or older-runtime leftovers)',
      cleanAttachmentsTitle: 'Unreferenced attachments',
      cleanAttachmentsHint: 'Image or file objects referenced by no surviving session log (older than 24 hours only)',
      cleanStagingTitle: 'Expired attachment staging files',
      cleanStagingHint: 'Unfinished upload staging files in attachments/v1/tmp older than 24 hours',
      cleanScan: 'Scan',
      cleanRescan: 'Scan again',
      cleanScanning: 'Scanning…',
      cleanScanAll: 'Scan all',
      cleanSelectAll: 'Clean all eligible',
      cleanStale: 'Preview is stale — scan again',
      cleanScanFailed: 'Scan failed: {reason}',
      cleanFound: '{n} item(s), {size} total',
      cleanNothing: 'Nothing to clean',
      cleanShowDetails: 'Show details ({n})',
      cleanHideDetails: 'Hide details',
      cleanSelect: 'Select this category',
      cleanBlockedActive: '{n} session(s) are running; reference-safe cleanup is unavailable until they finish — scan again afterwards',
      cleanBlockedUnknown: 'Running sessions could not be checked; reference-safe cleanup is unavailable',
      cleanBlockedGeneric: 'This category cannot be cleaned right now; scan again later',
      cleanDeleteSelected: 'Delete selected',
      cleanDeleteSelectedCount: 'Delete selected ({n})',
      cleanConfirmTitle: 'Permanently delete every current candidate in the selected categories? This cannot be undone.',
      cleanConfirmYes: 'Delete selected',
      cleanCancel: 'Cancel',
      cleanWorking: 'Cleaning…',
      cleanSummary: 'File cleanup complete: deleted {n} item(s), freed {size}',
      cleanSummaryPartial: 'File cleanup complete: deleted {n} item(s), freed {size}; {failed} item(s) not cleaned',
      cleanSummaryBlocked: 'File cleanup incomplete: a selected category is temporarily blocked — see its category note',
      cleanFailed: 'File cleanup failed: {reason}',
      errUnsupportedBackend: 'the active session backend is not the JSONL layout this scan can verify',
      errPersistenceUnavailable: 'session persistence could not be read',
      errSessionLogUnreadable: 'a session log is unreadable or invalid',
      errLiveSessionUnreadable: 'a live session state could not be read',
      errSessionDirInvalid: 'a session directory name could not be decoded',
      errReferencedSpillUnreadable: 'a referenced spill file or directory could not be read',
      errReferencedSpillUnsafe: 'a referenced spill directory contains a non-regular entry or changed while scanning',
      errLineageUnavailable: 'session lineage is unavailable, so orphans and child sessions cannot be told apart',
      errSessionRunning: 'the session or a related child session is running',
      errDeleteFailed: 'the host could not complete the deletion',
      errDeleteUnsupported: 'the active session storage does not support permanent deletion',
      errCacheEvictFailed: 'a projection-cache record could not be evicted',
      errPathRefused: 'the path is outside the directories cleanup may delete',
      errCancelled: 'the operation was cancelled',
      errPermission: 'permission was denied to read or delete a file',
      errBusy: 'a file is in use by another process',
      errMissing: 'the target no longer exists',
      errNotEmpty: 'a directory is not empty',
      errTooManyFiles: 'too many files are open',
      errNoSpace: 'there is not enough disk space',
      errReadOnly: 'the filesystem is read-only',
      cleanItemFiles: '{n} file(s)',
      cleanKindImage: 'image',
      cleanKindFile: 'file',
      cleanKindMixed: 'image/file',
      'time.now': 'now',
      'time.minutes': '{n}min',
      'time.hours': '{n}h',
      'time.days': '{n}d',
      'time.months': '{n}mo',
      'time.years': '{n}y',
    };

    /**
     * Styles are built as an array joined once, and every class name carries the
     * `asdel-` prefix because host and other plugins share one document.
     * Colours are theme alias tokens only, so both themes follow for free.
     */
    const CSS = [
      // Main-slot page: the `main` outlet gives only a bare flex column, so the
      // page supplies its own padding, scrolling, width cap and header — the
      // same job each shipped main panel does for itself.
      '.asdel-page{box-sizing:border-box;height:100%;min-height:0;overflow:auto;padding:0 clamp(16px,4vw,40px) 32px;display:flex;flex-direction:column;align-items:center;color:var(--dsw-alias-label-primary)}',
      '.asdel-page-inner{width:100%;max-width:760px;padding-top:28px;display:flex;flex-direction:column;gap:16px}',
      '.asdel-page-head{display:flex;flex-direction:column;gap:4px}',
      '.asdel-page-title{margin:0;font-size:20px;line-height:28px;font-weight:500}',
      '.asdel-page-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.asdel-section{width:100%;max-width:760px;color:var(--dsw-alias-label-primary);flex-direction:column;gap:12px;display:flex}',
      '.asdel-status{color:var(--dsw-alias-label-tertiary);margin:0;font-size:13px;line-height:20px}',
      '.asdel-search{width:100%;display:flex;position:relative}',
      '.asdel-search input{border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);width:100%;height:32px;color:var(--dsw-alias-label-primary);font:inherit;border-radius:8px;padding:0 12px}',
      '.asdel-search input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;border-color:var(--dsw-alias-border-l3)}',
      '.asdel-search-active input{padding-right:116px}',
      '.asdel-search-count{position:absolute;right:34px;top:50%;transform:translateY(-50%);font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);pointer-events:none;white-space:nowrap}',
      '.asdel-search-clear{position:absolute;right:4px;top:4px}',
      '.asdel-list{flex-direction:column;gap:2px;margin:0;padding:0;list-style:none;display:flex}',
      '.asdel-more{display:flex;justify-content:center;padding:4px 0 0}',
      // The two regions are different things — sessions the user archived versus
      // untracked leftovers on disk — so the orphan section is fenced off by a
      // divider and given its own heading rather than reading as a continuation
      // of the list above. A rule plus spacing separates them without adding a
      // card that would fight the surrounding Settings surface.
      '.asdel-orphans{border-top:.5px solid var(--dsw-alias-border-l2);margin-top:10px;padding-top:14px;flex-direction:column;gap:8px;display:flex}',
      '.asdel-orphan-head{align-items:center;gap:12px;padding:0 10px;display:flex;justify-content:space-between}',
      '.asdel-orphan-labels{flex-direction:column;gap:2px;min-width:0;display:flex}',
      '.asdel-orphan-title{font-size:13px;line-height:22px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.asdel-orphan-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.asdel-group{flex-direction:column;gap:4px;display:flex}',
      '.asdel-group-title{font-size:13px;line-height:22px;color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.asdel-row{box-sizing:border-box;border-radius:8px;align-items:center;gap:12px;padding:10px 12px;height:auto;display:flex}',
      '.asdel-row:hover{background:var(--dsw-alias-bg-layer-1)}',
      '.asdel-row-armed,.asdel-row-busy{background:var(--dsw-alias-bg-layer-1)}',
      '.asdel-head{justify-content:space-between;height:auto;padding:4px 12px}',
      '.asdel-head:hover{background:transparent}',
      '.asdel-identity{flex-direction:column;flex:1;gap:2px;min-width:0;display:flex;justify-content:center}',
      '.asdel-title{text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:22px;overflow:hidden}',
      '.asdel-title-armed{color:var(--dsw-alias-state-error-primary)}',
      '.asdel-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
      '.asdel-meta{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}',
      '.asdel-actions{align-items:center;gap:8px;display:flex;flex:none;width:' + ACTION_COL + ';justify-content:flex-end}',
      '.asdel-slot{flex:none;width:' + BTN_SLOT + ';box-sizing:border-box;display:inline-flex;justify-content:flex-end}',
      // DSH compact outline button: 28px / 12-18, radius-sm, inset hairline,
      // and the 2px business focus ring from the theme's focus layer.
      '.asdel-btn{font:inherit;font-size:12px;line-height:18px;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;border:.5px solid transparent;background:transparent;color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3));box-sizing:border-box;width:100%;display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.asdel-btn:hover:not(:disabled):not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover)}',
      '.asdel-btn:active:not(:disabled):not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-active)}',
      '.asdel-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.asdel-btn:disabled,.asdel-btn[aria-disabled="true"]{opacity:.4;cursor:not-allowed}',
      '.asdel-btn-danger{color:var(--dsw-alias-state-error-primary);--dsh-button-outline-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);--dsw-alias-interactive-bg-hover:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);--dsw-alias-interactive-bg-active:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}',
      '.asdel-btn-danger-solid{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 74%,var(--dsw-alias-label-primary));color:var(--dsw-alias-label-primary-foreground);box-shadow:none}',
      '.asdel-btn-danger-solid:hover:not(:disabled):not([aria-disabled="true"]){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 86%,var(--dsw-alias-label-primary))}',
      '.asdel-btn-danger-solid:active:not(:disabled):not([aria-disabled="true"]){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 86%,var(--dsw-alias-label-primary))}',
      // The result notice is deliberately the LAST child of the section and
      // `sticky` rather than `fixed`: it is now the only place a delete's
      // outcome is reported, and it must never move a row. Being last in flow
      // means appearing adds height AFTER every row instead of pushing one
      // down, and sticky keeps it visible when the section is taller than the
      // panel. A `fixed` element would escape the panel and fight other
      // chrome; an in-flow banner above the list would shift every row by its
      // own height — the very defect this rewrite removes.
      //
      // The message WRAPS rather than truncating. A one-line `nowrap` strip cut
      // the longer messages off (a delete with the still-live note is easily
      // wider than the panel), and an ellipsis hid the part that explains why a
      // row survived. Wrapping stays compatible with the rule above because the
      // notice is still the last child: extra lines add height AFTER every row,
      // so nothing moves. Lines are clamped at three so a pathologically long
      // session title cannot grow the pinned strip without bound, and
      // `overflow-wrap:anywhere` lets an unbroken id break instead of forcing
      // the whole strip wider.
      '.asdel-notice{position:sticky;bottom:0;box-sizing:border-box;display:flex;align-items:center;gap:8px;margin-top:0;padding:10px 12px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.asdel-notice-ok .asdel-notice-icon{color:var(--dsw-alias-state-success-primary)}',
      '.asdel-notice-err .asdel-notice-icon{color:var(--dsw-alias-state-error-primary)}',
      '.asdel-notice-icon{flex:none;width:16px;height:16px;display:grid;place-items:center}',
      '.asdel-notice-text{flex:1;min-width:0;overflow:hidden;white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}',
      '.asdel-notice-text-detail{-webkit-line-clamp:5}',
      '.asdel-notice-detail{display:block;margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.asdel-notice-close{flex:none;width:24px;height:24px;padding:0;cursor:pointer;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);display:inline-flex;align-items:center;justify-content:center}',
      '.asdel-notice-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.asdel-notice-close:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      // Shared two-tab switch: one implementation visible in both Settings and
      // the sidebar page. Theme tokens only, like every other rule here.
      // DSH SegmentedControl: a translucent track, equal tracks and one raised
      // indicator instead of a bordered button group.
      '.asdel-tabs{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:4px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-interactive-bg-hover);align-self:flex-start}',
      '.asdel-tabs-indicator{position:absolute;top:4px;left:4px;width:calc((100% - 8px - 2px * (var(--asdel-tab-count,2) - 1)) / var(--asdel-tab-count,2));height:calc(100% - 8px);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft,0 1px 2px rgba(0,0,0,.08));transform:translateX(calc(var(--asdel-tab-index,0) * (100% + 2px)));transition:transform 160ms ease;pointer-events:none}',
      '.asdel-tab{position:relative;z-index:1;box-sizing:border-box;font:inherit;font-size:13px;line-height:20px;font-weight:500;height:28px;padding:0 16px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;transition:color 120ms ease}',
      '.asdel-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary)}',
      '.asdel-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary)}',
      '.asdel-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.asdel-views{display:flex;flex-direction:column;gap:12px;width:100%;max-width:760px;min-width:0}',
      '.asdel-tabpanel{display:flex;flex-direction:column;min-width:0;width:100%}',
      '.asdel-tabpanel[hidden]{display:none}',
      '.asdel-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
        '.asdel-clean{width:100%;max-width:760px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:12px}',
        '.asdel-clean-intro{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
        '.asdel-clean-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.asdel-clean-toolbar .asdel-btn{width:auto;min-width:88px;padding:0 10px;flex:none}',
      '.asdel-clean-result{box-sizing:border-box;position:sticky;bottom:0;z-index:2;display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.asdel-clean-result-ok .asdel-notice-icon{color:var(--dsw-alias-state-success-primary)}',
      '.asdel-clean-result-err .asdel-notice-icon{color:var(--dsw-alias-state-error-primary)}',
      '.asdel-clean-result-head{display:flex;align-items:center;gap:8px;min-width:0}',
      '.asdel-clean-result-text{flex:1;min-width:0;overflow-wrap:anywhere}',
      '.asdel-clean-failures{list-style:none;margin:3px 0 0;padding:0;display:flex;flex-direction:column;gap:3px;max-height:150px;overflow:auto}',
      '.asdel-clean-failure{overflow-wrap:anywhere;color:var(--dsw-alias-state-error-primary)}',
      '.asdel-clean-cards{display:flex;flex-direction:column;gap:10px}',
      '.asdel-clean-card{box-sizing:border-box;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4));border-radius:var(--dsw-radius-xl,20px);padding:16px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));display:flex;flex-direction:column;gap:12px}',
      '.asdel-clean-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.asdel-clean-head .asdel-btn{width:auto;min-width:88px;padding:0 10px;flex:none}',
      '.asdel-clean-labels{min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.asdel-clean-title{margin:0;font-size:14px;line-height:22px;font-weight:500}',
      '.asdel-clean-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.asdel-clean-body{display:flex;flex-direction:column;gap:8px}',
      '.asdel-clean-summary{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.asdel-clean-blocked{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}',
      '.asdel-clean-controls{display:flex;flex-wrap:wrap;align-items:center;gap:12px}',
      '.asdel-clean-check{display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:20px;cursor:pointer;color:var(--dsw-alias-label-primary)}',
      '.asdel-clean-check-control{position:relative;display:inline-flex;flex:none}',
      '.asdel-clean-check input{appearance:none;box-sizing:border-box;flex:none;width:16px;height:16px;margin:0;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-layer-1);cursor:inherit}',
      '.asdel-clean-check input:checked{border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill)}',
      '.asdel-clean-check-mark{position:absolute;inset:0;margin:auto;display:flex;width:12px;height:12px;visibility:hidden;pointer-events:none;color:var(--dsw-alias-label-primary-foreground)}',
      '.asdel-clean-check input:checked + .asdel-clean-check-mark{visibility:visible}',
      '.asdel-clean-check input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '@media (forced-colors:active){.asdel-clean-check input{appearance:auto}.asdel-clean-check input:checked + .asdel-clean-check-mark{visibility:hidden}}',
      '.asdel-clean-check-disabled{opacity:.5;cursor:default}',
      '.asdel-link{font:inherit;font-size:12px;line-height:18px;height:28px;padding:0 10px;display:inline-flex;align-items:center;gap:4px;border-radius:var(--dsw-radius-sm,8px);background:transparent;border:none;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.asdel-link:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.asdel-link:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.asdel-clean-items{list-style:none;margin:0;padding:6px 0 0;border-top:.5px solid var(--dsw-alias-border-l2);max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:4px}',
      '.asdel-clean-item{display:flex;justify-content:space-between;gap:12px;font-size:12px;line-height:18px;min-width:0}',
      '.asdel-clean-item-name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.asdel-clean-item-meta{color:var(--dsw-alias-label-tertiary);flex:none;white-space:nowrap}',
      '.asdel-clean-footer{display:flex;flex-direction:column;gap:8px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:12px}',
      // The confirmation/working message appears BELOW the actions only while
      // active. Idle keeps no empty row, and because the message is appended
      // after the buttons, arming never moves the button the user must press.
      '.asdel-clean-message{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;overflow:auto}',
      '.asdel-clean-message-armed{color:var(--dsw-alias-state-error-primary)}',
      '.asdel-clean-message-working{color:var(--dsw-alias-label-tertiary)}',
      '.asdel-clean-actions{display:flex;align-items:center;gap:8px}',
      '.asdel-clean-slot{display:inline-flex;flex:none;width:160px}',
      '.asdel-clean-slot-cancel{width:88px}',
      '.asdel-clean-actions .asdel-btn{width:100%;min-width:0;padding:0 10px}',
      '@media (prefers-reduced-motion:reduce){.asdel-tabs-indicator,.asdel-tab{transition:none}}',
    ].join('');

    /** The style tag, injected once and owned by this plugin's fiber. */
    const STYLE_ID = 'dsh-archived-session-delete/styles';

    /** Locale namespace owned by this plugin. */
    const NS = 'archivedSessionDelete';

    /** Localized compact relative time of one row's last activity. */
    function relativeLabel(updatedAt, now, t) {
      const then = Number(updatedAt);
      if (!isFinite(then) || then <= 0) return '';
      const diff = Math.max(0, now - then);
      const minute = 60000;
      const hour = 60 * minute;
      const day = 24 * hour;
      const month = 30 * day;
      const year = 365 * day;
      if (diff < minute) return t('time.now');
      if (diff < hour) return t('time.minutes', { n: Math.floor(diff / minute) });
      if (diff < day) return t('time.hours', { n: Math.floor(diff / hour) });
      if (diff < month) return t('time.days', { n: Math.floor(diff / day) });
      if (diff < year) return t('time.months', { n: Math.floor(diff / month) });
      return t('time.years', { n: Math.floor(diff / year) });
    }

    /** Whether one row matches the normalized query in its title or owner label. */
    function matches(row, query) {
      return (
        query.length === 0 ||
        row.title.toLowerCase().indexOf(query) !== -1 ||
        row.workspace.toLowerCase().indexOf(query) !== -1
      );
    }

    /**
     * Keep one valid, uniquely-identified entry per orphan.
     *
     * Each orphan row is a React list item keyed by its session id, so a
     * duplicate or missing id would make two rows share one key — the exact
     * class of misplacement this rewrite exists to remove. The host cannot
     * produce either from a directory scan (a directory has one name), so this
     * is a cheap guard against a malformed response, not a repair of one.
     *
     * @param value - the raw `orphans` array from the host.
     * @returns a filtered array safe to key a list by.
     */
    function normalizeOrphans(value) {
      const out = [];
      if (!Array.isArray(value)) return out;
      const seen = {};
      for (const item of value) {
        if (item === null || typeof item !== 'object') continue;
        const id = typeof item.id === 'string' ? item.id : '';
        if (id === '') continue;
        if (seen[id] === true) continue;
        seen[id] = true;
        out.push(item);
      }
      return out;
    }

    /** Compact human byte size for orphan rows. */
    function humanSize(bytes) {
      const n = Number(bytes);
      if (!isFinite(n) || n <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let size = n;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) {
        size = size / 1024;
        index += 1;
      }
      const text = index === 0 ? String(Math.round(size)) : size.toFixed(size < 10 ? 2 : 1);
      return text + ' ' + units[index];
    }

    /** Stable host failure codes mapped to localization keys. */
    const ERROR_MESSAGE_KEYS = {
      'unsupported-backend': 'errUnsupportedBackend',
      'persistence-unavailable': 'errPersistenceUnavailable',
      'session-log-unreadable': 'errSessionLogUnreadable',
      'live-session-unreadable': 'errLiveSessionUnreadable',
      'session-dir-invalid': 'errSessionDirInvalid',
      'referenced-spill-unreadable': 'errReferencedSpillUnreadable',
      'referenced-spill-unsafe': 'errReferencedSpillUnsafe',
      'lineage-unavailable': 'errLineageUnavailable',
      'session-running': 'errSessionRunning',
      'delete-failed': 'errDeleteFailed',
      'delete-unsupported': 'errDeleteUnsupported',
      'cache-evict-failed': 'errCacheEvictFailed',
      'path-refused': 'errPathRefused',
      'cancelled': 'errCancelled',
      'EPERM': 'errPermission',
      'EACCES': 'errPermission',
      'EBUSY': 'errBusy',
      'ENOENT': 'errMissing',
      'ENOTEMPTY': 'errNotEmpty',
      'EMFILE': 'errTooManyFiles',
      'ENOSPC': 'errNoSpace',
      'EROFS': 'errReadOnly',
    };

    /** Code and raw text of a host failure object, Error, or plain string. */
    function failureDetail(failure) {
      if (failure !== null && failure !== undefined && typeof failure === 'object') {
        const code = typeof failure.code === 'string' ? failure.code : '';
        if (typeof failure.error === 'string') return { code: code, text: failure.error };
        if (typeof failure.message === 'string') return { code: code, text: failure.message };
      }
      if (failure === null || failure === undefined) return { code: '', text: 'unknown error' };
      return { code: '', text: String(failure) };
    }

    /**
     * Localized reason for one host failure. Known codes map to the current
     * language; unknown failures keep the host's raw text so debugging is not
     * lost behind a vague message.
     */
    function failureReason(t, failure) {
      const detail = failureDetail(failure);
      const key = ERROR_MESSAGE_KEYS[detail.code];
      return key === undefined ? detail.text : t(key);
    }

    /**
     * Raw host text for the failures whose localized wording is generic.
     * `delete-failed` covers every `delete failed: ...` reason (busy writer,
     * failed transaction, unreadable log, ...), so the localized sentence alone
     * cannot tell them apart. Other known codes already name the cause, and
     * unknown codes render their raw text as the main reason.
     */
    function failureDetailLine(failure) {
      const detail = failureDetail(failure);
      return detail.code === 'delete-failed' ? detail.text : '';
    }

    /**
     * Set by `apply()`: the Connection client service that carries the channel.
     * The channel itself is registered by the host half on that same service, so
     * both ends speak the platform's RPC envelopes instead of raw HTTP.
     */
    let connectionService;

    /**
     * Call one host endpoint over the Connection RPC channel. The platform
     * carries `{ ok, value }` / `{ ok: false, error }`, so a business or transport
     * refusal arrives as `ok === false` and only a broken carrier throws.
     * @param method - endpoint name.
     * @param args - JSON arguments.
     * @param signal - optional AbortSignal for cancellable read-only requests.
     */
    async function callHost(method, args, signal) {
      const connection = connectionService;
      if (connection === undefined || connection === null || connection.rpc === undefined || typeof connection.rpc.call !== 'function') {
        throw new Error('the Host connection is unavailable');
      }
      const result = await connection.rpc.call(CHANNEL, method, args === undefined ? {} : args, signal);
      if (result === null || typeof result !== 'object') throw new Error('malformed response');
      if (result.ok !== true) {
        const detail = result.error !== undefined && result.error !== null ? result.error.message : undefined;
        throw new Error(detail === undefined ? 'request failed' : String(detail));
      }
      return result.value;
    }

    /**
     * Result-notice state with a pausable auto-dismiss timer, shared by both
     * sections. Success notices dismiss after NOTICE_MS; failures persist until
     * closed or superseded. Hover/focus pause the timer and leaving resumes it;
     * the timer is cleared on unmount.
     *
     * @returns `{ notice, show, dismiss, pause, resume }`, where `show` takes
     *   `{ severity, text, failures? }`.
     */
    function useNotice() {
      const [notice, setNotice] = React.useState(null);
      const timer = React.useRef(null);
      const remaining = React.useRef(0);
      const deadline = React.useRef(0);
      const alive = React.useRef(true);

      React.useEffect(function () {
        alive.current = true;
        return function () {
          alive.current = false;
          if (timer.current !== null) {
            window.clearTimeout(timer.current);
            timer.current = null;
          }
          remaining.current = 0;
        };
      }, []);

      /** Cancel the pending auto-dismiss, if any. */
      function clearTimer() {
        if (timer.current !== null) {
          window.clearTimeout(timer.current);
          timer.current = null;
        }
      }

      function schedule(ms) {
        clearTimer();
        const delay = Math.max(0, ms);
        remaining.current = delay;
        deadline.current = Date.now() + delay;
        timer.current = window.setTimeout(function () {
          timer.current = null;
          remaining.current = 0;
          if (alive.current) setNotice(null);
        }, delay);
      }

      function pause() {
        if (timer.current === null) return;
        window.clearTimeout(timer.current);
        timer.current = null;
        const rest = deadline.current - Date.now();
        remaining.current = rest > 0 ? rest : 0;
      }

      function resume() {
        if (timer.current !== null) return;
        if (notice === null || notice.severity !== 'success') return;
        schedule(remaining.current);
      }

      function show(value) {
        clearTimer();
        remaining.current = 0;
        setNotice(value);
        if (value.severity === 'success') schedule(NOTICE_MS);
      }

      function dismiss() {
        clearTimer();
        remaining.current = 0;
        setNotice(null);
      }

      return { notice: notice, show: show, dismiss: dismiss, pause: pause, resume: resume };
    }

    /**
     * Render the archived-session page.
     * @param props - composed slot props.
     */
    function ArchivedSessionsSection(props) {
      const t = props.t;
      const useSessions = props.useSessions;
      const useWorkspaces = props.useWorkspaces;
      const sessions = useSessions(function (s) { return s; });
      const workspaces = useWorkspaces(function (s) { return s.items; });
      const archivedSessionIds = useWorkspaces(function (s) { return s.archivedSessionIds; });
      // DSH 0.4.1-alpha.2 exposes whether the composed session persistence can
      // delete at all (for example SQLite reports false). Older runtimes have no
      // capabilities field: treat the absence as "allowed" and keep the old
      // behaviour. Only the Host's explicit refusal disables the buttons.
      const deleteSupported = useWorkspaces(function (s) {
        return !(s !== null && s !== undefined && s.capabilities !== undefined && s.capabilities !== null
          && s.capabilities.sessionDelete === false);
      });

      const queryState = React.useState('');
      const query = queryState[0];
      const setQuery = queryState[1];
      const archivedLimitState = React.useState(PAGE_SIZE);
      const archivedLimit = archivedLimitState[0];
      const setArchivedLimit = archivedLimitState[1];
      const orphanLimitState = React.useState(PAGE_SIZE);
      const orphanLimit = orphanLimitState[0];
      const setOrphanLimit = orphanLimitState[1];

      // Three INDEPENDENT pieces of state, deliberately not one shared record.
      // Coupling them was the defect: a single record meant arming one row
      // overwrote another row's in-flight result, and the overwritten row
      // repainted while its position had already been captured from a list that
      // still contained it.
      //
      //   armedId   - the one row showing its delete confirmation.
      //   busyIds   - the rows with a delete in flight at the host.
      //   notice    - the one result notice, rendered OUTSIDE both lists.
      const armedState = React.useState(null);
      const armedId = armedState[0];
      const setArmedId = armedState[1];

      // Subagent count for the row being confirmed. An orphan row already knows
      // it from the scan; an archived row does not, so the count is fetched when
      // that row is armed. Updating it later cannot move anything: the row is a
      // fixed 52px box and its meta line ellipsizes rather than wraps.
      const armCountState = React.useState(null);
      const armCount = armCountState[0];
      const setArmCount = armCountState[1];

      const busyState = React.useState({});
      const busyIds = busyState[0];
      const setBusyIds = busyState[1];

      const unarchivingState = React.useState({});
      const unarchivingIds = unarchivingState[0];
      const setUnarchivingIds = unarchivingState[1];
      // A ref guards two clicks in the same tick, before React paints the
      // disabled unarchive button, and is the source of truth for the map.
      const unarchivingRef = React.useRef({});
      const orphanAbortRef = React.useRef(null);
      const searchInputRef = React.useRef(null);

      const noticeApi = useNotice();
      const notice = noticeApi.notice;

      const orphansState = React.useState(null);
      const orphans = orphansState[0];
      const setOrphans = orphansState[1];

      const scanningState = React.useState(false);
      const scanning = scanningState[0];
      const setScanning = scanningState[1];

      const ungrouped = t('ungrouped');
      const summaries = sessions.byId;
      const now = Date.now();

      const liveRows = React.useMemo(
        function () {
          const owners = {};
          for (const workspace of workspaces) {
            for (const id of workspace.sessionIds) owners[id] = workspace.title;
          }
          const out = [];
          for (let i = archivedSessionIds.length - 1; i >= 0; i -= 1) {
            const id = archivedSessionIds[i];
            const summary = summaries[id];
            if (summary === undefined) continue;
            out.push({
              id: id,
              kind: 'archived',
              title: summary.displayTitle,
              workspace: owners[id] === undefined ? ungrouped : owners[id],
              updatedAt: summary.updatedAt,
              size: 0,
            });
          }
          return out;
        },
        [archivedSessionIds, workspaces, summaries, ungrouped],
      );

      const liveOrphans = React.useMemo(
        function () {
          const out = [];
          if (orphans === null) return out;
          for (const item of orphans) {
            out.push({
              id: item.id,
              kind: 'orphan',
              title: item.id,
              workspace: ungrouped,
              updatedAt: Number(item.mtimeMs) || 0,
              size: Number(item.bytes) || 0,
              // Carried from the scan so arming needs no round-trip, and so a
              // broken family is visible before anyone clicks.
              subagents: Number(item.subagents) || 0,
              detachedSubagent: item.detachedSubagent === true,
            });
          }
          return out;
        },
        [orphans, ungrouped],
      );

      /**
       * Report one operation's outcome in the section's dedicated notice area.
       *
       * Success dismisses itself after NOTICE_MS. A failure does NOT: it is
       * low-frequency and needs action, so it stays until the user closes it or
       * the next notice supersedes it. The area is a single slot, so a later
       * notice always replaces an earlier one.
       *
       * @param severity - `success` or `error`.
       * @param text - the already-localized message.
       * @param detail - optional raw host detail shown under a generic failure.
       */
      function showNotice(severity, text, detail) {
        noticeApi.show({ severity: severity, text: text, detail: detail === undefined ? '' : detail });
      }

      // Leaving the page cancels a read-only orphan scan still in flight.
      React.useEffect(function () {
        return function () {
          if (orphanAbortRef.current !== null) {
            orphanAbortRef.current.abort();
            orphanAbortRef.current = null;
          }
        };
      }, []);

      // Escape cancels an armed row from anywhere on the page. Typing targets
      // keep their native Escape behavior (for example clearing the search).
      React.useEffect(function () {
        if (armedId === null) return undefined;
        function onKeyDown(event) {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          const target = event.target;
          const tag = target !== null && target !== undefined && typeof target.tagName === 'string'
            ? target.tagName.toLowerCase()
            : '';
          if (tag === 'input' || tag === 'textarea' || tag === 'select'
            || (target !== null && target !== undefined && target.isContentEditable === true)) return;
          setArmedId(null);
          setArmCount(null);
        }
        // Capture phase: DSH's own Escape handling runs in the bubble phase and
        // calls preventDefault, so a bubble listener here would never qualify.
        document.addEventListener('keydown', onKeyDown, true);
        return function () { document.removeEventListener('keydown', onKeyDown, true); };
      }, [armedId]);

      // The Host can stop supporting deletion (backend change / recomposition);
      // an armed confirmation must not survive that.
      React.useEffect(function () {
        if (deleteSupported) return;
        setArmedId(null);
        setArmCount(null);
      }, [deleteSupported]);

      /** Mark or clear one row's in-flight delete. */
      function markBusy(id, busy) {
        setBusyIds(function (prev) {
          const next = {};
          for (const key in prev) {
            if (prev[key] === true) next[key] = true;
          }
          if (busy === true) next[id] = true;
          else delete next[id];
          return next;
        });
      }

      /** Publish the in-flight unarchive map from its synchronous ref. */
      function syncUnarchiving() {
        const next = {};
        for (const key in unarchivingRef.current) {
          if (unarchivingRef.current[key] === true) next[key] = true;
        }
        setUnarchivingIds(next);
      }

      /** Scan for orphan sessions; the outcome goes to the notice area. */
      function scan() {
        if (orphanAbortRef.current !== null) {
          orphanAbortRef.current.abort();
          orphanAbortRef.current = null;
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        if (controller !== null) orphanAbortRef.current = controller;
        const signal = controller === null ? undefined : controller.signal;
        setScanning(true);
        callHost('orphans', {}, signal).then(
          function (value) {
            if (signal !== undefined && signal.aborted === true) return;
            if (orphanAbortRef.current === controller) orphanAbortRef.current = null;
            setScanning(false);
            if (value === null || typeof value !== 'object' || value.ok !== true) {
              showNotice('error', t('scanFailed', { reason: failureReason(t, value) }));
              return;
            }
            const found = normalizeOrphans(value.orphans);
            setOrphans(found);
            setOrphanLimit(PAGE_SIZE);
            // `withheld` is how many subagent children were left with their
            // parents. Reporting it is what tells a user the scan did not
            // silently skip their sessions — it deliberately declined to offer
            // another session's children for deletion.
            const withheld = typeof value.withheld === 'number' ? value.withheld : 0;
            let message;
            if (withheld > 0) {
              message = found.length === 0
                ? t('scanNoneWithheld', { m: String(withheld) })
                : t('scanDoneWithheld', { n: String(found.length), m: String(withheld) });
            } else {
              message = found.length === 0 ? t('scanNone') : t('scanDone', { n: String(found.length) });
            }
            showNotice('success', message);
          },
          function (reason) {
            if (signal !== undefined && signal.aborted === true) return;
            if (orphanAbortRef.current === controller) orphanAbortRef.current = null;
            setScanning(false);
            showNotice('error', t('scanFailed', { reason: failureReason(t, reason) }));
          },
        );
      }

      /** Unarchive one archived row, reporting the outcome in the notice area. */
      function unarchive(row) {
        if (unarchivingRef.current[row.id] === true) return;
        unarchivingRef.current[row.id] = true;
        syncUnarchiving();
        Promise.resolve(props.unarchiveSession(row.id)).then(
          function () {
            delete unarchivingRef.current[row.id];
            syncUnarchiving();
            showNotice('success', t('unarchived', { title: row.title }));
          },
          function (reason) {
            delete unarchivingRef.current[row.id];
            syncUnarchiving();
            showNotice('error', t('fail', { reason: failureReason(t, reason) }));
          },
        );
      }

      /**
       * Arm one row's confirmation, learning how many subagent sessions would be
       * removed with it.
       *
       * An orphan row already knows the count from the scan. An archived row does
       * not, so it is asked for here. Learning it late cannot move anything: the
       * row is a fixed 52px box and its meta line ellipsizes rather than wraps,
       * so the pointer target stays exactly where it was between the two clicks.
       *
       * @param row - the row to confirm.
       */
      function arm(row) {
        if (!deleteSupported) return;
        setArmedId(row.id);
        if (typeof row.subagents === 'number') {
          setArmCount({ id: row.id, subagents: row.subagents });
          return;
        }
        setArmCount(null);
        callHost('inspect', { sessionId: row.id }).then(
          function (value) {
            if (value === null || typeof value !== 'object' || value.ok !== true) return;
            if (typeof value.subagents !== 'number') return;
            setArmCount({ id: row.id, subagents: value.subagents });
          },
          function () {
            // The count is decoration. If it cannot be read, confirming must
            // still work, so silently keep the plain hint.
          },
        );
      }

      /**
       * Confirm-delete one row.
       *
       * The row leaves its list ONLY once the host confirms, and in the same
       * turn as that confirmation — never on a timer, and never optimistically.
       *
       * A row that outlives its own deletion is what corrupted placement
       * before: the deleted row stayed in the list for the whole notice window,
       * so the next interaction captured an index measured against a list that
       * still carried it, and every later re-insertion landed one slot off.
       * With no remembered index, no snapshot re-insertion and no lingering
       * window there is nothing left to drift.
       *
       * Waiting for the host also means a failure needs no rollback: the row
       * was never removed, so it simply returns to its idle buttons with the
       * reason shown in the notice area.
       */
      function commit(row) {
        if (!deleteSupported) return;
        setArmedId(null);
        setArmCount(null);
        markBusy(row.id, true);
        callHost('delete', { sessionId: row.id }).then(
          function (value) {
            markBusy(row.id, false);
            if (value === null || typeof value !== 'object' || value.ok !== true) {
              showNotice('error', t('deleteFailed', { reason: failureReason(t, value) }), failureDetailLine(value));
              return;
            }
            setOrphans(function (prev) {
              if (prev === null) return prev;
              return prev.filter(function (item) { return item.id !== row.id; });
            });
            // `live` says whether the session is still resident in the host's
            // in-memory store when the delete REPORTED back. The host normally
            // forgets a live session itself (through the store's detach handle),
            // so `true` means that forget was skipped or unavailable — for
            // example a running agent — and the row may survive a reload until
            // the host restarts. Reporting that is all this half can do; the
            // deletion itself is complete.
            const suffix = value.live === true ? ' · ' + t('deletedLiveHint') : '';
            // `subagents` is how many child sessions went with it. Saying so is
            // the only place a user learns that one click removed a family.
            const children = typeof value.subagents === 'number' ? value.subagents : 0;
            const headline = children > 0
              ? t('deletedFamily', { title: row.title, n: String(children) })
              : t('deleted', { title: row.title });
            showNotice('success', headline + suffix);
            if (typeof value.cleanupRevision === 'number') publishCleanupRevision(value.cleanupRevision);
          },
          function (reason) {
            markBusy(row.id, false);
            showNotice('error', t('deleteFailed', { reason: failureReason(t, reason) }), failureDetailLine(reason));
          },
        );
      }

      /** The render state of one row, derived from its id alone. */
      function stateOf(id) {
        if (busyIds[id] === true) return 'busy';
        if (armedId === id) return 'armed';
        return 'idle';
      }

      /**
       * Render one row.
       *
       * Every state keeps the same fixed box and the same two fixed-width
       * button slots, so a state change never resizes anything or moves the
       * pointer target between the two clicks of a confirmation. A row carries
       * only `idle`, `armed` and `busy` — there is no result state, because the
       * result is reported in the notice area instead.
       *
       * @param row - the row to render.
       * @param state - `idle` | `armed` | `busy`.
       */
      function renderRow(row, state) {
        const isArmed = state === 'armed';
        const isBusy = state === 'busy';

        const parts = [];
        if (row.kind === 'orphan') {
          // A root that is itself a subagent has lost its parent, so name it
          // rather than presenting a bare UUID as if it were a normal session.
          if (row.detachedSubagent === true) parts.push(t('detachedChild'));
          parts.push(ungrouped);
          if (row.size > 0) parts.push(humanSize(row.size));
          const orphanRel = relativeLabel(row.updatedAt, now, t);
          if (orphanRel !== '') parts.push(orphanRel);
        } else {
          parts.push(row.workspace);
          const rel = relativeLabel(row.updatedAt, now, t);
          if (rel !== '') parts.push(rel);
        }

        // How many subagent sessions the confirmation would take with it.
        let subagentCount = 0;
        if (typeof row.subagents === 'number') subagentCount = row.subagents;
        else if (armCount !== null && armCount.id === row.id) subagentCount = armCount.subagents;

        const title = isArmed ? t('confirmShort') : row.title;
        const confirmHint = subagentCount > 0
          ? t('confirmHintChildren', { n: String(subagentCount) })
          : t('confirmHint');
        const sub = isArmed ? confirmHint : parts.join(' · ');

        let titleClass = 'asdel-title';
        if (isArmed) titleClass = 'asdel-title asdel-title-armed';
        else if (row.kind === 'orphan') titleClass = 'asdel-title asdel-mono';

        // Cancel while armed or busy; unarchive only on an idle archived row.
        let leftButton = null;
        if (isArmed || isBusy) {
          leftButton = React.createElement(
            'button',
            {
              type: 'button',
              className: 'asdel-btn',
              'aria-disabled': isBusy ? 'true' : 'false',
              'aria-label': t('cancelNamed', { title: row.title }),
              onClick: function () { if (!isBusy) setArmedId(null); },
            },
            t('cancel'),
          );
        } else if (row.kind === 'archived') {
          const unarchiving = unarchivingIds[row.id] === true;
          leftButton = React.createElement(
            'button',
            {
              type: 'button',
              className: 'asdel-btn',
              'aria-disabled': unarchiving ? 'true' : 'false',
              'aria-label': unarchiving ? t('unarchiving') : t('unarchiveNamed', { title: row.title }),
              onClick: function () { if (!unarchiving) unarchive(row); },
            },
            unarchiving ? t('unarchiving') : t('unarchive'),
          );
        }

        // The busy label replaces the button's text INSIDE its fixed slot, so
        // the geometry is unchanged and no neighbouring row can move. Keep ONE
        // button element across idle → armed → busy and use aria-disabled so a
        // keyboard user does not lose focus to <body> while the delete runs.
        let rightLabel;
        let rightAria;
        let rightBlocked = false;
        let rightClick;
        if (isBusy) {
          rightLabel = t('busy');
          rightAria = t('busy');
          rightBlocked = true;
          rightClick = function () {};
        } else if (isArmed) {
          rightLabel = t('confirmYes');
          rightAria = t('confirmYes');
          rightClick = function () { commit(row); };
        } else if (!deleteSupported) {
          rightLabel = t('remove');
          rightAria = t('removeUnavailableNamed', { title: row.title });
          rightBlocked = true;
          rightClick = function () {};
        } else {
          rightLabel = t('remove');
          rightAria = t('removeNamed', { title: row.title });
          rightClick = function () { arm(row); };
        }
        const rightButton = React.createElement(
          'button',
          {
            type: 'button',
            className: 'asdel-btn asdel-btn-danger' + (isArmed || isBusy ? ' asdel-btn-danger-solid' : ''),
            'aria-disabled': rightBlocked ? 'true' : 'false',
            'aria-label': rightAria,
            onClick: function () { if (!rightBlocked) rightClick(); },
          },
          rightLabel,
        );

        let rowClass = 'asdel-row';
        if (isArmed) rowClass = 'asdel-row asdel-row-armed';
        else if (isBusy) rowClass = 'asdel-row asdel-row-busy';

        return React.createElement(
          'li',
          { key: row.id, className: rowClass },
          React.createElement(
            'span',
            { className: 'asdel-identity' },
            React.createElement('span', { className: titleClass }, title),
            React.createElement('span', { className: 'asdel-meta' }, sub),
          ),
          React.createElement(
            'span',
            { className: 'asdel-actions' },
            React.createElement('span', { className: 'asdel-slot' }, leftButton),
            React.createElement('span', { className: 'asdel-slot' }, rightButton),
          ),
        );
      }

      if (sessions.phase !== 'ready') {
        return React.createElement('p', { className: 'asdel-status' }, t('loading'));
      }

      const normalized = query.trim().toLowerCase();

      // Both lists are plain projections of their source, filtered by the
      // search box. Nothing is injected into either one: a delete no longer
      // paints a row into the list, because the result is reported in the
      // notice area and the row leaves the moment the host confirms. That is
      // what makes a row's position a function of its source order alone —
      // there is no second writer that could disagree about where a row goes.
      const visible = liveRows.filter(function (row) { return matches(row, normalized); });
      const visibleOrphans = liveOrphans.filter(function (row) { return matches(row, normalized); });
      const shownArchived = visible.slice(0, archivedLimit);
      const archivedRemaining = visible.length - shownArchived.length;
      const shownOrphans = visibleOrphans.slice(0, orphanLimit);
      const orphanRemaining = visibleOrphans.length - shownOrphans.length;
      const searchActive = query !== '';
      const matchCount = visible.length + visibleOrphans.length;

      const archived = archivedSessionIds.length > 0;

      const children = [];
      children.push(
        React.createElement(
          'div',
          { key: 'search', className: 'asdel-search' + (searchActive ? ' asdel-search-active' : '') },
          React.createElement('input', {
            type: 'search',
            ref: searchInputRef,
            value: query,
            placeholder: t('search'),
            'aria-label': t('search'),
            onChange: function (event) {
              setQuery(event.currentTarget.value);
              setArchivedLimit(PAGE_SIZE);
              setOrphanLimit(PAGE_SIZE);
            },
          }),
          searchActive
            ? React.createElement('span', { className: 'asdel-search-count' }, t('searchMatches', { n: String(matchCount) }))
            : null,
          searchActive
            ? React.createElement(
              'button',
              {
                type: 'button',
                className: 'asdel-notice-close asdel-search-clear',
                'aria-label': t('searchClear'),
                onClick: function () {
                  setQuery('');
                  setArchivedLimit(PAGE_SIZE);
                  setOrphanLimit(PAGE_SIZE);
                  if (searchInputRef.current !== null) searchInputRef.current.focus({ preventScroll: true });
                },
              },
              React.createElement(OfficialIcon, { symbol: 'dsw-icon-close-outline-regular', size: 16 }),
            )
            : null,
        ),
      );

      if (!archived) children.push(React.createElement('p', { key: 'empty', className: 'asdel-status' }, t('empty')));
      if (!deleteSupported) {
        children.push(React.createElement('p', { key: 'delete-unsupported', className: 'asdel-status' }, t('deleteUnsupportedHint')));
      }
      if (archived && visible.length === 0 && visibleOrphans.length === 0) {
        children.push(React.createElement('p', { key: 'emptysearch', className: 'asdel-status' }, t('emptySearch')));
      }

      if (visible.length > 0) {
        children.push(
          React.createElement(
            'ul',
            { key: 'list', className: 'asdel-list' },
            shownArchived.map(function (row) { return renderRow(row, stateOf(row.id)); }),
          ),
        );
        if (archivedRemaining > 0) {
          children.push(
            React.createElement(
              'div',
              { key: 'more-archived', className: 'asdel-more' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'asdel-link',
                  onClick: function () { setArchivedLimit(function (limit) { return limit + PAGE_SIZE; }); },
                },
                t('showMore', { n: String(archivedRemaining) }),
              ),
            ),
          );
        }
      }

      const orphanChildren = [
        React.createElement(
          'div',
          { key: 'head', className: 'asdel-orphan-head' },
          React.createElement(
            'span',
            { className: 'asdel-orphan-labels' },
            React.createElement('span', { className: 'asdel-orphan-title' }, t('orphanTitle')),
            React.createElement('span', { className: 'asdel-orphan-hint' }, t('orphanHint')),
          ),
          React.createElement(
            'span',
            { className: 'asdel-actions' },
            React.createElement('span', { className: 'asdel-slot' }),
            React.createElement(
              'span',
              { className: 'asdel-slot' },
              React.createElement(
                'button',
                { type: 'button', className: 'asdel-btn', disabled: scanning, onClick: scan },
                scanning ? t('orphanScanning') : t('orphanScan'),
              ),
            ),
          ),
        ),
      ];
      if (orphans !== null && visibleOrphans.length === 0) {
        orphanChildren.push(React.createElement('p', { key: 'noorphan', className: 'asdel-status' }, t('orphanEmpty')));
      }
      if (visibleOrphans.length > 0) {
        orphanChildren.push(
          React.createElement(
            'ul',
            { key: 'orphanlist', className: 'asdel-list' },
            shownOrphans.map(function (row) { return renderRow(row, stateOf(row.id)); }),
          ),
        );
        if (orphanRemaining > 0) {
          orphanChildren.push(
            React.createElement(
              'div',
              { key: 'more-orphans', className: 'asdel-more' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'asdel-link',
                  onClick: function () { setOrphanLimit(function (limit) { return limit + PAGE_SIZE; }); },
                },
                t('showMore', { n: String(orphanRemaining) }),
              ),
            ),
          );
        }
      }
      children.push(React.createElement('div', { key: 'orphans', className: 'asdel-orphans' }, orphanChildren));

      // The notice is the section's LAST child and is `position:sticky` to the
      // panel bottom (see the CSS comment). Being last is what makes it free:
      // appearing adds height after every row rather than pushing one down, so
      // no row ever moves because a result was reported.
      if (notice !== null) {
        const isError = notice.severity === 'error';
        const noticeDetail = typeof notice.detail === 'string' ? notice.detail : '';
        const noticeBody = noticeDetail === ''
          ? notice.text
          : [
            React.createElement('span', { key: 'message' }, notice.text),
            React.createElement('span', { key: 'detail', className: 'asdel-notice-detail' }, noticeDetail),
          ];
        children.push(
          React.createElement(
            'div',
            {
              key: 'notice',
              className: 'asdel-notice ' + (isError ? 'asdel-notice-err' : 'asdel-notice-ok'),
              onMouseEnter: noticeApi.pause,
              onMouseLeave: noticeApi.resume,
              onFocus: noticeApi.pause,
              onBlur: function (event) {
                if (!event.currentTarget.contains(event.relatedTarget)) noticeApi.resume();
              },
            },
            React.createElement(OfficialIcon, {
              symbol: isError ? 'dsw-icon-warning-outline-regular' : 'dsw-icon-check-circle-outline-regular',
              className: 'asdel-notice-icon',
            }),
            React.createElement(
              'span',
              { className: 'asdel-notice-text' + (noticeDetail === '' ? '' : ' asdel-notice-text-detail') },
              noticeBody,
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'asdel-notice-close',
                'aria-label': t('noticeClose'),
                onClick: noticeApi.dismiss,
              },
              React.createElement(OfficialIcon, { symbol: 'dsw-icon-close-outline-regular', size: 16 }),
            ),
          ),
        );
      }

      // Persistent live region for screen readers; mounted even while empty.
      children.push(
        React.createElement(
          'div',
          {
            key: 'live',
            className: 'asdel-sr-only',
            role: notice !== null && notice.severity === 'error' ? 'alert' : 'status',
            'aria-live': notice !== null && notice.severity === 'error' ? 'assertive' : 'polite',
            'aria-atomic': 'true',
          },
          notice === null
            ? ''
            : (typeof notice.detail === 'string' && notice.detail !== '' ? notice.text + ' ' + notice.detail : notice.text),
        ),
      );

      return React.createElement('div', { className: 'asdel-section' }, children);
    }

    /** The four cleanup categories in display order; host ids must match. */
    const CLEANUP_DEFS = [
      { id: 'spill', title: 'cleanSpillTitle', hint: 'cleanSpillHint' },
      { id: 'projcache', title: 'cleanProjcacheTitle', hint: 'cleanProjcacheHint' },
      { id: 'attachments', title: 'cleanAttachmentsTitle', hint: 'cleanAttachmentsHint' },
      { id: 'staging', title: 'cleanStagingTitle', hint: 'cleanStagingHint' },
    ];

    /** Keep one well-formed, uniquely keyed cleanup item per entry. */
    function normalizeCleanupItems(value) {
      const out = [];
      if (!Array.isArray(value)) return out;
      const seen = {};
      for (const item of value) {
        if (item === null || typeof item !== 'object') continue;
        const key = typeof item.key === 'string' && item.key !== '' ? item.key : '';
        if (key === '' || seen[key] === true) continue;
        seen[key] = true;
        out.push(item);
      }
      return out;
    }

    /** Human explanation for a category that a safety gate is blocking. */
    function cleanupBlockedText(t, scan) {
      if (scan.blocked === 'active-agents') return t('cleanBlockedActive', { n: String(scan.running || 0) });
      if (scan.blocked === 'agent-status-unavailable') return t('cleanBlockedUnknown');
      return t('cleanBlockedGeneric');
    }

    /** One failed cleanup target as a compact, localized line. */
    function cleanupFailureText(t, failure) {
      let label = String(failure && failure.category ? failure.category : '');
      for (const def of CLEANUP_DEFS) {
        if (def.id === failure.category) { label = t(def.title); break; }
      }
      const target = failure && failure.target ? String(failure.target) : '';
      const reason = failureReason(t, failure);
      const detail = failureDetailLine(failure);
      return label + (target !== '' ? ' · ' + target : '') + ': ' + reason
        + (detail === '' ? '' : ' — ' + detail);
    }

    /** Last-modified time carried by one cleanup preview, or 0 when absent. */
    function cleanupItemTime(item) {
      if (item === null || typeof item !== 'object') return 0;
      const value = Number(item.mtimeMs !== undefined ? item.mtimeMs : item.modifiedAt);
      return isFinite(value) && value > 0 ? value : 0;
    }

    /** One detail row's right-hand metadata. */
    function cleanupItemMeta(t, category, item, now) {
      const parts = [];
      if (category === 'attachments') {
        let kind = t('cleanKindMixed');
        if (item.kind === 'image') kind = t('cleanKindImage');
        else if (item.kind === 'file') kind = t('cleanKindFile');
        parts.push(kind, t('cleanItemFiles', { n: String(Number(item.files) || 0) }), humanSize(item.bytes));
      } else {
        if (category === 'spill' && typeof item.rootName === 'string' && item.rootName !== '') parts.push(item.rootName);
        if (category !== 'staging') parts.push(t('cleanItemFiles', { n: String(Number(item.files) || 0) }));
        parts.push(humanSize(item.bytes));
      }
      const when = cleanupItemTime(item);
      if (when > 0) parts.push(relativeLabel(when, now, t));
      return parts.join(' · ');
    }

    /**
     * The "File cleanup" view: four independent scan → preview → category-select
     * cards. Deletion is never optimistic: the host recomputes candidates, then
     * each attempted category is rescanned and failures remain visible.
     */
    function FileCleanupSection(props) {
      const t = props.t;
      // A native sidebar delete never reaches this plugin's RPC, so the host
      // revision is not pushed here. Watching the framework's session list lets
      // this view notice a session disappearing and mark its previews stale,
      // without rescanning on its own. The key is a primitive so the selector
      // only changes when the id set changes.
      const sessionIdsKey = props.useSessions(function (s) {
        if (s === null || s === undefined || s.byId === null || s.byId === undefined) return '';
        const ids = Object.keys(s.byId);
        ids.sort();
        return ids.join('\n');
      });
      const scansState = React.useState({});
      const scans = scansState[0];
      const setScans = scansState[1];
      const selectedState = React.useState({});
      const selected = selectedState[0];
      const setSelected = selectedState[1];
      const expandedState = React.useState({});
      const expanded = expandedState[0];
      const setExpanded = expandedState[1];
      const detailLimitsState = React.useState({});
      const detailLimits = detailLimitsState[0];
      const setDetailLimits = detailLimitsState[1];
      const armedState = React.useState(false);
      const armed = armedState[0];
      const setArmed = armedState[1];
      const busyState = React.useState(false);
      const busy = busyState[0];
      const setBusy = busyState[1];
      const noticeApi = useNotice();
      const notice = noticeApi.notice;
      const alive = React.useRef(true);
      const scanAbortsRef = React.useRef(null);
      if (scanAbortsRef.current === null) scanAbortsRef.current = new Set();
      const revisionState = React.useState(cleanupSync.revision);
      const sharedRevision = revisionState[0];
      const setSharedRevision = revisionState[1];
      const sessionEpochState = React.useState(0);
      const sessionEpoch = sessionEpochState[0];
      const setSessionEpoch = sessionEpochState[1];
      const sessionEpochRef = React.useRef(0);
      const previousSessionIdsRef = React.useRef(null);

      /** Track a cancellable read-only cleanup scan. */
      function beginScan() {
        if (typeof AbortController !== 'function') return null;
        const controller = new AbortController();
        scanAbortsRef.current.add(controller);
        return controller;
      }
      function endScan(controller) {
        if (controller !== null) scanAbortsRef.current.delete(controller);
      }
      function abortAllScans() {
        for (const controller of scanAbortsRef.current) controller.abort();
        scanAbortsRef.current.clear();
      }

      React.useEffect(function () {
        alive.current = true;
        return function () {
          alive.current = false;
          // Leaving the page cancels read-only scans still in flight.
          abortAllScans();
        };
      }, []);

      React.useEffect(function () {
        return subscribeCleanupRevision(setSharedRevision);
      }, []);

      React.useEffect(function () {
        const previous = previousSessionIdsRef.current;
        previousSessionIdsRef.current = sessionIdsKey;
        if (previous === null || previous === sessionIdsKey) return;
        const before = previous === '' ? [] : previous.split('\n');
        const after = {};
        if (sessionIdsKey !== '') {
          for (const id of sessionIdsKey.split('\n')) after[id] = true;
        }
        let removed = false;
        for (const id of before) {
          if (after[id] !== true) { removed = true; break; }
        }
        if (!removed) return;
        sessionEpochRef.current += 1;
        setSessionEpoch(sessionEpochRef.current);
      }, [sessionIdsKey]);

      React.useEffect(function () {
        // A delete (plugin or native) or another mount's cleanup changed the
        // host inventory or the session set:
        // discard any selection/confirmation built from older previews.
        setArmed(false);
        setSelected({});
      }, [sharedRevision, sessionEpoch]);

      // Escape cancels an armed bulk cleanup without clearing the selection.
      React.useEffect(function () {
        if (!armed || busy) return undefined;
        function onKeyDown(event) {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          const target = event.target;
          const tag = target !== null && target !== undefined && typeof target.tagName === 'string'
            ? target.tagName.toLowerCase()
            : '';
          if (tag === 'input' || tag === 'textarea' || tag === 'select'
            || (target !== null && target !== undefined && target.isContentEditable === true)) return;
          setArmed(false);
        }
        document.addEventListener('keydown', onKeyDown, true);
        return function () { document.removeEventListener('keydown', onKeyDown, true); };
      }, [armed, busy]);

      function isScanStale(scan) {
        return scan !== undefined && scan.phase === 'done'
          && ((typeof scan.revision === 'number' && scan.revision < sharedRevision)
            || (typeof scan.sessionEpoch === 'number' && scan.sessionEpoch < sessionEpoch));
      }

      /**
       * Publish one cleanup result. Like the Sessions notice, success dismisses
       * itself after NOTICE_MS; partial failures persist until closed or
       * superseded. A newer notice always replaces the timer of an older one.
       */
      function showNotice(value) {
        noticeApi.show(value);
      }

      function recordRevision(value) {
        if (value !== null && typeof value === 'object' && typeof value.revision === 'number') {
          publishCleanupRevision(value.revision);
        }
      }

      function markScanError(id, reason) {
        setScans(function (prev) {
          const next = {};
          for (const key in prev) next[key] = prev[key];
          next[id] = { phase: 'error', items: [], count: 0, bytes: 0, blocked: null, running: 0, error: String(reason) };
          return next;
        });
      }

      function applyScanResult(id, value, fallbackRevision, epoch) {
        if (value === null || typeof value !== 'object' || value.ok !== true) {
          markScanError(id, failureReason(t, value));
          return;
        }
        const items = normalizeCleanupItems(value.items);
        const blocked = typeof value.blocked === 'string' ? value.blocked : null;
        const done = {
          phase: 'done',
          items: items,
          count: items.length,
          bytes: Number(value.bytes) || 0,
          blocked: blocked,
          running: Number(value.running) || 0,
          error: null,
          revision: typeof value.revision === 'number'
            ? value.revision
            : (typeof fallbackRevision === 'number' ? fallbackRevision : null),
          sessionEpoch: typeof epoch === 'number' ? epoch : sessionEpochRef.current,
        };
        setScans(function (prev) {
          const next = {};
          for (const key in prev) next[key] = prev[key];
          next[id] = done;
          return next;
        });
        if (blocked !== null) {
          setSelected(function (prev) {
            if (prev[id] !== true) return prev;
            const next = {};
            for (const key in prev) next[key] = prev[key];
            delete next[id];
            return next;
          });
          setArmed(false);
        }
      }

      function markScanning(ids) {
        setScans(function (prev) {
          const next = {};
          for (const key in prev) next[key] = prev[key];
          for (const id of ids) {
            next[id] = { phase: 'scanning', items: [], count: 0, bytes: 0, blocked: null, running: 0, error: null };
          }
          return next;
        });
        // A rescan starts the detail list from its first page again.
        setDetailLimits(function (prev) {
          const next = {};
          for (const key in prev) {
            if (ids.indexOf(key) === -1) next[key] = prev[key];
          }
          return next;
        });
      }

      /** Scan one category; state updates are ignored after unmount. */
      function scanCategory(id) {
        // A rescan invalidates the previous preview: disarm and drop any
        // selection for this category so a stale confirm cannot linger.
        setArmed(false);
        setSelected(function (prev) {
          if (prev[id] !== true) return prev;
          const next = {};
          for (const key in prev) next[key] = prev[key];
          delete next[id];
          return next;
        });
        markScanning([id]);
        const epochAtStart = sessionEpochRef.current;
        const controller = beginScan();
        const signal = controller === null ? undefined : controller.signal;
        return callHost('cleanupScan', { category: id }, signal).then(
          function (value) {
            if (signal !== undefined && signal.aborted === true) return;
            endScan(controller);
            if (!alive.current) return;
            recordRevision(value);
            applyScanResult(id, value, undefined, epochAtStart);
          },
          function (reason) {
            if (signal !== undefined && signal.aborted === true) return;
            endScan(controller);
            if (!alive.current) return;
            markScanError(id, failureReason(t, reason));
          },
        );
      }

      /** Scan all four categories in one request so the host shares its inventory. */
      function scanAll() {
        const ids = CLEANUP_DEFS.map(function (def) { return def.id; });
        setArmed(false);
        setSelected({});
        markScanning(ids);
        const epochAtStart = sessionEpochRef.current;
        const controller = beginScan();
        const signal = controller === null ? undefined : controller.signal;
        return callHost('cleanupScan', { categories: ids }, signal).then(
          function (value) {
            if (signal !== undefined && signal.aborted === true) return;
            endScan(controller);
            if (!alive.current) return;
            recordRevision(value);
            if (value === null || typeof value !== 'object' || value.ok !== true
              || value.categories === null || typeof value.categories !== 'object') {
              const reason = failureReason(t, value);
              for (const id of ids) markScanError(id, reason);
              return;
            }
            for (const id of ids) applyScanResult(id, value.categories[id], value.revision, epochAtStart);
          },
          function (reason) {
            if (signal !== undefined && signal.aborted === true) return;
            endScan(controller);
            if (!alive.current) return;
            for (const id of ids) markScanError(id, failureReason(t, reason));
          },
        );
      }

      function toggleSelected(id) {
        setArmed(false);
        setSelected(function (prev) {
          const next = {};
          for (const key in prev) next[key] = prev[key];
          if (next[id] === true) delete next[id];
          else next[id] = true;
          return next;
        });
      }

      /** Select every fresh, eligible category and enter the normal confirm step. */
      function selectAllEligible() {
        const next = {};
        let any = false;
        for (const def of CLEANUP_DEFS) {
          const scan = scans[def.id];
          if (scan !== undefined && scan.phase === 'done' && !scan.blocked
            && scan.items.length > 0 && !isScanStale(scan)) {
            next[def.id] = true;
            any = true;
          }
        }
        if (!any) return;
        setSelected(next);
        setArmed(true);
      }

      function toggleExpand(id) {
        setExpanded(function (prev) {
          const next = {};
          for (const key in prev) next[key] = prev[key];
          if (next[id] === true) delete next[id];
          else next[id] = true;
          return next;
        });
      }

      function selectedIdsNow() {
        const ids = [];
        for (const def of CLEANUP_DEFS) {
          const scan = scans[def.id];
          if (selected[def.id] === true && scan !== undefined && scan.phase === 'done'
            && scan.blocked === null && scan.items.length > 0 && !isScanStale(scan)) ids.push(def.id);
        }
        return ids;
      }

      const selectedIds = selectedIdsNow();

      function deleteSelected() {
        const ids = selectedIdsNow();
        if (ids.length === 0) {
          setArmed(false);
          return;
        }
        setBusy(true);
        callHost('cleanupDelete', { categories: ids }).then(
          function (value) {
            if (!alive.current) return;
            recordRevision(value);
            setBusy(false);
            setArmed(false);
            if (value === null || typeof value !== 'object' || (value.results === undefined && value.ok !== true)) {
              showNotice({ severity: 'error', text: t('cleanFailed', { reason: failureReason(t, value) }), failures: [] });
              return;
            }
            const failures = Array.isArray(value.failures) ? value.failures : [];
            const blockedCategories = Array.isArray(value.blockedCategories) ? value.blockedCategories : [];
            const deleted = Number(value.deleted) || 0;
            const bytes = Number(value.bytes) || 0;
            const failed = Number(value.failed) || failures.length;
            let text;
            if (failed > 0) {
              text = t('cleanSummaryPartial', {
                n: String(deleted),
                size: humanSize(bytes),
                failed: String(failed),
              });
            } else if (blockedCategories.length > 0) {
              text = t('cleanSummaryBlocked');
            } else {
              text = t('cleanSummary', { n: String(deleted), size: humanSize(bytes) });
            }
            showNotice({
              severity: failed > 0 || blockedCategories.length > 0 ? 'error' : 'success',
              text: text,
              failures: failures,
            });
            setSelected(function (prev) {
              const next = {};
              for (const key in prev) next[key] = prev[key];
              for (const id of ids) delete next[id];
              return next;
            });
            for (const id of ids) scanCategory(id);
          },
          function (reason) {
            if (!alive.current) return;
            setBusy(false);
            setArmed(false);
            showNotice({ severity: 'error', text: t('cleanFailed', { reason: failureReason(t, reason) }), failures: [] });
          },
        );
      }

      const now = Date.now();
      const children = [];
      children.push(React.createElement('p', { key: 'intro', className: 'asdel-clean-intro' }, t('cleanIntro')));

      const anyScanning = CLEANUP_DEFS.some(function (def) {
        const scan = scans[def.id];
        return scan !== undefined && scan.phase === 'scanning';
      });
      const eligibleCount = CLEANUP_DEFS.filter(function (def) {
        const scan = scans[def.id];
        return scan !== undefined && scan.phase === 'done' && !scan.blocked
          && scan.items.length > 0 && !isScanStale(scan);
      }).length;
      children.push(
        React.createElement(
          'div',
          { key: 'toolbar', className: 'asdel-clean-toolbar' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'asdel-btn asdel-clean-scan-all',
              'aria-disabled': busy || anyScanning ? 'true' : 'false',
              onClick: function () { if (!busy && !anyScanning) scanAll(); },
            },
            anyScanning ? t('cleanScanning') : t('cleanScanAll'),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'asdel-btn asdel-clean-select-all',
              'aria-disabled': busy || eligibleCount === 0 ? 'true' : 'false',
              onClick: function () { if (!busy && eligibleCount > 0) selectAllEligible(); },
            },
            t('cleanSelectAll'),
          ),
        ),
      );

      const cards = [];
      for (const def of CLEANUP_DEFS) {
        const scan = scans[def.id];
        const scanning = scan !== undefined && scan.phase === 'scanning';
        const done = scan !== undefined && scan.phase === 'done';
        const stale = done && isScanStale(scan);
        const blocked = done && scan.blocked !== null;
        const hasItems = done && !stale && !blocked && scan.items.length > 0;
        const cardChildren = [];
        cardChildren.push(
          React.createElement(
            'div',
            { key: 'head', className: 'asdel-clean-head' },
            React.createElement(
              'div',
              { className: 'asdel-clean-labels' },
              React.createElement('h3', { className: 'asdel-clean-title' }, t(def.title)),
              React.createElement('p', { className: 'asdel-clean-hint' }, t(def.hint)),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'asdel-btn asdel-clean-scan',
                'aria-disabled': scanning || busy ? 'true' : 'false',
                onClick: function () { if (!scanning && !busy) scanCategory(def.id); },
              },
              scanning ? t('cleanScanning') : (done ? t('cleanRescan') : t('cleanScan')),
            ),
          ),
        );
        const body = [];
        if (scan !== undefined && scan.phase === 'error') {
          body.push(
            React.createElement('p', { key: 'err', className: 'asdel-clean-blocked' }, t('cleanScanFailed', { reason: scan.error || '' })),
          );
        } else if (done) {
          if (stale) {
            body.push(React.createElement('p', { key: 'stale', className: 'asdel-clean-blocked' }, t('cleanStale')));
          } else if (blocked) {
            body.push(React.createElement('p', { key: 'blocked', className: 'asdel-clean-blocked' }, cleanupBlockedText(t, scan)));
          } else if (!hasItems) {
            body.push(React.createElement('p', { key: 'none', className: 'asdel-clean-summary' }, t('cleanNothing')));
          } else {
            body.push(
              React.createElement(
                'p',
                { key: 'summary', className: 'asdel-clean-summary' },
                t('cleanFound', { n: String(scan.count), size: humanSize(scan.bytes) }),
              ),
            );
            body.push(
              React.createElement(
                'div',
                { key: 'controls', className: 'asdel-clean-controls' },
                React.createElement(
                  'label',
                  { className: 'asdel-clean-check' + (busy ? ' asdel-clean-check-disabled' : '') },
                  React.createElement(
                    'span',
                    { className: 'asdel-clean-check-control' },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: selected[def.id] === true,
                      disabled: busy,
                      onChange: function () { toggleSelected(def.id); },
                    }),
                    React.createElement(
                      'span',
                      { className: 'asdel-clean-check-mark', 'aria-hidden': 'true' },
                      React.createElement(OfficialIcon, { symbol: 'dsw-icon-check-outline-regular', size: 12 }),
                    ),
                  ),
                  t('cleanSelect'),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'asdel-link',
                    'aria-expanded': expanded[def.id] === true ? 'true' : 'false',
                    onClick: function () { toggleExpand(def.id); },
                  },
                  expanded[def.id] === true
                    ? t('cleanHideDetails')
                    : t('cleanShowDetails', { n: String(scan.items.length) }),
                ),
              ),
            );
            if (expanded[def.id] === true) {
              const detailLimit = detailLimits[def.id] || PAGE_SIZE;
              const shownItems = scan.items.slice(0, detailLimit);
              const remainingItems = scan.items.length - shownItems.length;
              body.push(
                React.createElement(
                  'ul',
                  { key: 'items', className: 'asdel-clean-items' },
                  shownItems.map(function (item, index) {
                    const name = typeof item.name === 'string' && item.name !== '' ? item.name : String(item.key || '');
                    return React.createElement(
                      'li',
                      { key: String(item.key) + '|' + index, className: 'asdel-clean-item' },
                      React.createElement('span', { className: 'asdel-clean-item-name', title: String(item.key || name) }, name),
                      React.createElement('span', { className: 'asdel-clean-item-meta' }, cleanupItemMeta(t, def.id, item, now)),
                    );
                  }),
                ),
              );
              if (remainingItems > 0) {
                body.push(
                  React.createElement(
                    'div',
                    { key: 'more', className: 'asdel-more' },
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'asdel-link',
                        onClick: function () {
                          setDetailLimits(function (prev) {
                            const next = {};
                            for (const key in prev) next[key] = prev[key];
                            next[def.id] = (prev[def.id] || PAGE_SIZE) + PAGE_SIZE;
                            return next;
                          });
                        },
                      },
                      t('showMore', { n: String(remainingItems) }),
                    ),
                  ),
                );
              }
            }
          }
        }
        if (body.length > 0) {
          cardChildren.push(React.createElement('div', { key: 'body', className: 'asdel-clean-body' }, body));
        }
        cards.push(
          React.createElement(
            'div',
            { key: def.id, className: 'asdel-clean-card', 'data-clean-category': def.id },
            cardChildren,
          ),
        );
      }
      children.push(React.createElement('div', { key: 'cards', className: 'asdel-clean-cards' }, cards));

      // The danger button keeps the exact same rectangle between the first
      // click and the confirmation click. The message appears BELOW the
      // action row only while armed or busy, so no empty line sits above it.
      const confirming = armed && selectedIds.length > 0;
      const primaryLabel = confirming
        ? t('cleanConfirmYes')
        : (selectedIds.length > 0
          ? t('cleanDeleteSelectedCount', { n: String(selectedIds.length) })
          : t('cleanDeleteSelected'));
      const primaryDisabled = busy || selectedIds.length === 0;
      const primaryClick = confirming
        ? deleteSelected
        : function () { if (selectedIdsNow().length > 0) setArmed(true); };
      const messageText = busy ? t('cleanWorking') : (confirming ? t('cleanConfirmTitle') : '');
      const messageClass = 'asdel-clean-message'
        + (busy ? ' asdel-clean-message-working' : (confirming ? ' asdel-clean-message-armed' : ''));
      const footerChildren = [
        React.createElement(
          'div',
          { key: 'actions', className: 'asdel-clean-actions' },
          React.createElement(
            'span',
            { key: 'primary', className: 'asdel-clean-slot' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'asdel-btn asdel-btn-danger' + (confirming || busy ? ' asdel-btn-danger-solid' : ''),
                'aria-disabled': primaryDisabled ? 'true' : 'false',
                onClick: function () { if (!primaryDisabled) primaryClick(); },
              },
              primaryLabel,
            ),
          ),
          React.createElement(
            'span',
            { key: 'cancel', className: 'asdel-clean-slot asdel-clean-slot-cancel' },
            confirming
              ? React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'asdel-btn',
                  disabled: busy,
                  onClick: function () { setArmed(false); },
                },
                t('cleanCancel'),
              )
              : null,
          ),
        ),
      ];
      if (messageText !== '') {
        footerChildren.push(
          React.createElement(
            'div',
            { key: 'message', className: messageClass, role: 'status', 'aria-live': 'polite' },
            messageText,
          ),
        );
      }
      children.push(React.createElement('div', { key: 'footer', className: 'asdel-clean-footer' }, footerChildren));

      // The result notice is deliberately last and sticky to the bottom: its
      // appearance adds height AFTER the cards and footer instead of pushing
      // them down.
      if (notice !== null) {
        const failureNodes = notice.failures.map(function (failure, index) {
          return React.createElement('li', { key: index, className: 'asdel-clean-failure' }, cleanupFailureText(t, failure));
        });
        children.push(
          React.createElement(
            'div',
            {
              key: 'result',
              className: 'asdel-clean-result ' + (notice.severity === 'error' ? 'asdel-clean-result-err' : 'asdel-clean-result-ok'),
              onMouseEnter: noticeApi.pause,
              onMouseLeave: noticeApi.resume,
              onFocus: noticeApi.pause,
              onBlur: function (event) {
                if (!event.currentTarget.contains(event.relatedTarget)) noticeApi.resume();
              },
            },
            React.createElement(
              'div',
              { className: 'asdel-clean-result-head' },
              React.createElement(OfficialIcon, {
                symbol: notice.severity === 'error' ? 'dsw-icon-warning-outline-regular' : 'dsw-icon-check-circle-outline-regular',
                className: 'asdel-notice-icon',
              }),
              React.createElement('div', { className: 'asdel-clean-result-text' }, notice.text),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'asdel-notice-close',
                  'aria-label': t('noticeClose'),
                  onClick: noticeApi.dismiss,
                },
                React.createElement(OfficialIcon, { symbol: 'dsw-icon-close-outline-regular', size: 16 }),
              ),
            ),
            failureNodes.length > 0
              ? React.createElement('ul', { className: 'asdel-clean-failures' }, failureNodes)
              : null,
          ),
        );
      }
      // Persistent live region: mounted even while empty so adding/removing the
      // visible sticky result box cannot prevent screen-reader announcement.
      children.push(
        React.createElement(
          'div',
          {
            key: 'live',
            className: 'asdel-sr-only',
            role: notice !== null && notice.severity === 'error' ? 'alert' : 'status',
            'aria-live': notice !== null && notice.severity === 'error' ? 'assertive' : 'polite',
            'aria-atomic': 'true',
          },
          notice !== null ? notice.text : '',
        ),
      );
      return React.createElement('section', { className: 'asdel-clean' }, children);
    }

    /**
     * Shared two-view shell: the top switch drives either the untouched session
     * cleanup section or the new file cleanup view in both mount points.
     */
    let viewInstanceSeq = 0;

    function PluginViews(props) {
      const t = props.t;
      const tabState = React.useState('sessions');
      const tab = tabState[0];
      const setTab = tabState[1];
      const sessionsTab = tab === 'sessions';
      // Settings can be opened on top of the sidebar page, so both instances
      // may be mounted at once. Generate per-instance ARIA ids instead of
      // duplicating global `asdel-tab-*` ids in the document.
      const viewRef = React.useRef(null);
      if (viewRef.current === null) {
        viewInstanceSeq += 1;
        viewRef.current = 'asdel-view-' + viewInstanceSeq;
      }
      const base = viewRef.current;
      const sessionTabId = base + '-tab-sessions';
      const filesTabId = base + '-tab-files';
      const sessionPanelId = base + '-panel-sessions';
      const filesPanelId = base + '-panel-files';

      function selectTab(next) {
        setTab(next);
        const targetId = next === 'sessions' ? sessionTabId : filesTabId;
        const target = document.getElementById(targetId);
        if (target !== null && typeof target.focus === 'function') target.focus();
      }

      function onTabKeyDown(event) {
        const key = event.key;
        if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
        event.preventDefault();
        let next = sessionsTab ? 'sessions' : 'files';
        if (key === 'ArrowLeft' || key === 'ArrowRight') next = sessionsTab ? 'files' : 'sessions';
        else if (key === 'Home') next = 'sessions';
        else if (key === 'End') next = 'files';
        selectTab(next);
      }

      return React.createElement(
        'div',
        { className: 'asdel-views' },
        React.createElement(
          'div',
          {
            className: 'asdel-tabs',
            role: 'tablist',
            'aria-label': t('tabsLabel'),
            style: { '--asdel-tab-count': '2', '--asdel-tab-index': sessionsTab ? '0' : '1' },
          },
          React.createElement('span', { className: 'asdel-tabs-indicator', 'aria-hidden': 'true' }),
          React.createElement(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'asdel-tab',
              id: sessionTabId,
              'aria-selected': sessionsTab ? 'true' : 'false',
              'aria-controls': sessionPanelId,
              tabIndex: sessionsTab ? 0 : -1,
              onClick: function () { setTab('sessions'); },
              onKeyDown: onTabKeyDown,
            },
            t('tabSessions'),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'asdel-tab',
              id: filesTabId,
              'aria-selected': sessionsTab ? 'false' : 'true',
              'aria-controls': filesPanelId,
              tabIndex: sessionsTab ? -1 : 0,
              onClick: function () { setTab('files'); },
              onKeyDown: onTabKeyDown,
            },
            t('tabFiles'),
          ),
        ),
        // Keep BOTH views mounted and hide the inactive one with `hidden`.
        // Switching tabs then preserves scan results, selections, notices and
        // in-flight cleanup responses instead of silently dropping them.
        React.createElement(
          'div',
          {
            id: sessionPanelId,
            role: 'tabpanel',
            className: 'asdel-tabpanel',
            hidden: !sessionsTab,
            'aria-labelledby': sessionTabId,
          },
          React.createElement(ArchivedSessionsSection, props),
        ),
        React.createElement(
          'div',
          {
            id: filesPanelId,
            role: 'tabpanel',
            className: 'asdel-tabpanel',
            hidden: sessionsTab,
            'aria-labelledby': filesTabId,
          },
          React.createElement(FileCleanupSection, props),
        ),
      );
    }

    /**
     * The plugin's own left-sidebar page: the same body the Settings section
     * renders, behind a page header. Registered on the `main` slot under
     * {@link PANEL_ID}; reached from the `sidebar.panellist` entry.
     * @param props - composed main-slot props.
     */
    function ArchivedSessionsPage(props) {
      const t = props.t;
      return React.createElement(
        'div',
        { className: 'asdel-page' },
        React.createElement(
          'div',
          { className: 'asdel-page-inner' },
          React.createElement(
            'div',
            { className: 'asdel-page-head' },
            React.createElement('h2', { className: 'asdel-page-title' }, t('nav')),
            React.createElement('p', { className: 'asdel-page-hint' }, t('pageHint')),
          ),
          React.createElement(PluginViews, props),
        ),
      );
    }

    /** Reference one glyph from the theme's product-icon sprite. */
    function OfficialIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16;
      const symbol = typeof props.symbol === 'string' ? props.symbol : '';
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          'data-icon': symbol,
          className: props.className,
          'aria-hidden': 'true',
          focusable: 'false',
        },
        React.createElement('use', { href: '#' + symbol }),
      );
    }

    /**
     * The panel-list glyph: the SAME icon the Settings navigation shows for the
     * `archived-sessions` section. That seat maps the id to the platform's
     * `IconArchiveOutlineMedium`, which is a current-color reference to the
     * `dsw-icon-archive-outline-medium` symbol in the document's icon sprite.
     * Reusing the symbol (rather than drawing our own artwork) keeps the two
     * entries identical in shape, colour and theme overrides.
     * @param props - the sidebar's icon share: `{ size, active }`.
     */
    function ArchivedPanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 20;
      return React.createElement(
        'svg',
        { width: size, height: size, 'data-icon': 'dsw-icon-archive-outline-medium', 'aria-hidden': 'true' },
        React.createElement('use', { href: '#dsw-icon-archive-outline-medium' }),
      );
    }

    /** Services required by the Settings registration, the archive write, and the channel. */
    const inject = ['slots', 'locale', 'uiWorkspace', 'connection'];

    /**
     * Contribute the archived-session page to Settings.
     * @param ctx - the client plugin context.
     */
    function apply(ctx) {
      connectionService = ctx.get('connection');

      ctx.effect(
        function () {
          const tag = document.createElement('style');
          tag.dataset.plugin = 'dsh-archived-session-delete';
          tag.dataset.pluginCss = STYLE_ID;
          tag.textContent = CSS;
          document.head.appendChild(tag);
          return function () { tag.remove(); };
        },
        'dsh-archived-session-delete: styles',
      );

      ctx.effect(
        function () { return ctx.locale.register(NS, { zh: ZH, en: EN }); },
        'dsh-archived-session-delete: dictionaries',
      );
      const t = ctx.locale.bind(NS);

      // DSH 0.3.0 no longer ships an `archived-sessions` Settings section: the
      // platform retired that page in favour of the sidebar's archive filter, and
      // the only remainder in the install is a leftover icon mapping. This page
      // is therefore the plugin's own, with no shipped sibling row to retire.
      // An earlier revision carried the sibling list by shadowing the same id at
      // priority -1 and then hunting for the duplicate row with a body-wide
      // MutationObserver; both are gone. The id and the lower priority stay as
      // cheap insurance in case a future release restores a shipped page for it.
      const label = function () { return t('nav'); };

      function injected() {
        return {
          t: t,
          unarchiveSession: function (sessionId) { return ctx.uiWorkspace.unarchiveSession(sessionId); },
        };
      }

      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register(
          {
              name: 'settings.section',
              id: SECTION_ID,
              // Order 40 in both surfaces: after 归档管理's neighbour 技能
              // (order 25/30) and before 用量统计 (order 40 in Settings, 100 in
              // the sidebar). A `list` slot REJECTS a second entry with the same
              // id at the SAME priority, so a lower priority is kept as cheap
              // insurance in case a shipped page ever returns for this id; the
              // platform's clash message reads "register at a different priority
              // to shadow it (lowest renders)".
              order: 40,
              priority: -1,
            label: label,
            locale: NS,
            inject: injected,
          },
          PluginViews,
        );
      });

        // Left-sidebar entry: the panel-list row (the same slot the shipped
        // Plugins and Schedules rows use; order 40 places it after 技能's 30 and
        // before 用量统计's 100) plus its page in the main slot, keyed by the
        // same id. The sidebar owns the button, the label and the selected
        // state; selecting it calls layout.selectPanel(PANEL_ID), which renders
        // the main entry below.
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 40,
            label: label,
            locale: NS,
          },
          ArchivedPanelIcon,
        );
      });

      ctx.slots.inject('main', function () {
        return ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: injected,
          },
          ArchivedSessionsPage,
        );
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
