#if DEBUG
import Combine
import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Presentation consumes native lifecycle evidence. It never produces a
/// receipt, advances the host revision, or infers success from elapsed time.
struct SwiftSimDeliveryFeedbackState: Equatable, Sendable {
    enum Phase: String, Sendable {
        case preparing, receiving, applying
        case waitingForRefresh = "waiting-for-refresh"
        case refreshed, failed

        var rank: Int {
            switch self {
            case .preparing, .receiving: 0
            case .applying: 1
            case .waitingForRefresh: 2
            case .refreshed, .failed: 3
            }
        }
        var title: String {
            switch self {
            case .preparing: "Preparing update"
            case .receiving: "Receiving update"
            case .applying: "Applying update"
            case .waitingForRefresh: "Waiting for refresh"
            case .refreshed: "Updated"
            case .failed: "Update not confirmed"
            }
        }
        var symbol: String {
            switch self {
            case .preparing, .receiving: "arrow.down.circle"
            case .applying, .waitingForRefresh: "arrow.triangle.2.circlepath"
            case .refreshed: "checkmark.circle.fill"
            case .failed: "exclamationmark.circle"
            }
        }
    }

    let requestID: String
    let patchDigest: String
    let baselineRevision: Int
    let sequence: Int
    var phase: Phase
    let revision: Int?
}

struct SwiftSimDeliveryFeedbackReducer {
    private(set) var current: SwiftSimDeliveryFeedbackState?
    private var highestSequence = 0

    mutating func consume(_ info: [AnyHashable: Any]) -> Bool {
        guard info["schema_version"] as? Int == 1,
              let requestID = info["request_id"] as? String,
              UUID(uuidString: requestID) != nil,
              let digest = info["patch_digest"] as? String,
              digest.count == 64, digest.allSatisfy({ $0.isHexDigit && !$0.isUppercase }),
              let baseline = info["baseline_revision"] as? Int, baseline >= 0,
              let sequence = info["sequence"] as? Int, sequence > highestSequence,
              let rawPhase = info["phase"] as? String,
              let phase = SwiftSimDeliveryFeedbackState.Phase(rawValue: rawPhase),
              phase != .preparing else { return false }
        if phase == .receiving {
            if let current, current.requestID == requestID {
                guard current.phase == .failed, current.patchDigest == digest,
                      current.baselineRevision == baseline else { return false }
            }
        } else {
            guard let current, current.requestID == requestID,
                  current.patchDigest == digest, current.baselineRevision == baseline,
                  current.phase.rank < 3, phase.rank >= current.phase.rank else { return false }
        }
        let revision = info["revision"] as? Int
        if phase == .refreshed {
            let hasReplacement = info["replacement_proof_version"] != nil
                ? info["replacement_proof_version"] as? Int == 3
                    && info["complete_replacement_coverage"] as? Bool == true
                    && (info["represented_replacements"] as? Int ?? 0) > 0
                : (info["dynamic_replacements"] as? Int ?? 0) > 0
            guard info["applied"] as? Bool == true,
                  hasReplacement,
                  info["refresh_acknowledged"] as? Bool == true,
                  let revision, revision > baseline else { return false }
        }
        highestSequence = sequence
        current = SwiftSimDeliveryFeedbackState(requestID: requestID, patchDigest: digest,
            baselineRevision: baseline, sequence: sequence, phase: phase, revision: revision)
        return true
    }
}

@MainActor
final class SwiftSimDeliveryFeedbackObserver: ObservableObject {
    static let shared = SwiftSimDeliveryFeedbackObserver()
    @Published private(set) var presentation: SwiftSimDeliveryFeedbackState?
    private(set) var reducer = SwiftSimDeliveryFeedbackReducer()
    private var subscription: AnyCancellable?
    private var dismissal: Task<Void, Never>?
    private let holdFrame: @MainActor () -> (() -> Void)?
    private var releaseFrame: (() -> Void)?
    #if os(iOS)
    private let overlay: SwiftSimDeliveryFeedbackWindow?
    #endif

