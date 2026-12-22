import SwiftUI

@main
struct PocketLabApp: App {
    @StateObject private var engine = NodeEngine.shared

    var body: some Scene {
        WindowGroup {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    if !engine.canRestart && engine.status.hasSuffix("…") {
                        ProgressView().controlSize(.small)
                    } else {
                        Circle().fill(engine.healthy ? Color.mint : .orange).frame(width: 8, height: 8)
                    }
                    Text(engine.status).font(.caption.monospacedDigit()).lineLimit(engine.healthy ? 2 : 6).textSelection(.enabled)
                    Spacer()
                    Button(action: engine.restart) {
                        Label("重启引擎", systemImage: "arrow.clockwise").font(.caption)
                    }
                    .disabled(!engine.canRestart)
                    .frame(minHeight: 44)
                }
                .padding(.horizontal)
                .background(.thinMaterial)
                if engine.readyForUI, let client = engine.client {
                    RootWebView(client: client)
                } else { Spacer() }
            }
            .task { engine.start() }
        }
    }
}
