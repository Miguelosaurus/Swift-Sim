import Foundation
import Dispatch

/// Hard and idle deadlines are enforced off the UI thread and without the Mac.
final class SwiftSimTestingLifetime {
    static let maximumSeconds: TimeInterval = 3600
    static let idleTimeoutSeconds: TimeInterval = 300
    static let shared = SwiftSimTestingLifetime()
    private static let activityMethods: Set<String> = [
        "activate_app", "page_source", "find_element", "tap", "type", "swipe", "screenshot"
    ]

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "swift-sim.testing.expiry", qos: .utility)
    private var timer: DispatchSourceTimer?
    private var generation: UInt64 = 0
    private var started: UInt64?
    private var idleDeadline: UInt64 = 0
    private var duration: TimeInterval
    private let idleSeconds: TimeInterval
    private var selected = false

    init(seconds: TimeInterval = 600, idleSeconds: TimeInterval = SwiftSimTestingLifetime.idleTimeoutSeconds) {
        precondition(seconds.isFinite && seconds > 0 && seconds <= Self.maximumSeconds)
        precondition(idleSeconds.isFinite && idleSeconds > 0 && idleSeconds <= Self.idleTimeoutSeconds)
        duration = seconds
        self.idleSeconds = idleSeconds
    }

    /// One phone launch can select a duration. Neither deadline moves on a retry.
    @discardableResult
    func select(minutes: Int) -> Bool {
        guard [5, 10, 30, 60].contains(minutes) else { return false }
        lock.lock()
        defer { lock.unlock() }
        guard let started, let timer else { return false }
        let now = DispatchTime.now().uptimeNanoseconds
        guard now < deadline(from: started) else { return false }
        let seconds = TimeInterval(minutes * 60)
        if selected { return duration == seconds }
        guard now < started + nanos(seconds) else { return false }
        selected = true
        duration = seconds
        schedule(timer, from: started)
        return true
    }

    var durationSeconds: TimeInterval {
        lock.lock()
        defer { lock.unlock() }
        return duration
    }

    /// Called from the authenticated RPC lane. Health polls cannot keep it alive.
    func beginActivity(_ method: String? = nil) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let started, let timer else { return false }
        let now = DispatchTime.now().uptimeNanoseconds
        guard now < deadline(from: started) else { return false }
        if let method, Self.activityMethods.contains(method) {
            idleDeadline = now + nanos(idleSeconds)
            schedule(timer, from: started)
        }
        return true
    }

    /// Calling again never renews either deadline.
    func arm(onExpiry: @escaping () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard started == nil else { return }
        let now = DispatchTime.now().uptimeNanoseconds
        started = now
        idleDeadline = now + nanos(idleSeconds)
        generation &+= 1
        let armedGeneration = generation
        let source = DispatchSource.makeTimerSource(queue: queue)
        timer = source
        schedule(source, from: now)
        source.setEventHandler { [weak self] in
            guard self?.expire(generation: armedGeneration) == true else { return }
            onExpiry()
        }
        source.resume()
    }

    var secondsRemaining: TimeInterval {
        lock.lock()
        defer { lock.unlock() }
        guard let started, timer != nil else { return 0 }
        return remaining(until: started + nanos(duration))
    }

    var idleSecondsRemaining: TimeInterval {
        lock.lock()
        defer { lock.unlock() }
        guard timer != nil else { return 0 }
        return remaining(until: idleDeadline)
    }

    func end() {
        lock.lock()
        defer { lock.unlock() }
        generation &+= 1
        timer?.cancel()
        timer = nil
        started = nil
    }

    private func expire(generation armedGeneration: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard armedGeneration == generation, let started, let timer else { return false }
        guard remaining(until: deadline(from: started)) == 0 else {
            schedule(timer, from: started)
            return false
        }
        timer.cancel()
        self.timer = nil
        return true
    }

    private func schedule(_ timer: DispatchSourceTimer, from start: UInt64) {
        timer.schedule(deadline: DispatchTime(uptimeNanoseconds: deadline(from: start)), leeway: .milliseconds(20))
    }

    private func deadline(from start: UInt64) -> UInt64 { min(start + nanos(duration), idleDeadline) }
    private func nanos(_ seconds: TimeInterval) -> UInt64 { UInt64(seconds * 1_000_000_000) }
    private func remaining(until deadline: UInt64) -> TimeInterval {
        let now = DispatchTime.now().uptimeNanoseconds
        return now < deadline ? Double(deadline - now) / 1_000_000_000 : 0
    }

    deinit { timer?.cancel() }
}
