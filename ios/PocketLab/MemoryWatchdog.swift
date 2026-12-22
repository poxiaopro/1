import Foundation
import Darwin
import os

@MainActor
final class MemoryWatchdog {
    private var misses = 0
    private var lastPressure = Date.distantPast

    private func footprint() -> UInt64? {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.stride)
        let capacity = Int(count)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? info.phys_footprint : nil
    }

    // Called by the one health poll. Avoid restarting every new generation
    // while the OS is still reclaiming the previous generation's pages.
    func sample(connected: Bool) -> String? {
        misses = connected ? 0 : misses + 1
        if misses >= 3 { return "health" }
        guard Date().timeIntervalSince(lastPressure) >= 15 else { return nil }
        if let bytes = footprint(), bytes >= 640 << 20 { return "footprint" }
        let available = os_proc_available_memory()
        if available > 0 && available < 96 << 20 { return "available" }
        return nil
    }

    func request(generation: Int, reason: String) throws {
        let body: JSON = ["action":"restart", "generation":.number(Double(generation)), "reason":.string(reason)]
        try JSONEncoder().encode(body).write(to: EnginePaths.recovery, options: .atomic)
        misses = 0
        if reason == "footprint" || reason == "available" { lastPressure = Date() }
    }
}
