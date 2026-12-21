import SwiftUI
import JavaScriptCore

@main
struct PocketLabApp: App {
    var body: some Scene { WindowGroup { Studio().preferredColorScheme(.dark) } }
}

func asset(_ name: String, _ ext: String) throws -> String {
    guard let url = Bundle.main.url(forResource: name, withExtension: ext) else {
        throw Problem("缺少资源 " + name)
    }
    return try String(contentsOf: url, encoding: .utf8)
}

@MainActor
final class StudioModel: ObservableObject {
    @Published var html = ""
    @Published var prompt = ""
    @Published var key = ""
    @Published var status = "就绪"
    @Published var log: [String] = []
    @Published var showing = false
    @Published var job: Task<Void, Never>?
    @Published var problem: String?
    let workspace = Workspace(root: URL.documentsDirectory.appendingPathComponent("Pocket", isDirectory: true))

    init() {
        do { html = try workspace.read() } catch { problem = error.localizedDescription }
    }

    func start(sample: Bool, endpoint: String, model: String) {
        guard job == nil else { return }
        problem = nil
        log = []
        job = Task {
            defer { job = nil }
            do {
                guard let js = JSContext() else { throw Problem("无法启动本地引擎") }
                js.evaluateScript(try asset("agent", "js"))
                guard let step = js.objectForKeyedSubscript("Pocket")?.objectForKeyedSubscript("step"),
                      !step.isUndefined else { throw Problem("引擎加载失败") }
                var input = try payload(["model": model, "prompt": sample ? "固定样例" : prompt,
                                         "source": sample ? "" : html, "id": UUID().uuidString])
                var round = 0
                while true {
                    try Task.checkCancellation()
                    let action = round == 0 ? "start" : "reply"
                    guard let output = step.call(withArguments: [action, input])?.toString() else {
                        throw Problem("本地回合失败")
                    }
                    let result = try JSONDecoder().decode(Step.self, from: Data(output.utf8))
                    if let failure = result.error { throw Problem(failure) }
                    log = result.log ?? []
                    if let page = result.html {
                        try Task.checkCancellation()
                        try workspace.commit(page)
                        html = page
                        status = result.summary ?? "已保存"
                        showing = true
                        break
                    }
                    guard let body = result.request else { throw Problem("缺少模型请求") }
                    round += 1
                    status = "第 \(round) 轮 · 等待模型"
                    if sample {
                        input = try sampleReply(asset("Orbit", "html"), first: round == 1)
                    } else {
                        input = try await ask(modelRequest(endpoint, key: key, body: body))
                    }
                }
            } catch {
                status = Task.isCancelled ? "已取消" : "未保存"
                if !Task.isCancelled { problem = error.localizedDescription }
            }
        }
    }
}

struct Studio: View {
    @StateObject private var store = StudioModel()
    @AppStorage("endpoint") private var endpoint = "https://api.openai.com/v1/chat/completions"
    @AppStorage("model") private var model = "gpt-4.1-mini"
    @State private var settings = false
    @State private var confirm = false
    @State private var sample = false
    @FocusState private var editing: Bool
    private let mint = Color(red: 0.49, green: 0.95, blue: 0.77)
    private var busy: Bool { store.job != nil }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    HStack {
                        Label("本机工作区", systemImage: "iphone").foregroundStyle(mint)
                        Spacer()
                        Text("01 / HTML").font(.system(.caption, design: .monospaced))
                    }.font(.subheadline.bold())
                    VStack(alignment: .leading, spacing: 14) {
                        Text("想做一个什么网页？").font(.title3.bold())
                        TextField("例如，做一款能滑动转向的星空贪吃蛇", text: $store.prompt, axis: .vertical)
                            .lineLimit(4...9).focused($editing).disabled(busy)
                        Button {
                            editing = false
                            if busy { store.job?.cancel() }
                            else if store.key.isEmpty || model.isEmpty { settings = true }
                            else { sample = false; confirm = true }
                        } label: {
                            HStack {
                                if busy { ProgressView().tint(.black) }
                                Text(busy ? "取消生成" : "生成或修改网页").bold()
                                Image(systemName: busy ? "stop.fill" : "arrow.up.right")
                            }.frame(maxWidth: .infinity).padding(14)
                        }.foregroundStyle(.black).background(mint, in: Capsule())
                            .disabled(!busy && store.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }.padding(18).background(Color.white.opacity(0.065), in: RoundedRectangle(cornerRadius: 23))
                    Button {
                        editing = false
                        sample = true
                        if store.html.isEmpty { store.start(sample: true, endpoint: "", model: "demo") }
                        else { confirm = true }
                    } label: { Label("试用固定样例 · 免密钥", systemImage: "play.circle") }.disabled(busy)
                    Divider()
                    HStack {
                        Image(systemName: "doc.text").foregroundStyle(mint)
                        VStack(alignment: .leading) {
                            Text("index.html").font(.system(.headline, design: .monospaced))
                            Text(store.html.isEmpty ? "还没有文件" : "\(store.html.utf8.count) 字节 · 本机")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !store.html.isEmpty {
                            ShareLink(item: store.workspace.file) { Image(systemName: "square.and.arrow.up") }
                            Button("预览") { store.showing = true }.buttonStyle(.bordered)
                        }
                    }
                    Text(store.status).font(.subheadline)
                    ForEach(store.log.indices, id: \.self) { i in
                        Text(store.log[i]).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                    }
                    if let issue = store.problem { Text(issue).foregroundStyle(.orange).textSelection(.enabled) }
                }.padding(20)
            }.scrollDismissesKeyboard(.interactively)
                .navigationTitle("PocketLab")
                .toolbar {
                    Button { settings = true } label: { Image(systemName: "slider.horizontal.3") }.disabled(busy)
                }
                .alert(sample ? "用固定样例覆盖网页？" : "发送给模型并修改网页？", isPresented: $confirm) {
                    Button("取消", role: .cancel) {}
                    Button("继续") { store.start(sample: sample, endpoint: endpoint, model: model) }
                } message: {
                    Text(sample ? "样例不会联网。成功后会覆盖 index.html。" :
                         "将任务、当前 HTML 和工具结果发送到 \(endpoint)。成功后覆盖 index.html，可先分享备份。")
                }
                .sheet(isPresented: $settings) {
                    NavigationStack {
                        Form {
                            Section("Chat Completions 完整地址") {
                                TextField("https://…", text: $endpoint).keyboardType(.URL)
                            }
                            Section("支持工具调用的模型") { TextField("模型名称", text: $model) }
                            Section("API Key · 仅本次运行保留") { SecureField("密钥", text: $store.key) }
                            Section { Text("本机引擎含 ZCode 核心模块，遵循 Apache 2.0。授权说明随 App 提供。") }
                        }.textInputAutocapitalization(.never).autocorrectionDisabled()
                            .navigationTitle("模型设置").toolbar { Button("完成") { settings = false } }
                    }
                }
                .fullScreenCover(isPresented: $store.showing) {
                    PageView(html: store.html)
                }
        }.tint(mint)
    }
}
