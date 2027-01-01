# 架构与实现说明

[English](architecture.md) | [README](../README.zh.md)

本文档保留了原先放在 README 中的平台历史、传输方式与安全规则等实现细节。安装与日常使用见 [README](../README.zh.md)。

## 平台支持

Windows、macOS、Linux 共用同一段代码。Host 半用 `node:fs` 做文件操作、用 `node:path`
拼接路径，所以分隔符、编码与删除语义都来自运行时平台，而不是来自一段现生成的脚本。

这一点并非一直如此。`0.1.5` 及之前，Host 半组装 **PowerShell** 脚本并交给
`ctx.shell` 执行。但那不是 PowerShell 通道：`@deepseek-ai/dsh-shell` 是**抽象 bash
执行器**，宿主只会组合其中一个实现——

| 平台 | 实现 | 实际执行的东西 |
|---|---|---|
| Windows（`win32`） | `@deepseek-ai/dsh-pwsh-*` | `pwsh -NoLogo -NoProfile -NonInteractive -Command <script>` |
| macOS（`darwin`）、Linux | `@deepseek-ai/dsh-bash-*` | `bash -c <script>` |

于是在 macOS 与 Linux 上，那段 PowerShell 文本被交给了 bash，bash 回以
`bash: =: command not found` 与 `syntax error near unexpected token '('` 并以非零
退出；每一次操作都以 *“could not locate the session on disk”*（或
*“could not scan session directories”*）失败。另外两处更小的 Windows-only 假设同样
致命：硬编码的 `'\\'` 拼接在 POSIX 上产出的是 `~/.dsh\sessions`——一个合法的**文件名**，
而不是目录；`cacheRoot` 也写成了反斜杠。

`0.2.0` 彻底移除了对 shell 的依赖：不再注入 `ctx.shell`，composition 只需要
`webServer`；RPC 通道另外等待 `connection`。

## 实现要点

- **索引剪除走活动注册表，而不是改文件。** 运行中的 Host 把 `workspace.json`
  握在内存里，下次变更会整文件回写，所以直接改文件会被静默还原。Host 半通过
  `workspaceRegistry.unarchiveSession` 与 `Workspace.detachSession` 完成剪除；现代注册表
  的工作区归属查询使用 `workspaceRegistry.resolveBySession(id)`，旧版本回退为遍历
  `registry.list()`。
- **旧运行时回退仍保持原有写入顺序。** 没有原生 `workspaceRegistry.deleteSession` 时，
  插件先按顺序清理缓存与历史；只有历史删除成功后才剪除索引，内部依次为
  1. 解除工作区归属 → 2. 广播 `api-session/removed` → 3. 清除归档条目（以及 pinned 条目）。
  旧路径只要在历史删除前失败，都不会修改索引，以便重试。现代原生路径的历史、工作区、
  归档与 pin 清理由 DSH 自己完成，插件不再重复剪除。

  有两个不同的陷阱决定了旧路径的索引顺序。分组列表的显示条件是「属于某工作区 **且** 未归档」，
  但**未分组**那一栏的条件正相反（不属于任何工作区）——所以只解除归属不会隐藏它，
  只会把它挪到未分组里去。而归档集是**到处**隐藏会话的依据，若在浏览器仍持有该会话
  摘要时就清除它，那一行就会出现。`api-session/removed` 是平台自己的「此会话已不存在」
  信号（原生 Session controller 从 `session/disposed` 发出它，浏览器端用
  `handleSessionRemoved` 响应），所以在第 3 步之前广播它，才能让该行从侧边栏消失。
  写入落盘期间出现**短暂闪烁是可接受的**；但**删除后行仍然存在**、或留下指向空处的
  归档条目，都不可以。
