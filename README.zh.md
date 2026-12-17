# dsh-archived-session-delete

[English](README.md) | 中文

一个 [DeepSeek Harness](https://github.com/deepseek-ai) 的 Web 设置面板插件：
在**归档管理**页面为每行增加永久**删除**按钮，并可扫描、删除**孤儿会话**。

DSH 本身没有删除会话的能力——归档只是把会话隐藏起来，GUI 里唯一的「删除」删的是
*工作区注册*，且会保留所有会话日志。

> **删除是永久的。** 不进回收站，无法撤销，也没有演练模式。

## 环境要求

- DSH `0.2.2-rc.3`（另已验证 `0.2.1-rc.2` 与 `0.1.7-alpha.1`）
- Node.js `>=20`
- `web` profile（本插件包含浏览器端）
- **Windows、macOS 或 Linux** —— 不需要 PowerShell/`pwsh`，也不需要 POSIX shell
  （见[平台支持](#平台支持)）

已验证：DSH `0.2.2-rc.3`、pnpm `12.4.1`。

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

只要有子会话，确认行就会写明「另删 N 个子会话」，成功提示里也会重复这个数字。

**子会话不会被单独列出。** 一个会话是「根」当且仅当：它不是子会话，或者它的父会话
已经不存在——而「是否存在」由父会话的**目录**判定，不是由它的日志能否读取判定。因此活
会话的子会话永远不会被列出；而父会话已被删除的子会话本身会成为根，并标注为**子会话
（主会话已不存在）**。列表只显示根；子会话随父会话一起删除。

**孤儿会话**是磁盘上无工作区归属、无归档条目、**且自立成根**的会话目录。在 `0.3.0`
之前，前两个条件就是全部定义，于是它匹配了家里**每一个**子会话——因为子会话从不被
工作区记账，也从不被归档——所以列表里全是活会话的子会话，删除它们会破坏那些会话。
现在扫描会报告它扣留了多少个子会话。

父子关系取自每个会话日志开头那条头部记录里的 `origin` 与 `parentSession`。只有标记为
`origin: 'subagent'` 的记录才会继续上溯，这是平台自己的族谱规则：普通的 fork 即使保留
了 `parentSession`，也是独立会话，绝不随被 fork 的会话一起删除。

如果完全读不到父子关系，扫描会**明确拒绝**而不是猜测——在这种破坏性列表上，「未知」
绝不能被降级成「一切都是根」。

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
  `workspaceRegistry.unarchiveSession` 与 `Workspace.detachSession` 完成剪除。
- **删除的几次写入有固定顺序**，而且这个顺序是必需的：
  1. 解除工作区归属 → 2. 广播 `api-session/removed` → 3. 清除归档条目 → 4. 删除磁盘数据。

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
- **血缘读取改为并发。** 每个会话一条头记录意味着一次 readdir 加一次小的流式（zstd）
  读取，而孤儿扫描与 `inspect` 都需要全部读一遍。现在它们在一个有界工作池
  （`SCAN_CONCURRENCY`）里跑，孤儿扫描还会把体积统计与血缘读取并行；在 131 个会话上
  实测，`inspect` 从约 210ms 降到约 55ms，`orphans()` 从约 255ms 降到约 70ms。
  父子索引也改为每次读到血缘时建一次，而不是每次 `descendantsOf` 调用都重建。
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
- **本插件读取的磁盘布局是 JSONL 那种。** 会话目录与日志头是血缘关系的权威来源；如果某个 profile
  换成数据库持久化提供方，归档列表仍然可用，但孤儿扫描将没有可枚举的对象。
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
在检出目录里执行 `npm run check` 会跑 host-core 与 HTTP 路由两组检查。

本地开发时改用 `file:` 安装；它是链接，改动无需重装即可生效。`file:` 与 `github:`
两种 spec 会互相替换，验证发布前记得切回 `github:`。

## 许可

MIT——见 [LICENSE](LICENSE)。
