# PocketLab 开发交接日志｜交给 Gemini

交接编号 H01 · 基线 0.3.0（build 7）· 下一版暂称 0.4.0，范围待定

Gemini，从这次交接开始，由你担任项目总协调。请你维护任务清单、决定技术方案和集成顺序、分配工作、复核证据，并向用户汇报。用户决定产品方向和是否安装。Codex 负责实现与构建，DeepSeek 协助技术评审。后两项是建议分工，由你调整。

## 接手后第一条回复

先用中文简短说明你能读取哪些文件、能直接调用哪些协作者、建议先完成哪一个可验证的目标。再给 Codex 和 DeepSeek 各一张可以直接转发的任务单，标清改动范围、交付物和验收方法。若只能看到本日志，请说明尚未看到源码。若没有跨模型调用通道，使用可复制的任务单和回执，不要假定任务已经发出。用户希望节约额度，优先传递相关文件和差异。

## 用户想得到什么

用户在 iPhone 上使用全能签，期望下载未签名 IPA 后自行签名安装。用户偏好简体中文，希望软件有完整的项目管理、AI 编程、编辑、执行和保存体验。参考方向为 ZCode、DSH Go 和 Fish Pocket。用户选定五栏综合方案，重视成品体验和明显的保存入口。

- 保留对第三方 OpenAI Chat Completions 网关及显式 http:// 地址的兼容。用户现用网关为 HTTP。每次明文任务先显示目标并由用户确认，只建议用于受保护的网络。不要把密钥、证书、描述文件或私有地址写进交接材料。
- 用户希望项目、编辑和执行尽量留在手机上。当前请求模型会发送项目全部文本文件、最近六条消息、选中的技能及后续工具结果。请如实说明传输范围。
- 这次三方协作针对 PocketLab 的开发。App 内多模型自动协作尚未立项。没有授权自动向其他模型发送项目、使用收费接口或对外发布。

## 版本与验证记录

| 阶段 | 已有证据 | 仍需注意 |
| --- | --- | --- |
| 0.1.x | 用户反馈第三方 HTTP 网关已通，可以生成网页 | 当时只有预览和源码，找不到保存 |
| 0.2.0 | 新增多项目、源码编辑、版本恢复、HTML 与 ZIP 导出、可选钥匙串 | 未取得该版本的真机回执 |
| 0.3.0 | 已交付 iOS 17+ arm64 未签名 IPA。此前通过 7 项早期引擎测试、终端测试、系统 Git 完整性检查及移动 WebKit 回归 | 模型及 iOS 桥为模拟。新版签名启动、触感、键盘、文件选择器、钥匙串、局域网授权与真实模型均待真机确认 |
| H01 | 用户指定 Gemini 协调。已核对源码包和本地文件、IPA 元数据及校验值 | 本次仅交接。0.4.0 尚未开工，未调用 Gemini 或 DeepSeek |

原包 PocketLab-0.3.0-unsigned.ipa，815408 字节。默认标识 io.pocketlab.demo.local，用户签名时可能自行更改。升级前备份项目，沿用已安装版的签名团队和应用标识，避免卸载。
原包 SHA-256 为 37401a0f80213b05f4fb3bdad67e6ed9fce22dd484c88d84c797e63c82389a70。重新构建或签名后文件可不同。

## 找到正确的工程

交接包内 PocketLab/ 是源码根目录，Screenshots/ 是 0.3.0 的 WebKit 测试截图。先读 PocketLab/Device/README.md。实际 IPA 入口为 Device/package.py。根目录的 SwiftUI 工程、旧网页、早期工作流和 SPEC.md 前几节记录了原型，容易误用。以下路径相对 PocketLab/。