- **任何东西都不会被渲染进列表里。** 每张列表都只是其数据源经搜索框过滤后的投影，
  因此行的位置只由该数据源的顺序决定。早前的实现会把被操作的行（及其结果）从客户端
  快照**按记住的索引插回**列表——而那个索引是按「列表里仍包含该已删除行」的状态测量
  的。于是下一次交互捕获到的是一个已不存在的位置，第二次删除的行就因此**错开一格**。
  去掉记住的索引、去掉快照插回、去掉滞留窗口，整类问题就消失了：**不存在第二个写入者
  会与列表顺序发生分歧**。`tools/orphan-path-check.mjs` 正是驱动你报告的这条序列，
  并且**在旧版本上会失败**。
- **注册表里每一个全局 id 集合都会被清理，缺失的则安静降级。** DSH `0.1.7` 在
  `archivedSessionIds` 之外新增了 `pinnedSessionIds`，这给了 id 第二条「比会话活得久」
  的途径；删除时会清除持有该 id 的那一个，因此两者都不会留下指向已不存在会话的指针。
  没有 pin 集合的运行时会被读作「没有固定项」而不是抛错——这正是同一个包无需版本判断
  即可同时覆盖 `0.1.7` 及更早版本的原因。
- **本包独占 `archived-sessions` 这个 section id。** 自 `0.1.7` 起已没有原生包提供该
  页面（DSH `0.3.0` 把归档视图收进了侧栏的归档筛选），所以这个 section 归本包独有；平台
  仍把该 id 映射到归档图标，这正是保留该 id 而非另起新 id 的原因。`priority: -1` 仍然
  保留，只作为「未来版本若恢复同名原生页面」时的廉价保险。旧版的重复导航行去重——一个
  零宽标记加上挂在整个页面上的 MutationObserver——已在 0.3.5 删除：既没有同桌的页面要
  退役，而且在设置页打开前，它会在每次 DOM 变化时扫描整页。
- **血缘优先读取原生会话列表。** 在现代 DSH 运行时（具备 `SessionPersistence.capabilities`
  与 `reserveDeletion`）中，`sessionPersistence.list()` 提供规范化后的逻辑 header
  （`origin`、`parentSession` 等），无需逐个解析健康日志。每次扫描仍会做磁盘目录盘点，
  只对原生列表遗漏的会话补读原始 header；因此不可读或损坏的日志仍会被保守扣留，
  绝不会升级为根孤儿。旧运行时继续使用有界并发的原始 header 读取
  （`SCAN_CONCURRENCY`）。父子索引每次血缘读取只构建一次。
- **删除优先使用 `workspaceRegistry.deleteSession`。** 原生注册表
  负责收集完整的 subagent + 侧边对话族谱、派发 `workspace/session-stop` 释放 live 持有者、
  （在 DSH `0.4.1-alpha.2` 上还会停止绑定的定时任务）、获取全部成员的写锁、先删后代再删根
  会话的历史，并清理 header 索引/工作区/归档/pin 状态，最后发出
  `workspace/session-deleted`。在 alpha.2 上，Schedule 服务会在该事件里清理已删会话的剩余
  定时任务，投影缓存也会删除它们的记录；旧运行时只有删除前的停止。插件保留运行中拒绝策略，
  在原生删除成功后立即返回，不等待缓存驱逐、残留清扫或 spill 清理。移除广播取决于运行时：
  alpha.2 的 Session Controller 会自己为每个已消失成员发出 `api-session/removed`，因此当
  注册表暴露 alpha.2 的 `canDeleteSessions` 能力位时插件不再重复广播；旧运行时仍由插件广播。
  插件监听 `workspace/session-deleted`：每次删除（包括从不经过插件 RPC 的原生侧栏菜单）都会
  递增文件清理代次，在旧运行时上还会广播移除；监听器不触碰缓存或文件。若 live 根
  会话的写句柄阻塞注册表，插件会请出该内存条目并短暂重试；若写句柄在 live 记录消失后仍
  被占用，或 detach 后关闭未完成，则通过 JSONL 后端的 `tracker.writers` 关闭本进程的
  空闲句柄再重试。其他进程持有的写锁在本进程没有句柄记录，保持拒绝；运行中的会话也绝不
  会被触碰。客户端在 `delete-failed` 的本地化摘要下显示宿主原始错误；被 alpha.2 能力位
  （`canDeleteSessions` / 客户端 `capabilities.sessionDelete` 为 false）拒绝的删除返回
  `delete-unsupported`，界面同时禁用删除入口。遇到
  `WorkspaceUnknownSessionError` 时保留原有的幂等清理陈旧索引行为。在没有 `deleteSession`
  的旧运行时上，回退到逐目标的 `SessionPersistence.reserveDeletion`
  路径（跨进程锁、原生残留处理、同样的 live 写句柄释放与残留 writer 兜底，仍负责缓存
  驱逐与残留清扫）；
  再早的运行时回退到直接文件删除路径。原生 `~deleting-*` 残留目录会被严格清理跳过，
  留给后端下次列举时清扫。
