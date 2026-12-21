# PocketLab 1.0 P2A 本地引擎

## 构建与检查

使用 Node 24.24.0。先在独立检出的 `zai-org/ZCode` 固定版本 `82a618d43999f50b22115cfba5d602ec2c6b9e8b` 中用 pnpm 10.33.2 执行 `pnpm install --frozen-lockfile --ignore-scripts --filter @zcode/bootstrap... --filter @zcode/cli...`。已装好依赖的只读参考仓可以直接使用。把 `ZCODE_SOURCE_DIR` 指向其根目录。

```sh
npm ci --ignore-scripts
(cd engine && npm ci --ignore-scripts)
node scripts/build-zcode-core.mjs
npm test
node --test engine/test/*.test.mjs
(cd Device && node test-shell.mjs)
git diff --check
```

构建入口只在 esbuild 内存中适配上游。iOS 关闭桌面插件、内嵌搜索二进制和动态工作流的 TypeScript 编译，保留官方 Agent、协议投影、模型、权限、存储、Skills、MCP 和子代理。图审计检查实际输入、外部模块和原生加载。桌面选项、命令说明和多语言数据仍可能提及不可用功能。

- `engine/zcode/zcode-core.cjs` 自带 Brotli 压缩的 CommonJS 源码。解压后由 Node 加载，不包含宿主机字节码。明文源码、esbuild 输入图和上游许可在 `build/zcode/`。
- 打包时设 `POCKETLAB_PNPM_DIR` 为 pnpm 11.25.0 包目录，或使用 Node 安装旁的同版本包。先按 [构建工作流](.github/workflows/build-ipa.yml) 准备 NodeMobile、libgit2 和许可证，再执行 `bash scripts/build-engine.sh --installed`。CI 在隔离目录复测装配后的 JS。来自 imsai-sh/fish-pocket 的运行时和命令层沿用 [原许可和附加说明](native/LICENSE-MIT)。
- P2A 测试使用临时工作区和随机测试凭据。模型与远程 MCP 用本地协议响应，stdio 运行真实 JS Worker。凭据生命周期用注入的 Git 驱动验证，存在宿主插件时额外检查真实仓库初始化和状态。

## HTTP 约定

所有路径都以 `/v1` 开头。仅监督者监听回环并校验 Host 和 Bearer。请求按独立 MessagePort 传入 Worker，按消费进度读取与确认分块。普通请求体是 JSON。客户端通过 `Accept: text/event-stream` 或 `Accept: application/x-ndjson` 订阅回合事件。文件上传可直接发二进制流。

| 路由 | 请求及行为 |
|---|---|
| `GET/POST /workspaces`、`GET/PATCH/DELETE /workspaces/:id` | 创建可传 `{id,name,files}`。文件映射的值为文本。工作区位于 `/home/dsh/workspaces/:id`，元数据位于 `.pocketlab/pocketlab.sqlite`。 |
| `POST /workspaces/migrate-legacy` | 接受旧项目库 `{projects,active,options,skills}` 或空请求。空请求使用 Swift 启动时从 Library 复制的旧项目库，桌面也可使用 HOME 下的同名 JSON。一次成功后重复调用返回原结果。保留原件。 |
| `/workspaces/:id/fs/:op` | GET list、stat、read 使用 `?path=`，支持 HEAD 和单个字节 Range。PUT write 使用 `?path=` 和二进制正文，或 JSON `{path,content,createParents}`。POST mkdir、move、delete 分别接受 `{path}`、`{from,to}`、`{path,recursive}`。写入在同目录同步临时文件并替换。 |
| `GET/POST /terminal/sessions` | 创建传 `{projectId,cwd,env}`，cwd 相对工作区。POST `/:sid/run` 传 `{command}`，POST `/:sid/cancel` 取消，DELETE `/:sid` 关闭。输出在命令结束时返回。Swift 提供 0600 密钥文件时，官方凭据模块将目录和变量加密保存到 SQLite，否则仅驻留内存。 |
| `POST /workspaces/:id/git/run` | 接受 `{args,stdin,credentials}`。临时 HTTPS 凭据仅放在 `credentials` 对象的 username、password 字段，必须提供合法 HTTPS origin，带临时凭据的请求禁用重定向。禁止把凭据拼进 URL。iOS 使用静态 dsh_git。 |
| `GET/POST /agent/sessions` | 按 projectId 列举或以 `{projectId,profile,servers,mode}` 创建。默认 build。profile 使用 baseURL、modelId、可选 apiFormat 和 apiKey。未配置模型可浏览会话，提交任务返回 409。模型凭据不随恢复自动重放。 |
| `/agent/sessions/:sid` | GET 已打开的会话记录和待审批请求，DELETE 软删除。POST `/resume` 可重新传 profile 和 servers。POST `/turn` 传 `{prompt}`。收到 permission.request 后另发 POST `/permission`，传 `{requestId,decision}`，决定为 allow 或 deny。POST `/cancel` 中断，GET `/subagents` 查询子代理。 |
| `GET /agent/skills?projectId=…`、`GET/POST /agent/mcp` | MCP 查询传 sid，操作传 `{sid,name,action}`，action 为 connect 或 disconnect。创建时 servers 按名称映射至 `{type,url}` 或 `{type:"stdio",command:"node",args:["server.cjs"]}`。 |
| `POST /workspaces/:id/snapshots`、`POST /previews` | 预览传 `{projectId,entry,snapshotId}`，也可用 `mode:"frozen"` 就地冻结。GET 返回的 url 及其相对资源，DELETE `/previews/:previewId` 关闭。 |
| `POST /exports` | 传 `{projectId,format,snapshotId,entry}`，返回虚拟 path。html 内嵌直接引用的本地脚本、样式与媒体。嵌套 CSS URL、模块依赖和动态请求不重写，需要完整文件树时使用 zip。 |
| `GET/POST /miniapps` | POST 传 `{projectId,name,entry,snapshotId}`，冻结后原子更新清单。GET、DELETE `/miniapps/:id` 查询或删除。POST `/miniapps/:id/publish` 发布新版本。 |

工作区文件接口逐层拒绝链接和越界路径。ShellPool 以工作区作为唯一磁盘挂载，系统目录为内存视图。Git 路径和 Node 子进程继承工作区限制。Node 子 Worker 和 JS MCP 运行可信项目代码，共享应用的 DshRoot，并无独立的逐项目系统沙箱。128 MiB 子 Worker 上限每 200 ms 采样堆与外部内存，最多同时运行 4 个受管子 Worker（含同步助手），受限子进程不能自行创建裸线程，瞬时分配可能超过阈值。256 MiB 的桌面 V8 测试不能代替真机内存测量。五栏 WebUI 当前仍使用旧桥。
