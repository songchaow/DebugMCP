# Bug: `continue_execution` hangs when re-hitting the same breakpoint

## 症状

Agent 通过 MCP 调用 `continue_execution` 之后，工具调用长时间不返回，最终
以客户端超时告终。典型触发路径：

1. 刚 attach 上一个进程
2. 进程在一个**每帧都会命中**的断点上停住（render loop / 事件循环里的断点）
3. agent 调 `continue_execution`
4. 程序 resume 后几十毫秒内*再次*命中**同一行**的断点
5. MCP 端 `continue_execution` 不返回；日志里反复打印
   `[Attempt N] Waiting for debugger state to change...`，直到超时或 HTTP
   连接关闭才解套

真实现场日志见同目录下 [`log.txt`](./log.txt)（Req#16 polling 70 次约 77 秒
后客户端放弃）。

## 根因

`src/debuggingHandler.ts` 的 `waitForStateChange()` 依赖 `hasStateChanged()`
来判断 debugger 是否进入了新状态，比较的字段是：

- `sessionActive`
- `fileFullPath`
- `currentLine`
- `frameName`
- `frameId`

当 continue 之后进程**在同一行的同一个断点上**再次 pause，这几个字段和
continue 之前完全一样（`frameId` 在相当一部分 DA 上会对"同一帧"复用同一个
ID，即便是新的 stop），`hasStateChanged()` 一直判定"无变化"，于是
`waitForStateChange()` 的轮询一直走到 `timeoutInSeconds`（默认 180s）。

原有的 `hasStateChanged()` 代码里还有这条保护：

```ts
if (beforeState.hasLocationInfo() && !afterState.hasLocationInfo() && afterState.sessionActive) {
    return false;
}
```

这是为了屏蔽"debugger 在 resume → re-pause 中间，`activeStackItem` 短暂
变成 null"造成的抖动。但副作用是：我们**主动放弃**了 running → paused 这
个本可以用来判定"至少发生过一次 pause 循环"的信号。

另外几个合并在一起的副作用放大了影响：

- MCP server 在 263cd0b 之后是 per-request stateless，客户端发的
  `notifications/cancelled` 落到一个**新的** McpServer 实例，抓不到正在跑
  的 `continue_execution` 的 AbortSignal（日志里 Req#19 `cancelled` 没能终
  止 Req#16 这件事与此吻合）
- 最终要等 HTTP socket `close`（`writableFinished=false`）才能打破循环，
  体验上就是"吐出超时错误 + 后续请求全部排队"

## 过往相关修复

| commit | 内容 | 为什么没彻底解决 |
|---|---|---|
| `19d1566` | 加 300ms `stateUpdateDelayMs`，修"读到前一步状态"的竞态 | 这次是重入同一行，不是 stale，延迟再大也读不出差异 |
| `1f6c147` | 细化 `hasStateChanged` 字段对比 | 依赖位置字段，位置一样就无力 |
| `de0d821` | OperationQueue 串行化 DAP 请求 | 解决的是并发 race，这次是单次卡住 |
| `263cd0b` | per-request McpServer | 修的是 close() 误杀，引入了 cancel 不连通的副作用 |
| `338cff4` | AbortSignal 贯穿到 polling | 只有在客户端能把 abort 送到**正确的**实例上才生效；stateless 模式下续上不了 |

## 修复方案

用 **DAP `stopped` event** 作为 re-pause 的权威信号 —— 这是
Debug Adapter Protocol 协议里 debugger → 客户端唯一明确的"已停住"通知，
每次 stop（不管断点、step、异常）都会发一条，且在同一行重入时也会重新
发送。

### 改动

1. **`src/debuggingExecutor.ts`**
   - 构造函数里 `vscode.debug.registerDebugAdapterTrackerFactory('*', ...)`
     注册一个通配 tracker，对每个 debug session 维护一个 `stopped` 事件
     计数器（`onDidSendMessage` 抓 `type === 'event' && event === 'stopped'`）
   - `IDebuggingExecutor` 新增 `getStopEventCount(session?)` —— 返回当前
     session 自启动以来收到的 stopped 事件总数
   - session 终止时清理计数器（`onExit` + `onDidTerminateDebugSession`
     双保险，不同 DA 对 `onExit` 的调用时机不一致）

2. **`src/debuggingHandler.ts`**
   - `handleContinue / handleStepOver / handleStepInto / handleStepOut`
     在发 DAP 命令**之前**快照 `beforeStopCount = executor.getStopEventCount()`
   - `waitForStateChange(beforeState, signal, beforeStopCount)` 每轮优先
     检查 `executor.getStopEventCount() > beforeStopCount`；成立即判定
     re-pause 已发生，立即拿一次 `getCurrentDebugState` 后返回
   - 保留原 `hasStateChanged()` 位置比对作为兜底（有些 DA 在某些路径下
     可能不会稳定发 stopped，或我们错过观测窗口）

### 为什么这个方案可靠

- `stopped` 事件是 DAP 规范里每次 pause 的**强制**通知，所有主流
  adapter（debugpy / vscode-node-debug / lldb-dap / coreclr / java-debug
  / delve …）都发
- tracker 注册在**全局**，早于任何 `startDebugging` 调用，不会漏掉第一次
  stop
- `onDidSendMessage` 是同步回调，计数器更新不会被后续的 `customRequest`
  阻塞
- 对比"同一断点第二次 pause"时：位置字段不变，但 stop count 必然 `+1`

## 验证

- `npm run compile` ✅
- `npm run lint` ✅
- `npm test` 在本仓库需要 X server（`vscode-test` 跑完整 VS Code），本次
  在无图形环境中未执行，需在有 DISPLAY 的机器上跑
- 手工验证建议：写一个每帧命中的断点（例如 Node 的 `setInterval(() => { debugger; }, 16)`
  或 Python 里类似循环），attach → continue，观察 `continue_execution`
  是否能在百毫秒级内返回

## Commit

修复提交：`e648dbf fix: detect re-pause via DAP stopped events to unblock continue_execution`

涉及文件：

- `src/debuggingExecutor.ts`
- `src/debuggingHandler.ts`