    var hasHeldFrame: Bool { releaseFrame != nil }
    #if os(iOS)
    var frozenImage: CGImage? { overlay?.frozenImage }
    #endif

    init(center: NotificationCenter = .default, holdFrame: (@MainActor () -> (() -> Void)?)? = nil) {
        #if os(iOS)
        let overlay = holdFrame == nil ? SwiftSimDeliveryFeedbackWindow() : nil
        self.overlay = overlay
        self.holdFrame = holdFrame ?? { overlay?.holdFrame() }
        #else
        self.holdFrame = holdFrame ?? { nil }
        #endif
        // Observe on the main thread, inline with the engine's pre-load event.
        subscription = center.publisher(for: Notification.Name("SWIFT_SIM_LIVE_DELIVERY_FEEDBACK"))
            .sink { [weak self] notification in
                guard Thread.isMainThread else { return }
                self?.receive(notification.userInfo ?? [:])
            }
    }

    private func releaseFrozenFrame() {
        releaseFrame?()
        releaseFrame = nil
        #if os(iOS)
        overlay?.discardCapture()
        #endif
    }

    func receive(_ info: [AnyHashable: Any]) {
        guard reducer.consume(info), let current = reducer.current else { return }
        dismissal?.cancel()
        // Keep a still-covered frame across overlapping applications. Once it
        // has been revealed, the next edit must capture the now-visible app.
        #if os(iOS)
        if overlay?.sourceChanged == true { releaseFrozenFrame() }
        if presentation?.requestID != current.requestID && !hasHeldFrame { overlay?.discardCapture() }
        #endif
        if current.phase == .failed { releaseFrozenFrame() }
        if current.phase == .applying, releaseFrame == nil, let release = holdFrame() {
            releaseFrame = release
        }
        presentation = current
        #if os(iOS)
        overlay?.show(self)
        #endif
        #if canImport(UIKit)
        if current.phase.rank == 3, UIAccessibility.isVoiceOverRunning {
            UIAccessibility.post(notification: .announcement,
                argument: current.phase == .refreshed ? "Updated by Swift Sim" : "Swift Sim update not confirmed")
        }
        #endif
        dismissal = Task { [weak self] in
            if current.phase != .failed {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled else { return }
                if current.phase.rank < 3 {
                    self?.markPresentationUnconfirmed(requestID: current.requestID, sequence: current.sequence)
                } else {
                    // A missing presentation callback must not hold a screen indefinitely.
                    self?.dismissPresentation(requestID: current.requestID, sequence: current.sequence)
                }
            }
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            self?.dismissPresentation(requestID: current.requestID, sequence: current.sequence)
        }
    }

    // A presentation deadline does not alter receipt history or authorize a retry.
    func markPresentationUnconfirmed(requestID: String, sequence: Int) {
        guard var pending = presentation, pending.requestID == requestID, pending.sequence == sequence,
              pending.phase.rank < 3 else { return }
        releaseFrozenFrame()
        pending.phase = .failed
        presentation = pending
        #if canImport(UIKit)
        if UIAccessibility.isVoiceOverRunning {
            UIAccessibility.post(notification: .announcement, argument: "Swift Sim update not confirmed")
        }
        #endif
    }

    func discardCover(requestID: String, sequence: Int) {
        guard presentation?.requestID == requestID, presentation?.sequence == sequence,
              presentation?.phase == .refreshed else { return }
        releaseFrozenFrame()
    }

    func revealAtContact(requestID: String, sequence: Int) {
        guard presentation?.requestID == requestID, presentation?.sequence == sequence,
              presentation?.phase == .refreshed else { return }
        releaseFrame?()
        releaseFrame = nil
    }

    func finishPresentation(requestID: String, sequence: Int) {
        guard presentation?.phase == .refreshed else { return }
        dismissPresentation(requestID: requestID, sequence: sequence)
    }

