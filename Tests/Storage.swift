let testRoot = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
defer { try? FileManager.default.removeItem(at: testRoot) }
let project = Workspace(root: testRoot)
let blank = try project.read()
precondition(blank.isEmpty)
let contents = try String(contentsOfFile: "App/Orbit.html", encoding: .utf8)
try project.commit("old")
try project.commit(contents)
let saved = try Workspace(root: testRoot).read()
precondition(saved == contents)
let example = try sampleReply(saved, first: true)
let req = try modelRequest("https://example.org/chat/completions", key: "test", body: example)
precondition(req.httpMethod == "POST" && req.httpBody == Data(example.utf8))
precondition(req.value(forHTTPHeaderField: "Authorization") == "Bearer test")
for address in ["http://example.org", "https://a@b.example", "file:///etc"] {
    precondition((try? modelRequest(address, key: "demo", body: "")) == nil)
}
print("Swift workspace commit, reopen, sample reply and endpoint validation passed")
