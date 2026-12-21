# PocketLab 1.0 · P2A

新工程入口为 [ios/project.yml](ios/project.yml)。[构建工作流](.github/workflows/build-ipa.yml) 在 macos-26 上生成 `PocketLab-1.0.0-unsigned.ipa` 和 SHA-256 校验文件。可通过 Actions → PocketLab 1.0 unsigned IPA → Run workflow 触发。工作流不需要开发者证书。安装前需另行签名。

P1 启动一个常驻 Node 24 监督者。顶部状态条显示健康检查结果，重启按钮只替换引擎 Worker。五栏页面沿用 [Device](Device/README.md) 的工作区格式、浏览器终端和预览。[P2A 引擎接口与构建说明](P2A.md) 覆盖 ZCode、终端、Git、预览和导出。五栏 WebUI 切换到这些接口留给下一阶段。

在 macOS 上用 Node 24.24.0 执行以下检查。同步生成的 WebUI 和 nodejs-project 目录不提交。

```sh
npm ci --ignore-scripts
npm test
(cd engine && npm ci --ignore-scripts)
node --test engine/test/*.test.mjs
(cd Device && node test-shell.mjs)
node scripts/sync-webui.mjs
node scripts/build-zcode-core.mjs
bash scripts/build-engine.sh --installed
```

两份旧目录已迁到 `legacy/Engine` 和 `legacy/Scripts`，避免在不区分大小写的卷上与新运行时冲突。根目录的 `App/`、`PocketLab.xcodeproj` 只用于旧原型。移植的原生内核、兼容模块及构建脚本来自 imsai-sh/fish-pocket，保留 [MIT 许可](native/LICENSE-MIT)。固定的 NodeMobile 源码配方只用于校验发布文件指纹，CI 不执行源码编译。

## 旧版 SwiftUI 实验

独立技术原型，面向 iOS 17 及以上。当前只管理一个 index.html。复用了 [ZCode](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src) 的回合状态机和补丁模块。模型请求、工具编排、界面和沙盒文件管理由本项目实现。暂未移植完整 ZCode CLI、终端、Node、Python、Git 或后台执行。

## 直接体验

用支持 JavaScript 的浏览器打开 PocketLab.html，按「开始」，滑动或用方向键转向。按「换成紫色」会对内存中的源码执行一次真实 apply_patch，并重载网页。按「保存 HTML」下载修改后的游戏。此页面使用固定工具调用，无需密钥，不会调用模型。若文件预览器不执行 JavaScript，请下载后用浏览器打开。页面刷新会重置示例。

## 在 iOS 上试用

1. 在 Mac 用 Xcode 16 或更高版本打开 PocketLab.xcodeproj。已包含生成的 agent.js，无需安装 Node。选择 iOS 模拟器并运行。真机需要在 Signing & Capabilities 中选自己的 Team，改成唯一的 Bundle Identifier。
2. 点击「试用固定样例」，确认预览、转向、源码和分享可用。结束 App 再打开，确认能再次预览原文件。
3. 右上角填写支持 OpenAI Chat Completions 工具调用的 HTTPS 完整地址、模型名称和密钥。默认地址和模型名仅作示例，可换成自己的提供商。密钥仅保存在内存，重启后重新输入。
4. 输入「将标题改为月球快递，保留现有操作」，确认接收方地址后发送。成功后自动保存并预览。可再试「从头做一个单页番茄钟，有开始、暂停和重置」。
5. 每次成功都会覆盖旧页面。修改前可从分享按钮导出备份。若需清空，请删除 App 及数据。模型调用会产生服务商费用。

## 数据和限制

- 每个任务最多六次非流式模型请求。模型收到指令、当前 HTML 和本轮的工具记录。代码可能包含敏感信息，请只发送适合交给该服务商的内容。App 不需要自建服务器。云模型调用需要网络。
- 模型工具只处理单文件内容。写入前检查 HTML 的基本结构和内联普通 JS 的函数体语法。检查不执行生成的代码，也无法保证网页行为正确。结果使用 Swift 原子写入 Documents/Pocket/index.html。无跨任务聊天记忆。
- 预览在独立的非持久 WKWebView 中运行，采用 CSP、网络阻断规则及导航限制。无原生脚本桥。仅建议预览可信内容，脚本仍可能耗尽资源。导出后在外部打开的文件不包含 App 的隔离策略。
- Xcode 和 iOS 尚未实机验证。Linux 环境已通过 Node 测试、Swift 文件与请求构造测试、Swift 语法解析和 Playwright WebKit 测试。浏览器测试验证 CSP 和样例，未运行 WKNavigationDelegate 和 WKContentRuleList。未使用真实 API 密钥。附带手动触发的 GitHub Actions 真机和模拟器编译流程，尚未运行。模拟器产物不能安装到 iPhone 上。

## 开发和测试

在工程根目录运行以下命令。修改 Engine 源码后须重新构建。WebKit 测试需要 Python Playwright 和对应浏览器。

```sh
npm ci
npm run build
npm test
cat App/Workspace.swift Tests/Storage.swift > /tmp/PocketStorageTest.swift
swift /tmp/PocketStorageTest.swift
python -m playwright install webkit
python Tests/Preview.py
```

legacy/Engine/upstream 下保留了上面指定提交中的六个 TypeScript 文件原文、LICENSE 和 NOTICE.md。legacy/Engine/contracts.js 仅适配文本回合所需的错误、ID 和内容处理。legacy/Engine/agent.js 负责调用 TurnMachineImpl、parseStructuredPatch 和 derivePatchedContent。打包后的 JS 与演示页包含编译后的上游代码。上游声明涵盖 ZCode 完整产品，其网络及组件清单不等同于本实验的运行依赖。

## 全能签自签

构建仅生成未签名 IPA。GitHub 和本项目不需要接触证书、私钥、密码、描述文件或模型密钥。

- 有 Mac 时，在根目录执行 `bash legacy/Scripts/device.sh`，输出为 `dist/PocketLab-unsigned.ipa`。
- 仅用手机时，使用独立文件 Mobile/iphone.yml。新建有 README 的 GitHub 私有仓库，在默认分支创建 .github/workflows/iphone.yml，粘贴文件文本并提交。无需上传其他文件。再按上一步运行。此文件内置本次工程快照，后续修改 App 后用 `python3 legacy/Scripts/mobile.py` 重新生成 dist/iphone.yml。两种工作流任选一种。
- macOS 运行器可能消耗付费额度。构建完成后，在 Artifacts 下载 PocketLab-iPhone-unsigned，解压得到 IPA。下载保留 7 天。将 IPA 导入全能签，选自己的有效证书和匹配设备、Bundle ID 的描述文件，签名并安装。项目默认标识为 io.pocketlab.demo.local，系统要求 iOS 17 或以上。