    func dismissPresentation(requestID: String, sequence: Int) {
        guard presentation?.requestID == requestID, presentation?.sequence == sequence else { return }
        dismissal?.cancel()
        releaseFrozenFrame()
        presentation = nil
        #if os(iOS)
        overlay?.hide()
        #endif
    }
}

/// The original fast-sweep floor (229d7a3), followed by the original ripple.
/// Start the clock only when the patch is proven and the image is ready.
struct SwiftSimReloadVisualTimeline: Sendable {
    static let sweepDuration = 1.4
    static let waveDuration = 2.1

    struct Frame: Sendable {
        let reveal: CGFloat
        let waveProgress: CGFloat?
        let auraOpacity: Double
        var finished: Bool { waveProgress == 1 }
    }

    private var lastWallTime: TimeInterval?
    private var started = false
    private(set) var elapsed = 0.0

    func paused(at now: TimeInterval) -> Self {
        var copy = self
        copy.lastWallTime = now
        return copy
    }

    func sampled(at now: TimeInterval, ready: Bool, state: SwiftSimDeliveryFeedbackState) -> (timeline: Self, frame: Frame) {
        var next = paused(at: now)
        if ready, state.phase == .refreshed {
            if started { next.elapsed += min(max(0, now - (lastWallTime ?? now)), 1.0 / 15) }
            next.started = true
        }
        if elapsed < Self.sweepDuration, next.elapsed >= Self.sweepDuration {
            next.elapsed = Self.sweepDuration
        }
        let position = next.elapsed / Self.sweepDuration
        let wave = position >= 1 ? min(1, (next.elapsed - Self.sweepDuration) / Self.waveDuration) : nil
        return (next, Frame(reveal: min(1, position), waveProgress: wave.map { CGFloat($0) },
            auraOpacity: min(1, next.elapsed / 0.2) * max(0, 1 - (wave ?? 0) * 2)))
    }
}

/// Starts at top center and proceeds clockwise, independent of layout direction.
struct SwiftSimReloadPerimeter: Shape {
    var cornerRadius: CGFloat = 44

