# PocketLab 1.0 P2B 原生桥

构建继续使用 [P2A 的装配流程](P2A.md)。执行 `node scripts/sync-webui.mjs` 生成 iOS 专用页面，接着在 `ios/` 下用 XcodeGen 生成工程。Runtime 和 SDK 是两个独立文件夹资源。MiniApps 和通用 JSON 适配自 [Fish Pocket](https://github.com/imsai-sh/fish-pocket)，许可及附加说明见 [native/LICENSE-MIT](native/LICENSE-MIT)，Runtime 各文件保留第三方许可。

## 消息

只有包内 WebUI/studio.html 主框架可以发送消息。使用 `window.webkit.messageHandlers.<通道>.postMessage({op,...})`。多条流使用不同的 `requestId`。

| 通道 | 操作与数据 |
|---|---|
| studio | `loadWorkspace` 读取索引，`storeWorkspace` 接收 `projectId,meta`。另有 `workspaces.create/get/update/list/delete`。迁移由启动流程完成。 |
| studio | `loadProfile` 只返回元数据。用 `storeProfile` 的 `action` 选择 save、select 或 delete。用 `ask` 传 taskId、requestId、attempt、body、stream 和 profileId 或本次输入的 address 与 key。HTTP 必须附上完全一致的 confirmedHTTP。 |
| studio | `previewOpen` 接收 projectId、entry、mode、snapshotId，或 miniappId。开发服务器需同时传 mode=dev 和 devPort。用 `previewLayout` 传 rect 与 hidden，另有 `previewHide/previewClose`。`saveCopy` 接收 projectId、format、stem、可选 entry 和 snapshotId。 |
| terminal | `list/create/run/cancel/close`。create 接收 projectId、相对 cwd 和 env。run 接收 sid、requestId、command。直连 Node 和 pnpm 可实时输出，独立的简单只读命令可逐条输出。含管道或状态依赖的脚本保留解释器的整段语义，结束后交付结果。 |
| engine | `fs.list/stat/read/write/mkdir/move/delete`。read 可传 range 和 stream。write 首块传 projectId、path、dataB64、createParents 和 final=false，后续用返回的 uploadId、offset，最后一块 final=true，或用 abort=true 丢弃。单块上限 1 MiB，完整上传沿用引擎 64 MiB 限额。 |
| engine | `git.run` 接收 projectId、args、stdin 和单次 credentials。`snapshots.create` 接收 projectId。MiniApps 提供 `miniapps.list/get/create/publish/delete`。 |
| engine | `agent.list/create/get/delete/resume/turn/permission/cancel/subagents/skills/mcp`。创建或恢复用 projectId、profileId、mode 和可选 servers。turn 的 format 可选 text/event-stream 或 application/x-ndjson。permission 传 sid、引擎事件中的 requestId 及 allow 或 deny。 |

模型网关通过 `PocketLabTransport.receive` 推送 Base64 数据。agent、terminal、fs 流使用同一入口的 channel、requestId 和 event 字段。模型的 400、406、415、422 仅允许在无输出时由页面降级一次。

## 引擎边界与验收

- 现有 HTTP 路由不变。监督者只发布一次端口证明。ZCode 的模型请求通过进程内匿名 socket 对传输，由 Swift 按当前回合授权发起。Core 的内部地址使用保留的 .invalid 域名，由 Worker 在网络请求前拦截。原始密钥不传给 Core。
- 开发端口来自受管 Node 任务的实际回环监听事件。引擎在创建预览及每次主导航的 HEAD 请求中核验项目、任务和端口。Worker 退出或任务取消撤销登记。
- 发布使用引擎冻结目录与版本清单。MiniApps 可访问本应用的 JSON 数据。后台脚本的生命周期限于页面，关闭页面后停止。
- 本机验证用 `npm test`、`node --test engine/test/*.test.mjs`、`(cd Device && node test-shell.mjs)` 和 `git diff --check`。Swift 宿主测试使用模拟钥匙串和本地 URLProtocol。iOS SDK 链接、设备钥匙串、内存压力、原生选择器、WebKit 隔离和完整 NodeMobile 通道需单独在设备上验证。

