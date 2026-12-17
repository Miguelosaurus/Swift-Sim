#if DEBUG && os(iOS)
import QuartzCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Measures display-link delivery in the instrumented app. It never takes a
/// screenshot or changes the display's requested refresh rate.
@MainActor
final class SwiftSimFrameRecorder: NSObject {
    static let shared = SwiftSimFrameRecorder()
    private static let armSeconds = 6.0
    private static let maxSamples = 1_024

    private struct FrameSample {
        let elapsedUs: Int
        let deltaUs: Int
        let budgetUs: Int
    }

    @MainActor
    private final class Capture {
        let id: String
        let connection: String
        let revision: Int
        let duration: Double
        let armDeadline = CACurrentMediaTime() + SwiftSimFrameRecorder.armSeconds
        weak var window: UIWindow?
        var startedAt: Double?
        var previousCallback: Double?
        var rows: [FrameSample] = []
        var state = "warming"

        init(id: String, connection: String, revision: Int, duration: Double, window: UIWindow) {
            self.id = id
            self.connection = connection
            self.revision = revision
            self.duration = duration
            self.window = window
            rows.reserveCapacity(Int(duration * 120) + 1)
        }
    }

    private var capture: Capture?
    private var link: CADisplayLink?
    private var touch: TouchObserver?
    private var deactivation: NSObjectProtocol?

    func command(_ tool: SwiftSimRemoteDeveloperTool, value: String?, window: UIWindow, connection: String, revision: Int) -> [String: Any] {
        let inputs = value?.split(separator: ":", omittingEmptySubsequences: false) ?? []
        guard let id = inputs.first.map(String.init), UUID(uuidString: id) != nil else {
            return ["success": false, "error": "DEVELOPER_FRAME_TRACE_INVALID"]
        }
        if tool == .frameTimingArm {
            guard inputs.count == 2, let seconds = Int(inputs[1]), (1...8).contains(seconds) else {
                return ["success": false, "error": "DEVELOPER_FRAME_TRACE_INVALID"]
            }
            if link != nil { return ["success": false, "error": "DEVELOPER_FRAME_TRACE_BUSY"] }
            let next = Capture(id: id, connection: connection, revision: revision, duration: Double(seconds), window: window)
            capture = next
            deactivation = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification,
                object: nil, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.finish("interrupted") }
                }
            let observer = TouchObserver(target: nil, action: nil)
            observer.cancelsTouchesInView = false
            observer.delaysTouchesBegan = false
            observer.delaysTouchesEnded = false
            observer.onTouch = { [weak self, weak next] in
                guard let self, let next, self.capture === next, next.state == "armed",
                      next.previousCallback != nil, CACurrentMediaTime() < next.armDeadline else { return }
                next.startedAt = CACurrentMediaTime()
                next.state = "recording"
            }
            touch = observer
            window.addGestureRecognizer(observer)
            let displayLink = CADisplayLink(target: self, selector: #selector(tick(_:)))
            link = displayLink
            displayLink.add(to: .main, forMode: .common)
            return ["success": true, "state": next.state, "trace_id": id]
        }
        guard tool == .frameTimingRead, inputs.count == 1, let capture,
              capture.id == id, capture.window === window,
              capture.connection == connection, capture.revision == revision else {
            return ["success": false, "error": "DEVELOPER_FRAME_TRACE_NOT_FOUND"]
        }
        var result: [String: Any] = ["success": true, "state": capture.state, "trace_id": id]
        if capture.state == "complete" {
            result["samples"] = capture.rows.map { [$0.elapsedUs, $0.deltaUs, $0.budgetUs] }
            self.capture = nil
        }
        return result
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard let capture, let window = capture.window, window.isKeyWindow,
              window.windowScene?.activationState == .foregroundActive,
              UIApplication.shared.applicationState == .active else {
            finish("interrupted")
            return
        }
        let now = CACurrentMediaTime()
        if let start = capture.startedAt {
            guard let previous = capture.previousCallback, capture.rows.count < Self.maxSamples else {
                finish("interrupted")
                return
            }
            let budget = link.targetTimestamp - link.timestamp
            guard budget.isFinite, budget > 0 else {
                finish("interrupted")
                return
            }
            capture.rows.append(FrameSample(
                elapsedUs: Int(((now - start) * 1_000_000).rounded()),
                deltaUs: Int(((now - previous) * 1_000_000).rounded()),
                budgetUs: Int((budget * 1_000_000).rounded())
            ))
            // Include the callback spanning the end of the requested window.
            if now >= start + capture.duration { finish("complete"); return }
        } else if now >= capture.armDeadline {
            finish("no-input")
            return
        }
        capture.previousCallback = now
        if capture.state == "warming" { capture.state = "armed" }
    }

    private func finish(_ state: String) {
        if let deactivation { NotificationCenter.default.removeObserver(deactivation) }
        deactivation = nil
        capture?.state = state
        if state != "complete" { capture?.rows.removeAll() }
        link?.invalidate()
        link = nil
        if let touch { touch.view?.removeGestureRecognizer(touch) }
        touch = nil
    }

    private final class TouchObserver: UIGestureRecognizer {
        var onTouch: () -> Void = {}
        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            onTouch()
            state = .failed
        }
    }
}
#endif
