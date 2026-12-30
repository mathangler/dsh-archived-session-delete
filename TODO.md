# TODO

## 0.8.5 候选（0.8.4 已确认暂缓）

- **GitHub Actions CI**：工作流已备好（Node 24，ubuntu + windows），但 0.8.4 的发布 token 缺少
  `workflow` 权限；执行 `gh auth refresh -h github.com -s workflow` 后提交
  `.github/workflows/check.yml`。
- **失败原因结构化与本地化**：宿主为可预期的拒绝返回稳定错误码，客户端映射为
  中英文原因，未知错误保留原始文本。
- **取消与超时**：只读的 `orphans`、`cleanupScan` 接入 `AbortSignal`；`cleanupDelete`
  必须完整执行或明确报告部分失败，不中途取消。
- **引用缓存容量上限**：`attachmentLogCache` 与 `spillReferenceCache` 目前无条目/字节
  上限；按上限与近似 LRU 控制常驻内存，并覆盖提前返回路径。
- **live 会话事件图**：增量扫描或基于可靠 revision 的缓存；被引用 spill 文件也可复用
  worker 池并行读取。
- **客户端大列表**：隐藏标签页避免重渲染、行级 memo、收窄 session store 订阅（先观察
  0.8.4 分页后的实际收益再决定）。
- **结构整理**：两个 section 共享提示计时逻辑、`humanSize` 去重、host-core 分模块、
  浏览器测试 helper 抽取、发布校验/integrity 脚本、README 拆分。
- **交互细节**：提示关闭后的焦点回填（不引起滚动）、成功提示时长自适应、搜索清除按钮/
  匹配计数/快捷键、窄屏断点、清理明细的单项操作。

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
