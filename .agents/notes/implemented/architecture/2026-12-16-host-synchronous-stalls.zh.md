# Agent Note：长生命周期资源不继承 Agent 异步上下文与按字节限制的实时工具结果

Status: implemented

[English](<2026-12-16-host-synchronous-stalls.md>) | 中文

## Problem

对运行中 Host 的采样显示主线程被同步工作阻塞，堆内存被大量保留的字符串占据。其中两条保留路径不能由 Session 日志本身解释。第一，技能目录 watcher 在最先保留某个技能根的 Agent 的异步上下文中创建；只要 watcher 存活，Node 的异步上下文帧就会让该 Agent、其 Session 及其日志保持可达，即使 Agent 已结束且 Session 已销毁。第二，为轨迹检查保留的实时工具结果保存了 `apply_patch` 的整文件 `before` 与 `after` 字符串，且没有字节上限，因此包含大量大型编辑的 Session 可能保留数百 MB；该实时副本是这些值的唯一来源，因为 Session 日志只记录渲染后的 `content` 与 `meta`。

## Decision

当可选的 `agents` 服务存在时，技能目录 watcher 通过 `ctx.agents.withoutInitiator` 创建，覆盖 Chokidar 根 watcher 与缺失根的 `fs.watchFile` 祖先 watcher。该包装只清除发起者归因：发现、过滤、失效通知、根替换与 provider 销毁均保持不变，watcher 仍会存活于请求该根的 Agent 销毁之后。今后任何按需创建的长生命周期 watcher 或共享资源都必须在发起 Agent 的异步上下文之外启动，使其生命周期不会钉住发起者。

`SessionToolResults` 在数量限制之外增加按字节限制。每个保存的结果在插入时记录其 UTF-8 JSON 大小；`maxBytesPerSession` 默认 8 MiB，`maxBytesTotal` 默认 48 MiB，两者都校验为正安全整数。超过任一上限时，按每个 Session 与全局插入顺序淘汰最旧结果，直到两个上限都满足；单个结果超过 Session 上限时不保留，检查时报告不可用。提交待定 PTC 结果时将其重新映射到事件序号而不改变已测大小。Session 卸载与服务销毁会释放其计数字节并通知关注者。值绝不会从 Session 日志重新读取，因为日志不包含 `before`/`after`；持久化它们会改变 Session 格式。

## Alternatives considered

**在插件激活时创建 watcher。** 被拒绝，因为技能根按工作目录按需发现；急切监听所有根会持有进程从不使用的路径，并且仍需在 Session 期间新增根。

**提高 worker 或读取阈值而不是修复保留问题。** 被拒绝，因为阈值变化只限制单次同步运行，不能限制 watcher 或实时 Session 生命周期内保留的内存。

**从持久化日志重新读取工具结果值。** 被拒绝，因为 `tools/result` 只保存渲染内容与元数据，不保存结构化 `before`/`after` 字段。将其加入日志会改变持久化格式，并需要超出本次变更的格式版本决策。

**仅按数量限制实时结果。** 被拒绝，因为单个 `apply_patch` 结果就可能包含数 MB；保留一千个结果可能超出字节上限几个数量级。

## Consequences

watcher 在 Agent 销毁后保持行为，并在 provider 销毁时关闭，而已结束的 Agent 及其 Session 可被垃圾回收。实时轨迹检查在字节上限内仍可用于近期结果，包括单个大型编辑；较旧或过大的值报告不可用，而渲染内容仍可从日志获得。字节测量在插入时为每个保存结果增加一次序列化，淘汰也会比仅按数量限制更早移除最旧的实时检查值。