- **传输。** 通过 `connection.rpc.handle` 注册单个 RPC 通道（`/archived-session-delete`），
  与随附的 Timeline 插件用的是同一套接口。挂载、Host/Origin 来源校验、浏览器凭据校验、JSON 信封
  与 `rpcId` 关联都由平台的 Connection 服务负责，插件只保留属于自己的部分：**仅限 owner** 的准入
  判定（`peer.principal.kind === 'owner'`——通道会放行任何在线 Peer，而这个通道会删文件）、
  64 KiB 载荷上限、端点校验，以及把业务失败放进 value 信封，让它显示在提示区而不是变成传输错误。
- **文件操作全部落在 `lib/host-core.js` 的 `node:fs` 上。** 该模块不碰传输层、也不依赖
  平台，因此通道适配层得以保持轻薄可审计，删除规则也能在**无浏览器、无 shell、无 DSH
  进程**的条件下验证（见[开发](../README.zh.md#开发)）。删除路径被限制在 DSH home 之内；符号链接目录只
  计入体积、绝不被遍历；递归删除遇到符号链接时删除的是链接本身，而非它指向的内容。
- **旧回退路径在遗忘实时会话后仍会重新清扫。** 从 DSH `0.3.0` 起，销毁会话本身会再次写盘：
  投影缓存在 `session/disposed` 时会无条件重写检查点，JSONL 持久化提供方也会关闭写入器并做最后一次
  drain。两者都可能把刚删掉的东西重建出来，因此 `reserveDeletion` / 直接文件回退在忘记会话之后
  会重新检查并清扫残留，而不是盲信第一遍。现代原生删除路径不做这一步，可能重新写回的投影缓存
  与其它残留统一交给文件清理；在 alpha.2 上，原生事务也会清理投影缓存记录与定时任务，
  旧运行时遗留的投影缓存、spill 与附件残留由统一文件清理处理。
- **本插件读取的磁盘布局是 JSONL 那种。** 会话目录和日志头仍是血缘回退来源，也是原始日志
  扫描的保守盘点依据。使用非 JSONL 持久化后端的 profile 仍可加载并使用归档列表，但
  `capabilities().delete` 为 false 时会明确拒绝删除会话；附件与溢写清理也会拒绝，
  因为它们的原始日志扫描无法验证仅存在于数据库中的引用。
- **投影缓存通过它所属的 domain 清除，而不是去删那个文件。** 统一文件清理（以及旧删除回退）
  对 `session_projcache` 的处理如下。它是
  **写回式（write-behind）**存储：记录活在 storage domain 的内存表里，`<id>.json` 只是
  它的持久化镜像。只删文件会留下内存记录，于是下一次写回——5 秒检查点、`turn/end`，甚至
  仅仅是第一次冷读——就把文件原样写回来，删除被**悄悄撤销**。因此先调用
  `storageDomain.get('session_projcache').table('sessions').delete(id)`，一次同时清掉
  记录与镜像，之后才清扫残余文件。这与旧路径的索引剪除遵循的是同一条规则：**走活动持有者，
  而不是动文件。** 缓存记录是缓存而非真相，因此 domain 缺失或降级不算错误——旧删除回退
  照常继续、只清理文件；统一清理若无法驱逐该记录则会报告失败项并保留它。
