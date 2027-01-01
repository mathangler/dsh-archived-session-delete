# TODO

## 后续候选（0.8.8 及以后）

- **声明 `engines.dsh` 与最低支持版本**：0.8.7 仍保留旧运行时回退，未声明
  `engines.dsh`；等确认旧版用户已迁移后，再评估只支持 `0.4.1-alpha.2+`、声明版本范围并移除
  `reserveDeletion`/直接文件回退代码。
- **与原生删除进一步合流**：0.8.7 只收敛了广播、清理代次与删除能力位；归档页仍保留插件的
  行内确认与 RPC。若后续 DSH 提供可在设置页复用的原生删除确认或归档页契约，再评估替换
  现有交互。
- **GitHub Actions CI**：工作流已备好（Node 24，ubuntu + windows），但 0.8.4 的发布 token 缺少
  `workflow` 权限；执行 `gh auth refresh -h github.com -s workflow` 后提交
  `.github/workflows/check.yml`。
- **DSH 宿主写句柄残留（上游根因）**：0.8.6 已在插件侧兜底关闭本进程的空闲残留 writer，并在
  `delete-failed` 提示中显示宿主原始错误；但宿主仍可能在某些生命周期转换（如
  `session/create` 后附加工作区失败）留下与 live 记录脱节的写句柄。若能稳定复现具体触发路径，
  应整理步骤反馈给 DSH 上游。
- **live 会话事件图**：增量扫描或基于可靠 revision 的缓存；被引用 spill 文件也可复用
  worker 池并行读取。
- **客户端大列表**：隐藏标签页避免重渲染、行级 memo、收窄 session store 订阅（先观察
  0.8.4/0.8.5 分页与取消上线后的真实大列表表现再决定）。
- **host-core 分模块**：将 ~3000 行的 host-core 拆为会话/清理/文件安全模块（0.8.5 已拆出共享
  提示 Hook、测试 helper 与发布脚本，未动 Host 分模块）。
- **其余浏览器诊断脚本**：`orphan-path-check`、`boot-check`、`nav-check`、`nav-dup-check`、
  `sidebar-check`、`metadata-check`、`browser-diag` 仍各自保留 CDP 启动代码，可迁移到
  `tools/lib/browser-check.mjs`。
- **交互细节**：提示关闭后的焦点回填（不引起滚动）、成功提示时长自适应、搜索快捷键、
  窄屏断点、清理明细的单项操作。

## 后续评估：清理请求图片派生缓存

- 目标目录：`<dshHome>/cache/attachments/request-images/`。
- 现状：本次「文件清理」**不包含**该目录。它由模型请求时对附件做缩放/转码生成，可以重建；
  文件名是「附件描述 + 目标尺寸/策略」的变体哈希，没有逐会话归属清单，也没有 TTL。
- 后续若加入清理，只能评估清空整个派生缓存目录，并需要：
  - 在扫描/删除前要求没有运行中的 agent，避免与正在进行的图片请求竞争；
  - 显示可释放的条数与字节数，清理后其他会话的图片请求会重新生成缓存；
  - 评估并发请求在清空瞬间重算或瞬时失败的风险，再决定是否提供独立操作。

其他本次明确不纳入的项目：`dsh-subprocess-*` 子进程输出日志、Office Kit 输出文件、
其他插件状态与会话工作目录里的用户文件。