    func path(in bounds: CGRect) -> Path {
        let rect = bounds
        guard rect.width > 0, rect.height > 0 else { return Path() }
        let radius = min(cornerRadius, min(rect.width, rect.height) / 2)
        return Path { path in
            path.move(to: CGPoint(x: rect.midX, y: rect.minY))
            path.addLine(to: CGPoint(x: rect.maxX - radius, y: rect.minY))
            path.addArc(center: CGPoint(x: rect.maxX - radius, y: rect.minY + radius), radius: radius,
                startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - radius))
            path.addArc(center: CGPoint(x: rect.maxX - radius, y: rect.maxY - radius), radius: radius,
                startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
            path.addLine(to: CGPoint(x: rect.minX + radius, y: rect.maxY))
            path.addArc(center: CGPoint(x: rect.minX + radius, y: rect.maxY - radius), radius: radius,
                startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
            path.addLine(to: CGPoint(x: rect.minX, y: rect.minY + radius))
            path.addArc(center: CGPoint(x: rect.minX + radius, y: rect.minY + radius), radius: radius,
                startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
            path.addLine(to: CGPoint(x: rect.midX, y: rect.minY))
        }
    }
}

/// Clips the glow at its actual perimeter position. Rounded stroke end caps
/// and blur would otherwise bridge the waiting gap before it really closes.
struct SwiftSimReloadReveal: Shape {
    var progress: CGFloat
    let cornerRadius: CGFloat
    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func path(in rect: CGRect) -> Path {
        guard progress > 0 else { return Path() }
        guard progress < 1 else { return Path(rect) }
        var path = SwiftSimReloadPerimeter(cornerRadius: cornerRadius)
            .path(in: rect).trimmedPath(from: 0, to: progress)
        path.addLine(to: CGPoint(x: rect.midX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.minY))
        path.closeSubpath()
        return path
    }
}

/// Flowing edge light, rather than a progress-track stroke. Drawing is scoped
/// to this temporary overlay and never samples or copies the host view.
struct SwiftSimReloadAura: View {
    var reveal: CGFloat
    let cornerRadius: CGFloat
    let failed: Bool
    let reduceMotion: Bool
    let reduceTransparency: Bool
    let active: Bool
    @Environment(\.colorScheme) private var colorScheme
    @State private var startedAt = Date()

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion || failed || !active)) { timeline in
            Canvas { context, size in
                let bounds = CGRect(origin: .zero, size: size)
                let path = SwiftSimReloadPerimeter(cornerRadius: cornerRadius).path(in: bounds)
                let time = reduceMotion || failed ? 0 : max(0, timeline.date.timeIntervalSince(startedAt))
                let palette = colors
                var context = context
                context.clip(to: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).path(in: bounds))
                let shading = GraphicsContext.Shading.conicGradient(
                    Gradient(colors: palette + [palette[0]]),
                    center: CGPoint(x: size.width / 2, y: size.height / 2),
                    angle: .radians(time * 0.46))
                if reduceTransparency {
                    context.stroke(path, with: shading, style: StrokeStyle(lineWidth: 7))
                } else {
                    // A broad falloff carries the light inward. Unequal moving
                    // pools vary its depth and intensity around the perimeter.
                    context.drawLayer { bloom in
                        bloom.addFilter(.blur(radius: 14))
                        bloom.opacity = colorScheme == .dark ? 0.88 : 0.6
                        bloom.stroke(path, with: shading, style: StrokeStyle(lineWidth: 28))
                        for index in 0..<4 {
                            let position = (time * 0.035 + Double(index) * 0.247)
                                .truncatingRemainder(dividingBy: 1)
                            let length = 0.11 + 0.035 * sin(time * 0.7 + Double(index) * 1.8)
                            let width = 38 + 20 * sin(time * 1.1 + Double(index) * 2.1)
                            let style = StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
                            let color = GraphicsContext.Shading.color(palette[(index + 1) % palette.count])
                            bloom.stroke(path.trimmedPath(from: position, to: min(1, position + length)),
                                with: color, style: style)
                            if position + length > 1 {
                                bloom.stroke(path.trimmedPath(from: 0, to: position + length - 1),
                                    with: color, style: style)
                            }
                        }
                    }
                    context.drawLayer { lip in
                        lip.addFilter(.blur(radius: 2.5))
                        lip.opacity = 0.9
                        lip.stroke(path, with: shading, style: StrokeStyle(lineWidth: 6))
                    }
                    context.opacity = 0.9
                    context.stroke(path, with: shading, style: StrokeStyle(lineWidth: 2))
                }
            }
        }
        .mask {
            SwiftSimReloadReveal(progress: reveal, cornerRadius: cornerRadius).fill(.white)
        }
    }

    private var colors: [Color] {
        if failed { return [.orange, .yellow, .orange, Color(red: 0.9, green: 0.3, blue: 0.05)] }
        return [
            Color(red: 0.0, green: 0.48, blue: 0.43),
            Color(red: 0.0, green: 0.88, blue: 0.72),
            Color(red: 0.61, green: 1.0, blue: 0.91),
            Color(red: 0.0, green: 0.76, blue: 0.86),
            Color(red: 0.0, green: 0.55, blue: 0.51),
            Color(red: 0.16, green: 0.95, blue: 0.69),
        ]
    }
}

/// A growing live glass surface, masked inside its bevel to hide the hard rim.
/// The backdrop stays live and includes UIKit, without filtering the host view.
struct SwiftSimReloadLens: Shape {
    var progress: CGFloat
    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func path(in rect: CGRect) -> Path {
        let travel = hypot(rect.width / 2, rect.height) + 28
        let radius = 12 + max(0, min(progress, 1)) * travel
        let circle = CGRect(x: rect.midX - radius, y: 5 - radius, width: radius * 2, height: radius * 2)
        return Path(ellipseIn: circle)
    }
}

struct SwiftSimReloadLiquidWave: View {
    let progress: CGFloat
    let reduceTransparency: Bool