| 模块 | 入口与边界 |
| --- | --- |
| 原生宿主 | Device/main.m、api.h、link.py。Objective-C + WKWebView，处理主框架消息、网络、文件、钥匙串、触感及外观 |
| 五栏界面 | Device/studio.template.html、skin.css、studio.js。工作台、智能体、编辑器、终端、我的。右上角有保存和导出 |
| 模型与智能体 | Device/settings.js、project.js，复用 Engine/upstream 内 ZCode 回合状态机与补丁代码。支持多配置、独立会话、技能提示词、问答、规划、修改。最多六轮，默认写入前审阅。现有工具为 read_file、write_file、write_html、apply_patch |
| 编辑与项目 | Device/editor.js 使用 CodeMirror。index.html 为入口，支持本地经典 JS、CSS、文本与 JSON。隔离预览带 JS 控制台。每项目最多 48 个文件、45 万字符、10 个历史快照 |
| 终端与 Git | Device/terminal.js、shell.js。Web Worker 内运行 just-bash 与 isomorphic-git，限时 12 秒，成功且校验通过才写回 /work 内受支持的文本。支持本地 main 分支的初始化、暂存、提交、状态、差异和日志 |
| 构建和验证 | Device/ui-build.mjs、package.py、smoke.py、test-shell.mjs。保留第三方许可证和 Engine/upstream 声明 |

工作区保存在 Library/PocketLab-projects.json。首次建库会尝试读取旧 Documents/index.html。普通 ZIP 只含项目源码，不含会话、快照、凭据或 Git 历史。需要保留提交时在 Git 菜单单独导出含 .git 的 ZIP。修改存储结构前先设计迁移和回退测试。

目前没有系统 Shell、完整 ZCode CLI、Node.js、npm 运行环境、Python、远程 Git 同步或手机端原生 IPA 编译。智能体不能执行终端命令。包体大小不能说明这些能力已经具备。

## 建议由你排期的首轮任务

1. **G-01｜Gemini 主持基线验收。** 对照截图和现有测试，列出真机待验项。优先确认旧项目可打开、已配置 HTTP 网关可生成、拒绝写入保持原文、保存后重开及 ZIP 回读成功。缺少真机时把结果标为待验，其他工作可继续。
2. **C-01｜Codex 做一个小步验证。** 建议先让智能体按用户请求检查本地项目的入口、相对引用和缺失文件，返回可定位的诊断。检查阶段只读，修改继续走现有差异审阅。交付最小补丁和正常、缺失引用、非法路径、取消任务测试。由 Gemini 决定是否采用该目标。
3. **D-01｜DeepSeek 独立评审。** 只读检查 project.js、terminal.js、shell.js 的权限边界，特别是只读模式、超时、失败回滚和密钥隔离。交付按严重程度排列的发现、位置、复现条件和建议测试。没有证据时标注待验证。
4. **G-02｜Gemini 汇总结论。** 每个文件指定一位主改人，先解决接口冲突，再交 Codex 集成和打包。根据回执区分已实现、已测试、真机待验。若用户更重视 Python、Node/npm、GitHub 同步或自动修复，先比较 iOS 可行性、离线能力、权限、包体和维护成本，再确定本轮范围。

以上为建议，尚未派发。用户没有要求把所有候选能力塞入一个版本。

## 复现基线

在 PocketLab/ 下使用 Node 22+、Python 3、Git、LLVM 19 的 clang 和 ld64.lld、rsvg-convert、ImageMagick convert，以及 Python Playwright 和匹配的 WebKit。以下命令供有构建环境的执行者使用。

```sh
npm ci
npm test
cd Device
python3 package.py
node test-shell.mjs
python3 smoke.py
```

产物在 dist/device/。smoke.py 从该版 IPA 提取实际界面并模拟原生桥与模型。变更版本号时同步检查脚本中的 IPA 路径和版本断言。真机验证结果须另记。若只有聊天能力，可将构建任务交给 Codex 执行。

## 协调记录模板

每次由 Gemini 追加一条，保留旧记录。可以直接用下列字段派单并收回结果。

- 编号、日期、负责人、状态、基线版本
- 单一目标、允许修改的文件、依赖与验收条件
- 交付的补丁或文件、实际执行的命令与结果
- 未验证项、风险、回退方式
- Gemini 决定、下一位负责人和下一步
