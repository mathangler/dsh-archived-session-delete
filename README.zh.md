# dsh-archived-session-delete

[English](README.md) | 中文

一个 [DeepSeek Harness](https://github.com/deepseek-ai) 的 Web 设置面板与侧栏插件：
在**归档管理**页面为每行增加永久**删除**按钮，可扫描、删除**孤儿会话**，并提供独立的
**文件清理**视图，扫描并删除无主临时文件、无主投影缓存、无引用附件和过期附件暂存文件。

DSH 本身没有删除会话的能力——归档只是把会话隐藏起来，GUI 里唯一的「删除」删的是
*工作区注册*，且会保留所有会话日志。

> **删除是永久的。** 不进回收站，无法撤销，也没有演练模式。

## 环境要求

- DSH `0.3.0-rc.3`（另已验证 `0.3.0-rc.2`、`0.2.2-rc.3` 等早期版本）
- Node.js `>=20`
- `web` profile（本插件包含浏览器端）
- **Windows、macOS 或 Linux** —— 不需要 PowerShell/`pwsh`，也不需要 POSIX shell
  （见[平台支持](#平台支持)）

已验证：DSH `0.3.0-rc.3`、pnpm `12.4.1`。

## 安装

```sh
dsh plugin --profile web add github:mathangler/dsh-archived-session-delete
```

重启 Profile，然后打开 **设置 → 归档管理**。

`dsh plugin` 会把参数转发给 profile 目录下的 pnpm；声明了 `dsh.bundle.patch`
的依赖会被 DSH 自动并入 `dsh.profile.bundles`，无需手动改配置。

## 更新

```sh
dsh plugin --profile web update dsh-archived-session-delete
```

`update` 会重新解析 `github:` spec 并取到最新 commit
（实测：`5465cd8` → `62c56c1` → `4e3db86`，再次执行返回 "Already up to date"）。
之后重启 Profile。

若某次 `update` 看起来没生效——比如重新打标签或强推过——可退回重装：

```sh
dsh plugin --profile web remove dsh-archived-session-delete
dsh plugin --profile web add github:mathangler/dsh-archived-session-delete
```

## 卸载

```sh
dsh plugin --profile web remove dsh-archived-session-delete
```

重启 Profile。移除该行会一并移除它的路由与设置页，composition 的其它部分不受影响。
**已删除的会话不会因此恢复。**

## 使用

这个页面有两个入口：**设置**里的「归档管理」分组，以及**左侧栏面板列表**里的一个
入口（与设置页导航相同的归档图标）。两处都注册为 `order: 40`，排在「技能」（25/30）之后、
「用量统计」（40/100）之前。两者打开的是同一个页面；
侧栏入口把它在主区域渲染成完整一页，带自己的标题和一行说明。侧栏入口不带数字徽标、
也不会自动扫描；每次从侧栏进入都是全新页面。

每行提供**取消归档**与**删除**。删除会**在行内**先要求确认：确认与取消按钮占据与
被替换按钮**相同的两个定宽槽位**，所以两次点击之间指针目标不会移动。行只会在宿主
确认之后才移除；若失败，它**原地不动**并回到初始按钮。

结果统一显示在**固定在面板底部的提示区**，一次只有一条：成功与扫描结果 3 秒后自动
消失并提供关闭按钮，失败则常驻，直到你关闭它或被下一条提示替换。提示区是 section 的
**最后一个子元素**，因此它是在所有行之后追加高度，而不是把某一行往下顶——
**报告结果永远不会移动任何一行**。该区域是 `aria-live`。

列表下方是**孤儿会话**，用分隔线区隔，并提供**扫描**按钮（扫描会遍历所有会话目录，
因此按需触发而非自动执行），其结果也在同一个提示区里报告。

### 一次删除会移除什么

删除一个会话时，会连同**它下面的所有子 agent 会话**一起删除。子树中的每个会话，均与
`clean-dsh-sessions` skill 对齐：

| 目标 | 位置 |
|---|---|
| 会话数据目录 | `<dshHome>/sessions/<project-dir>/<id>/` |
| 缓存记录 | `<dshHome>/storages/session_projcache/sessions/<id>.json*` |
| 索引条目 | `global.archivedSessionIds`、`tables.workspaces[*].sessionIds` |
| 内存中的 store 条目 | 宿主内存里的会话 store，移除后刷新页面不再列出它 |

只要有关联会话，确认行就会写明「另删 N 个关联会话」，成功提示里也会重复这个数字。

**子会话与侧边对话不会被单独列出。** 一个会话是「根」当且仅当：它的 `origin` 既不是
`subagent` 也不是 `side`，或者它的父会话已经不存在——而「是否存在」由父会话的**目录**
判定，不是由它的日志能否读取判定。因此活会话的关联子会话永远不会被列出；而父会话已被
删除的 subagent 子会话本身会成为根，并标注为**子会话（主会话已不存在）**。列表只显示
根；归属的关联会话随父会话一起删除。

**孤儿会话**是磁盘上无工作区归属、无归档条目、**且自立成根**的会话目录。在 `0.3.0`
之前，前两个条件就是全部定义，于是它匹配了家里**每一个**子会话——因为子会话从不被
工作区记账，也从不被归档——所以列表里全是活会话的子会话，删除它们会破坏那些会话。
现在扫描会报告它扣留了多少个子会话。

父子关系取自每个会话日志开头那条头部记录里的 `origin` 与 `parentSession`。只有标记为
`origin: 'subagent'` 或 `origin: 'side'` 的记录才会继续上溯，与 DSH 原生删除集合规则一致：
普通的 fork 或 `rewind` 子会话即使保留了 `parentSession`，也是独立会话，绝不随来源会话
一起删除。

如果完全读不到父子关系，扫描会**明确拒绝**而不是猜测——在这种破坏性列表上，「未知」
绝不能被降级成「一切都是根」。单个会话也遵守同一原则：日志/头部无法读取的子会话会被
扣留（计入 `withheld`），不会升级为根孤儿。自定义会话 id 会按 DSH 的 `~XXXX` 段编码
还原（例如 `team:alpha` 实际目录是 `team~003Aalpha`）；遇到无法解码的目录名时，
破坏性的文件清理会保守拒绝。

### 文件清理（独立于会话删除）

页面顶部的分段切换提供**「会话清理 / 文件清理」**两栏，设置页与左侧栏共用同一个切换，
默认仍是原来的会话清理。**删除会话的逻辑与界面保持完全不变**；清理残留文件只在这个
显式流程里进行，不会在删除会话时自动执行。

「文件清理」有四个类别卡片，每类必须单独点击**扫描**预览，显示条数、总大小并可展开
明细；用复选框选择要清理的类别，点击**删除所选**并二次确认后才会永久删除。宿主在
删除时会**重新计算候选**，不会信任先前的预览；完成后自动重新扫描并显示结果提示。
成功提示约 3 秒后自动消失并始终提供关闭按钮，失败或部分失败提示会保留到关闭或被
替换（与会话清理提示一致）；鼠标悬停或键盘聚焦时计时暂停。失败项保留并列出原因。

底部操作区使用固定布局：确认提示位于固定预留高度（两行）的消息行，危险操作按钮与取消按钮
各占固定宽度槽位，因此从「删除所选」到「确认删除所选」、取消后再确认，按钮的位置与
尺寸都不变——窄窗口或英文换行时也一样。切换「会话清理 / 文件清理」不会卸载另一视图，
扫描结果、勾选与进行中的操作都会保留；重新扫描某个类别会解除确认并清除该类的旧勾选。
结果提示渲染在操作区之后并粘性停靠底部，出现时不会顶动卡片或按钮。

| 类别 | 候选条件 | 说明 |
|---|---|---|
| 无主溢写临时文件 | 仅当前宿主 live `spillStore` 服务暴露的溢写根目录下的 `session-<sha256(会话 id) 前 12 位>/`，且不匹配任何现存会话目录或当前 live session | 共享系统临时目录中的 `dsh-spill-*` 没有 home/进程归属标记，无法证明归属的目录不删除（交给 DSH 自己的启动清扫），避免误删另一个 DSH home 的活跃会话临时文件；不删除根目录本身；不设年龄门槛 |
| 无主投影缓存 | `storages/session_projcache/sessions/<id>.json*`，且 id 已无对应现存会话 | 通过 `storageDomain` 驱逐内存记录后再删文件；仍存在的会话不受影响 |
| 无引用附件 | `attachments/v1/` 的 `objects/`、`file-objects/`、`files/` 中，不被任何现存会话日志（或可读到的 live 会话状态）引用，且最后修改超过 24 小时的对象 | 有运行中的 agent 时禁止扫描/删除；任一现存会话日志不可读、无法解析、含超过 3200 万字符的无换行单行，或属于本扫描无法读取的非 JSONL 持久化后端时保守拒绝并报错；删除时重新验证引用与 24 小时条件 |
| 过期附件暂存文件 | `attachments/v1/tmp/` 中最后修改超过 24 小时的残留文件 | 正常上传结束后暂存会自行清理，此类别通常为空 |

扫描「无引用附件」需要解压并校验全部未缓存的现存会话日志。实现使用有界 worker 线程池
并行扫描（最多 8 个，按日志大小优先调度；线程不可用时退回进程内顺序扫描），未变化的
日志在本次宿主进程内按 `size/mtime/ctime/inode` 缓存，新增或修改的日志会重新扫描，
无法读取或解析的日志不会被缓存。首次冷扫描仍可能是秒级，但重复扫描通常只需几百毫秒；
运行中的 agent 检测与可读到的 live 会话状态都只覆盖当前 DSH 宿主进程，请勿在同一个
DSH home 同时运行多个宿主时执行附件清理。

**不纳入本次清理：** 请求图片派生缓存 `cache/attachments/request-images/`（已记入
[TODO.md](TODO.md) 供后续评估）、`dsh-subprocess-*` 子进程输出日志、Office Kit 输出文件、
其他插件状态和工作目录里的用户文件。孤儿会话目录仍由「会话清理」的孤儿扫描处理。

**跨平台：** 清理逻辑只使用 Node 的 `node:path`、`node:os` 与
`node:fs/promises`，不调用 PowerShell、bash 或任何平台命令。溢写清理只考虑当前宿主
live `spillStore` 服务暴露的根目录；Windows 只读属性/占用、POSIX 权限不足等都会作为
失败项报告，不影响其他候选项的清理。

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
- **删除的几次写入有固定顺序**，而且这个顺序是必需的。现代运行时先通过原生删除历史
  （live 会话先关闭写句柄并驱逐缓存），成功后才剪除索引；索引剪除内部仍依次为
  1. 解除工作区归属 → 2. 广播 `api-session/removed` → 3. 清除归档条目（以及 pinned 条目）。
  旧运行时则先删文件再执行同样的索引剪除。任一路径只要在历史删除前失败，都不会修改索引，
  以便重试。

  有两个不同的陷阱决定了这个顺序。分组列表的显示条件是「属于某工作区 **且** 未归档」，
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
- **删除优先使用 `workspaceRegistry.deleteSession`（DSH 0.4.0-alpha.2+）。** 原生注册表
  负责收集完整的 subagent + 侧边对话族谱、派发 `workspace/session-stop` 释放 live 持有者、
  获取全部成员的写锁、先删后代再删根会话的历史，并清理 header 索引/工作区/归档/pin 状态，
  最后发出 `workspace/session-deleted`。插件保留运行中拒绝策略，继续驱逐投影缓存，并为
  每个确认删除的成员广播一次 `api-session/removed`。插件监听 `workspace/session-deleted`，
  因此其它调用方发起的删除和部分失败中已消失的成员也会被清理缓存并更新列表。若 live 根
  会话的写句柄阻塞注册表，插件会请出该内存条目并短暂重试；遇到
  `WorkspaceUnknownSessionError` 时保留原有的幂等清理陈旧索引行为。在 alpha.1 或更早、
  没有 `deleteSession` 的运行时，回退到逐目标的 `SessionPersistence.reserveDeletion`
  路径（跨进程锁、原生残留处理、live 写句柄释放后重试）；再早的运行时回退到直接文件
  删除路径。原生 `~deleting-*` 残留目录会被严格清理跳过，留给后端下次列举时清扫。
- **传输。** 通过 `connection.rpc.handle` 注册单个 RPC 通道（`/archived-session-delete`），
  与随附的 Timeline 插件用的是同一套接口。挂载、Host/Origin 来源校验、浏览器凭据校验、JSON 信封
  与 `rpcId` 关联都由平台的 Connection 服务负责，插件只保留属于自己的部分：**仅限 owner** 的准入
  判定（`peer.principal.kind === 'owner'`——通道会放行任何在线 Peer，而这个通道会删文件）、
  64 KiB 载荷上限、端点校验，以及把业务失败放进 value 信封，让它显示在提示区而不是变成传输错误。
- **文件操作全部落在 `lib/host-core.js` 的 `node:fs` 上。** 该模块不碰传输层、也不依赖
  平台，因此通道适配层得以保持轻薄可审计，删除规则也能在**无浏览器、无 shell、无 DSH
  进程**的条件下验证（见[开发](#开发)）。删除路径被限制在 DSH home 之内；符号链接目录只
  计入体积、绝不被遍历；递归删除遇到符号链接时删除的是链接本身，而非它指向的内容。
- **已被遗忘的实时会话会被再清扫一次。** 从 DSH `0.3.0` 起，销毁会话本身会再次写盘：
  投影缓存在 `session/disposed` 时会无条件重写检查点，JSONL 持久化提供方也会关闭写入器并做最后一次
  drain。两者都可能把刚删掉的东西重建出来，因此删除在忘记会话之后会重新检查并清扫残留，而不是盲信第一遍。
  不在实时表中的会话不会触发这一步。
- **本插件读取的磁盘布局是 JSONL 那种。** 会话目录和日志头仍是血缘回退来源，也是原始日志
  扫描的保守盘点依据。使用非 JSONL 持久化后端的 profile 仍可加载并使用归档列表，但
  `capabilities().delete` 为 false 时会明确拒绝删除会话；附件清理也会拒绝，因为它的原始日志
  扫描无法验证仅存在于数据库中的引用。
- **投影缓存通过它所属的 domain 清除，而不是去删那个文件。** `session_projcache` 是
  **写回式（write-behind）**存储：记录活在 storage domain 的内存表里，`<id>.json` 只是
  它的持久化镜像。只删文件会留下内存记录，于是下一次写回——5 秒检查点、`turn/end`，甚至
  仅仅是第一次冷读——就把文件原样写回来，删除被**悄悄撤销**。现在改为调用
  `storageDomain.get('session_projcache').table('sessions').delete(id)`，一次同时清掉
  记录与镜像，之后才清扫残余文件。这与索引剪除遵循的是同一条规则：**走活动持有者，
  而不是动文件。** 缓存记录是缓存而非真相，因此 domain 缺失或降级不算错误——删除照常
  继续，只是改为清理文件。

## 已知限制

- **设计上就是永久的**：无撤销、无回收站、无演练。
- **孤儿检测是按需的**，不是后台扫描。
- **活会话是通过平台内部接口请出内存的。** UI 的会话列表是
  `sessionQuery.listSessions()`，它把**宿主内存中的会话 store 与磁盘结果合并**，所以在本
  进程里被激活过的会话，文件删掉后仍会被列出——而且因为归档与工作区条目刚被清除，它会掉
  进「未分组」。过去只有重启能清掉它。自 `0.3.2` 起，删除会请 store 忘记该条目：用的是
  store 自己记录上挂着的 detach 闭包，也就是平台在 agent 所属 fiber 卸载时执行的同一套
  卸载——移除条目、清掉弱引用挂载、派发 `session/disposed`，让其它子系统顺带释放缓存。

  这些成员（`SessionStore.store`、`entry.detach`）属于**内部实现**而非文档化的服务方法，
  所以每处访问都是可选的，每种拒绝都会作为数据上报。**正在运行**的会话不会被忘记（
  `append` 与 `flush` 需要一个存活的条目）；若将来版本改掉了这些成员的名字，删除会退回旧
  行为而不会抛错。响应里仍然带 `live` 字段，所以真需要重启时，成功提示会照实说明。

  **删除本身始终是完整的**——数据、缓存记录与所有索引条目都已移除，只有内存里的列表可能
  滞后。

## 开发

`tools/` 存放验证脚本，且**不随包发布**——见 [tools/README.md](tools/README.md)。
在检出目录里执行 `npm run check` 会跑客户端静态/词典、host-core 与 RPC 路由三组检查。

本地开发时改用 `file:` 安装；它是链接，改动无需重装即可生效。`file:` 与 `github:`
两种 spec 会互相替换，验证发布前记得切回 `github:`。

## 许可

MIT——见 [LICENSE](LICENSE)。