    var body: some View {
        GeometryReader { geometry in
            let travel = hypot(geometry.size.width / 2, geometry.size.height) + 28
            let radius = 12 + progress * travel
            let width = min(110, max(28, radius * 0.55))
            let origin = UnitPoint(x: 0.5, y: 5 / max(1, geometry.size.height))
            let lens = SwiftSimReloadLens(progress: progress)
            Group {
                if reduceTransparency {
                    lens.fill(Color.teal.opacity(0.08))
                } else if #available(iOS 26, macOS 26, *) {
                    Color.clear.glassEffect(.clear, in: lens)
                } else {
                    lens.fill(.ultraThinMaterial)
                }
            }
            .mask {
                RadialGradient(stops: [
                    .init(color: .clear, location: 0),
                    .init(color: .white.opacity(0.1), location: 0.2),
                    .init(color: .white.opacity(0.8), location: 0.65),
                    .init(color: .white, location: 0.83),
                    .init(color: .clear, location: 1),
                ], center: origin, startRadius: max(0, radius - width), endRadius: radius)
            }
            .opacity(pow(sin(Double(progress) * .pi), 0.45))
        }
    }
}

struct SwiftSimDeliveryFeedbackEffect: View {
    let state: SwiftSimDeliveryFeedbackState
    var onFinished: () -> Void = {}
    var onContact: () -> Void = {}
    var onDiscardCover: () -> Void = {}
    var canRipple = true
    var frozenImage: CGImage? = nil
    var activeOverride: Bool?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var animationFinished = false
    @State private var proceduralAvailable = true
    @State private var visualTimeline = SwiftSimReloadVisualTimeline()

    #if os(iOS)
    @State private var windowCornerRadius: CGFloat?
    private var cornerRadius: CGFloat { windowCornerRadius ?? SwiftSimReloadWindowShape.fallbackRadius }
    #else
    private var cornerRadius: CGFloat { 22 }
    #endif

    private var active: Bool { activeOverride ?? (scenePhase == .active) }

    private var showStatusOnly: Bool {
        #if os(iOS)
        if !canRipple || !proceduralAvailable || !SwiftSimReloadGPU.isAvailable { return true }
        #endif
        return reduceMotion
    }

    private var statusOnlyCompletion: Int? {
        showStatusOnly && state.phase == .refreshed ? state.sequence : nil
    }

    var body: some View {
        GeometryReader { safeGeometry in
            #if canImport(MetalKit)
            if (canRipple || state.phase.rank < 3) && !reduceMotion && !reduceTransparency
                && state.phase != .failed && proceduralAvailable && SwiftSimReloadGPU.isAvailable {
                GeometryReader { _ in
                    SwiftSimReloadProceduralFeedback(input: SwiftSimReloadRenderInput(
                        state: state, cornerRadius: cornerRadius,
                        lightAppearance: colorScheme == .light, active: active, frozenImage: frozenImage),
                        onUnavailable: { proceduralAvailable = false }, onContact: onContact, onFinished: onFinished)
                        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                }
                .ignoresSafeArea()
            } else {
                fallbackTimeline(topInset: safeGeometry.safeAreaInsets.top)
            }
            #else
            fallbackTimeline(topInset: safeGeometry.safeAreaInsets.top)
            #endif
        }
        .transaction { $0.animation = nil }
        #if os(iOS)
        .background(SwiftSimReloadWindowShape(cornerRadius: $windowCornerRadius))
        #endif
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .opacity(active ? 1 : 0)
        .task(id: statusOnlyCompletion) {
            guard statusOnlyCompletion != nil else { return }
            onDiscardCover()
            try? await Task.sleep(for: .seconds(SwiftSimReloadVisualTimeline.waveDuration))
            if !Task.isCancelled { onFinished() }
        }
    }

