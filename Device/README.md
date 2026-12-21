# PocketLab 0.4.0（build 8）· iPhone / iPad 本机网页开发工具

这一目录对应 PocketLab-0.4.0-unsigned.ipa，使用 Objective-C、WKWebView、CodeMirror 和 ZCode 的回合状态机及补丁代码。工程根目录的 SwiftUI 版本、单文件工作流和 PocketLab.html 是早期原型，构建本版请使用 Device/package.py。

## 安装与升级

在全能签中使用自己的有效证书和描述文件签名。目标系统为 iOS 17 及以上。0.2 和 0.3 用户先在每个项目右上角点「保存」并导出项目 ZIP。0.1 用户升级前先在「文件 → 我的 iPhone → PocketLab」中复制旧 index.html 作为备份。使用与旧版匹配的签名团队和应用标识覆盖安装，避免卸载清空应用数据。首次建立项目库时导入旧 index.html 到「原有网页」。若未能恢复，仍可通过「导入文件」选择备份。

## 使用方法

- 「工作台」可启动项目、搜索所有源文件、打开最近任务、管理版本。两个及以上项目时会出现「我的应用」，点卡片即可切换并运行。点左上角项目名称可切换、重命名、删除项目或导入文件。加号新建项目。项目由 index.html 和同一工作区的经典 JavaScript、CSS、Markdown、TXT 或 JSON 文件组成。示例小游戏在新项目中打开。
- 「智能体」可切换独立会话。「仅问答」和「先规划」均禁止写入。「智能修改」使用项目工具，默认展示差异，确认应用才写入。技能是可复用的提示词，可在「我的」编辑。进入「我的 → 模型与供应商」可添加多个模型，也可点智能体输入框下方的模型名切换。配置支持 OpenAI Chat Completions 工具调用的 HTTPS 或 HTTP 网关、模型 ID 和密钥。可选择保存到本机钥匙串，未勾选则仅用于当前会话。若自签环境不支持钥匙串，仍可临时使用。网关会收到当前项目所有文件、最近 6 条对话及该任务的工具结果，每个任务最多 6 轮请求，可能产生费用。别把密钥放进项目文件。
- 「智能修改」先用 `list_files`、`grep_files`、`read_file` 和 `diagnose_project` 定位问题，再按要求用 `apply_patch`、`write_file` 或 `write_html` 修改。搜索按字面量匹配，忽略大小写，按行统计，最多显示 60 行，每行最多 200 字符。任一工具失败时撤销同一轮的全部写入。后续只读操作或原样重写无法清除错误。「仅问答」和「先规划」不向模型提供工具。
- 智能体和终端的修改在本机保存成功后才会更新工作区。保存开始时停止按钮隐藏。主页面禁用动态编译，JS 文件写入和诊断使用 Lezer 检查经典脚本，JSON 文件使用 JSON.parse 校验。语法检查无法保证运行时行为。
- HTTP 请显式填写 http://，例如 http://192.168.1.20:3000/v1。无协议时默认 HTTPS。为允许用户指定 HTTP 地址，应用的系统网络策略设置了 NSAllowsArbitraryLoads。应用对每个 HTTP 任务确认目标，不自动跟随重定向。HTTP 会明文传输密钥、源文件和响应，仅适合受保护的内网或 VPN。若使用局域网请允许系统本地网络权限。
- 「编辑器」可创建、切换、查找与编辑文件。创建 src/main.js 即创建目录。左上文件树可以移动或改名，关联引用需要手动更新。在 index.html 引用相对路径的 CSS 或普通 JS，例如 `<script src="./main.js"></script>`。仅支持本地、无网络的前端项目。运行时不支持 npm、ES 模块、服务器、原生工具链或远程资源。
- 「预览」在隔离的 iframe 中运行代码。控制台可读取日志并执行 JavaScript 表达式。请只运行可信代码。预览不会把控制台输入写回源文件。离开预览后运行状态重置。
- 「终端」用 just-bash 在本机独立 Web Worker 中解释 Bash 兼容命令，可用管道、重定向和文本工具。输入 help 查看示例。每次命令最长 12 秒，仅成功后才保存 /work 内支持的文本文件，空目录和环境变量不保留。终端没有设备系统权限、远程网络、SSH、Node 或 Python。智能体无权在终端执行命令。
- 终端左上 Git 菜单支持 main 分支的本机仓库，可用 git init、git status、git add .、git commit -m "说明"、git log、git diff 和 git diff --cached。仓库由 isomorphic-git 实现，独立保存在本机，解码后总量上限为 4,000,000 字节。要保留提交记录请通过 Git 菜单导出含 .git 的 ZIP，在电脑解压。普通项目 ZIP 用于在 PocketLab 内导入，不含 Git 历史。暂不支持远程同步。
- 「我的」可以选择浅色、深色、跟随系统和三种强调色，控制轻触反馈与写入前审阅。
- 「版本」保留每项目最近 10 个修改前的文件快照。可浏览差异并恢复。各会话单独保留最近 60 条。删除项目后没有应用内回收站。
- 本机项目库以 JSON 原子写入应用 Library，源码编辑约 0.9 秒后自动保存。每个项目上限为 48 文件、45 万字符，工作区合计上限为 1600 万 UTF-16 单位。右上角「保存」可立即保存或将 HTML 与项目 ZIP 存入「我的 iPhone → PocketLab」，也可通过系统选择位置。
- HTML 导出会合并直接引用的 CSS 和 JS。ZIP 保留项目原始文件，不含版本、对话和模型配置。可导入以 index.html 为根入口的同格式 ZIP 作为新项目。普通导入的一个 HTML 将替换当前入口并保留版本。卸载或更换应用标识前务必自行导出 ZIP 备份。

## 构建与验证

无需完整 Xcode。两平台均需 Node 22+、Python 3 和 Git。

- macOS 安装 Command Line Tools。缺少 `ld64.lld` 时用 `/usr/bin/ld`，缺少图标工具时用 Swift 和系统 AppKit 渲染 SVG。
- Linux 安装 LLVM 19 的 `clang` 和 `ld64.lld`、librsvg 的 `rsvg-convert` 和 ImageMagick 的 `convert`。确保这些命令在 PATH 中。

从工程根目录依次运行以下命令。

```sh
npm ci
npm test
cd Device
node test-shell.mjs
python3 package.py
python3 smoke.py --archive-only
```

输出为 `../dist/device/PocketLab-0.4.0-unsigned.ipa`。打包后自动检查 ZIP、未签名 iOS arm64 可执行文件和 120、180、152、167 像素的四张方形 RGB 图标，并输出文件大小及 SHA-256。归档冒烟测试额外检查版本、执行权限和主页面 CSP。link.py 仅使用本地声明与系统动态库导入符号，不分发系统库。ui-build.mjs 汇总运行依赖的许可证到应用内的 Components.txt。ZCode 源码、声明及许可见 Engine/upstream。

`npm test` 覆盖早期引擎、诊断、七工具回合、取消、模拟原生桥保存和终端路径检查。`node test-shell.mjs` 验证终端与 Git 仓库完整性。运行 python3 smoke.py 需要 Python Playwright 和 WebKit。测试从 IPA 中读取实际界面，以模拟的原生桥和模型响应验证项目、编辑、导入导出、预览、JS 控制台、网关确认、切换模型、会话隔离、放弃修改、终端、Git、主题、恢复和旧数据迁移。此测试不覆盖 iOS 设备签名、动态加载、原生文件选择器、钥匙串或实际服务商兼容性。