    private func fallbackTimeline(topInset: CGFloat) -> some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60,
            paused: showStatusOnly || state.phase == .failed || !active || animationFinished)) { tick in
            let sample = visualTimeline.sampled(at: ProcessInfo.processInfo.systemUptime,
                ready: active, state: state)
            let frame = sample.frame
            GeometryReader { _ in
                ZStack(alignment: .top) {
                    fallback(frame: frame, corner: cornerRadius)
                    if reduceMotion || state.phase == .failed || (state.phase == .refreshed && showStatusOnly) {
                        Label(state.phase.title, systemImage: state.phase.symbol)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background {
                                if reduceTransparency { Capsule().fill(.background) }
                                else { Capsule().fill(.regularMaterial) }
                            }
                            .padding(.top, topInset + 10)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                .onAppear { visualTimeline = sample.timeline }
                .onChange(of: tick.date) { _ in visualTimeline = sample.timeline }
                .onChange(of: state.sequence) { _ in visualTimeline = sample.timeline }
                .onChange(of: frame.waveProgress != nil) { started in
                    if started { onContact() }
                }
                .onChange(of: frame.finished) { finished in
                    if finished { animationFinished = true; onFinished() }
                }
            }
            .ignoresSafeArea()
        }
    }

    @ViewBuilder private func fallback(frame: SwiftSimReloadVisualTimeline.Frame, corner: CGFloat) -> some View {
        if !showStatusOnly || reduceMotion || state.phase == .failed {
            SwiftSimReloadAura(reveal: reduceMotion || state.phase == .failed ? 1 : frame.reveal,
                cornerRadius: corner, failed: state.phase == .failed,
                reduceMotion: reduceMotion, reduceTransparency: reduceTransparency,
                active: active && frame.auraOpacity > 0)
                .opacity(reduceMotion || state.phase == .failed ? 1 : frame.auraOpacity)
        }
        if !showStatusOnly, let wave = frame.waveProgress, !frame.finished {
            SwiftSimReloadLiquidWave(progress: wave, reduceTransparency: reduceTransparency)
        }
    }
}

#if os(iOS)
/// The glow traces the app's window. A window that fills the screen follows the
/// display's physical corners; a smaller one (Split View, Stage Manager or a
/// compatibility-sized app) is already rounded by the system, so it stays square.
struct SwiftSimReloadWindowShape: UIViewRepresentable {
    @Binding var cornerRadius: CGFloat?

    static var fallbackRadius: CGFloat { UIDevice.current.userInterfaceIdiom == .phone ? 55 : 18 }

    @MainActor static func cornerRadius(for window: UIWindow) -> CGFloat {
        guard let screen = window.windowScene?.screen else { return fallbackRadius }
        let frame = window.convert(window.bounds, to: screen.coordinateSpace)
        let fills = abs(frame.minX) < 1 && abs(frame.minY) < 1
            && abs(frame.width - screen.bounds.width) < 1 && abs(frame.height - screen.bounds.height) < 1
        guard fills else { return 0 }
        // Debug-only: the display radius differs by model (0 on Home-button phones).
        let key = "_displayCornerRadius"
        if screen.responds(to: NSSelectorFromString(key)), let radius = screen.value(forKey: key) as? CGFloat { return radius }
        return fallbackRadius
    }

    func makeUIView(context: Context) -> Probe {
        let probe = Probe(); probe.isUserInteractionEnabled = false; probe.report = report; return probe
    }
    func updateUIView(_ probe: Probe, context: Context) { probe.report = report }
    private func report(_ radius: CGFloat) { if cornerRadius != radius { cornerRadius = radius } }

    final class Probe: UIView {
        var report: ((CGFloat) -> Void)?
        override func didMoveToWindow() { super.didMoveToWindow(); measure() }
        override func layoutSubviews() { super.layoutSubviews(); measure() }
        private func measure() {
            guard let window else { return }
            let radius = SwiftSimReloadWindowShape.cornerRadius(for: window)
            DispatchQueue.main.async { [weak self] in self?.report?(radius) }
        }
    }
}

/// A separate, non-key window keeps the old compositor frame above app-root
/// updates, including updates committed while SwiftUI is rebuilding the root.
@MainActor
private final class SwiftSimDeliveryFeedbackWindow {
    private var window: UIWindow?
    private weak var source: UIWindow?
    private weak var coveredWindow: UIWindow?
    private var host: UIViewController?
    private(set) var frozenImage: CGImage?

    private var sourceWindow: UIWindow? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .flatMap(\.windows).filter(\.isKeyWindow)
        return windows.count == 1 ? windows.first : nil
    }

    var sourceChanged: Bool {
        guard frozenImage != nil, let source = sourceWindow else { return false }
        return source !== coveredWindow
    }

    func holdFrame() -> (() -> Void)? {
        guard !UIAccessibility.isReduceMotionEnabled, let source = sourceWindow,
              !source.isHidden, !source.bounds.isEmpty, source.layer.presentation() != nil,
              let window = prepareWindow(source),
              let container = window.rootViewController?.view else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = SwiftSimReloadRipple.snapshotScale(size: source.bounds.size, nativeScale: source.windowScene?.screen.scale ?? 1)
        format.preferredRange = .standard
        var drew = false
        let image = UIGraphicsImageRenderer(size: source.bounds.size, format: format).image { _ in
            drew = source.drawHierarchy(in: CGRect(origin: .zero, size: source.bounds.size), afterScreenUpdates: false)
        }
        guard drew, let picture = image.cgImage else { return nil }
        let snapshot = UIImageView(image: image)
        snapshot.isUserInteractionEnabled = false
        snapshot.accessibilityElementsHidden = true
        snapshot.frame = container.bounds
        snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.insertSubview(snapshot, at: 0)
        coveredWindow = source
        frozenImage = picture
        return { snapshot.removeFromSuperview() }
    }

    func discardCapture() {
        frozenImage = nil
        coveredWindow = nil
    }

    func show(_ observer: SwiftSimDeliveryFeedbackObserver) {
        guard let source = sourceWindow, let window = prepareWindow(source) else { return }
        if let container = window.rootViewController, host == nil {
            let host = UIHostingController(rootView: SwiftSimDeliveryFeedbackOverlay(observer: observer, window: window))
            host.view.backgroundColor = .clear
            host.view.frame = container.view.bounds
            host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.addChild(host)
            container.view.addSubview(host.view)
            host.didMove(toParent: container)
            self.host = host
        }
        window.isHidden = false
    }

    private func prepareWindow(_ source: UIWindow) -> UIWindow? {
        guard let scene = source.windowScene else { return nil }
        if let window, self.source === source { return window }
        hide()
        let window = UIWindow(windowScene: scene)
        window.windowLevel = source.windowLevel + 1
        window.isUserInteractionEnabled = false
        window.accessibilityElementsHidden = true
        window.backgroundColor = .clear
        window.overrideUserInterfaceStyle = source.traitCollection.userInterfaceStyle
        let container = UIViewController()
        container.view.backgroundColor = .clear
        window.rootViewController = container
        self.window = window
        self.source = source
        return window
    }

    func hide() {
        window?.isHidden = true
        window?.rootViewController = nil
        host = nil
        window = nil
        source = nil
    }
}

private struct SwiftSimDeliveryFeedbackOverlay: View {
    @ObservedObject var observer: SwiftSimDeliveryFeedbackObserver
    weak var window: UIWindow?
    @State private var active = true

    var body: some View {
        Group {
            if let state = observer.presentation {
                SwiftSimDeliveryFeedbackEffect(state: state,
                    onFinished: { observer.finishPresentation(requestID: state.requestID, sequence: state.sequence) },
                    onContact: { observer.revealAtContact(requestID: state.requestID, sequence: state.sequence) },
                    onDiscardCover: { observer.discardCover(requestID: state.requestID, sequence: state.sequence) },
                    canRipple: observer.frozenImage != nil, frozenImage: observer.frozenImage, activeOverride: active)
                    .id(state.requestID)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIScene.didActivateNotification)) { event in
            if event.object as? UIScene === window?.windowScene { active = true }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIScene.willDeactivateNotification)) { event in
            if event.object as? UIScene === window?.windowScene { active = false }
        }
    }
}
#endif
#endif
