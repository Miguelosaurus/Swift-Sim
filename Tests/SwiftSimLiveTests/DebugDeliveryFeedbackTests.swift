#if DEBUG
import Foundation
import Testing
import SwiftUI
import InjectionBundle
@testable import SwiftSimLive

private func event(_ id: String, _ sequence: Int, _ phase: String, digest: String = String(repeating: "a", count: 64)) -> [AnyHashable: Any] {
    ["schema_version": 1, "request_id": id, "patch_digest": digest,
     "baseline_revision": 4, "sequence": sequence, "phase": phase]
}

@Test
func reloadOutlineStartsAtTheTopAndTravelsClockwise() throws {
    let bounds = CGRect(x: 0, y: 0, width: 402, height: 874)
    let path = SwiftSimReloadPerimeter().path(in: bounds)
    let top = try #require(path.trimmedPath(from: 0, to: 0.001).currentPoint)
    let right = try #require(path.trimmedPath(from: 0, to: 0.25).currentPoint)
    let bottom = try #require(path.trimmedPath(from: 0, to: 0.5).currentPoint)
    let left = try #require(path.trimmedPath(from: 0, to: 0.75).currentPoint)
    #expect(abs(top.y) < 1 && top.x > bounds.midX)
    #expect(abs(right.x - bounds.maxX) < 1 && abs(right.y - bounds.midY) < 2)
    #expect(abs(bottom.x - bounds.midX) < 2 && abs(bottom.y - bounds.maxY) < 1)
    #expect(abs(left.x) < 1 && abs(left.y - bounds.midY) < 2)
    #expect(SwiftSimReloadPerimeter().path(in: .zero).isEmpty)
}

@Test
func glassLensGrowsFromTheTop() {
    let bounds = CGRect(x: 0, y: 0, width: 402, height: 874)
    let lens = SwiftSimReloadLens(progress: 0).path(in: bounds)
    #expect(lens.contains(CGPoint(x: bounds.midX, y: 5)))
    #expect(!lens.contains(CGPoint(x: bounds.midX, y: 50)))
    #expect(SwiftSimReloadLens(progress: 1).path(in: bounds).contains(CGPoint(x: 1, y: 873)))
}

private func state(_ phase: SwiftSimDeliveryFeedbackState.Phase) -> SwiftSimDeliveryFeedbackState {
    SwiftSimDeliveryFeedbackState(requestID: UUID().uuidString, patchDigest: String(repeating: "a", count: 64),
        baselineRevision: 4, sequence: 1, phase: phase, revision: phase == .refreshed ? 5 : nil)
}

@Test
func preparationAndApplicationConsumeNoneOfTheOriginalSweep() {
    var timeline = SwiftSimReloadVisualTimeline()
    for phase: SwiftSimDeliveryFeedbackState.Phase in [.preparing, .receiving, .applying, .waitingForRefresh] {
        for tick in 0..<1_800 {
            let sample = timeline.sampled(at: Double(tick) / 60, ready: true, state: state(phase))
            #expect(sample.frame.reveal == 0 && sample.frame.waveProgress == nil)
            timeline = sample.timeline
        }
    }
    let refreshed = state(.refreshed)
    var sample = timeline.sampled(at: 120, ready: true, state: refreshed)
    #expect(sample.frame.reveal == 0 && sample.frame.waveProgress == nil)
    for tick in 1...84 {
        sample = sample.timeline.sampled(at: 120 + Double(tick) / 60, ready: true, state: refreshed)
        #expect(abs(sample.frame.reveal - Double(tick) / 84) < 0.000001)
        if tick < 84 { #expect(sample.frame.waveProgress == nil) }
    }
    #expect(sample.frame.waveProgress == 0)
}

@Test
func rippleStartsAtZeroAfterReceiptAndNeverSkipsThroughAStall() {
    let confirmed = state(.refreshed)
    var timeline = SwiftSimReloadVisualTimeline()
    for now in [100.0, 101, 102.8] {
        let sample = timeline.sampled(at: now, ready: false, state: confirmed)
        #expect(sample.frame.waveProgress == nil && sample.timeline.elapsed == 0)
        timeline = sample.timeline
    }
    let first = timeline.sampled(at: 103, ready: true, state: confirmed)
    #expect(first.frame.reveal == 0 && first.frame.waveProgress == nil)
    let stalled = first.timeline.sampled(at: 110, ready: true, state: confirmed)
    #expect(stalled.frame.reveal < 0.07 && stalled.frame.waveProgress == nil)
    timeline = stalled.timeline
    var completed = false
    for tick in 1...240 {
        let sample = timeline.sampled(at: 110 + Double(tick) / 60, ready: true, state: confirmed)
        if sample.frame.finished { completed = true; break }
        timeline = sample.timeline
    }
    #expect(completed)
}

@Test
func unavailableDrawablesCannotConsumeTheSweepOrReachTheTerminalFrame() {
    let confirmed = state(.refreshed)
    var timeline = SwiftSimReloadVisualTimeline().sampled(at: 0, ready: true, state: confirmed).timeline
    for tick in 1...1_800 { timeline = timeline.paused(at: Double(tick) / 60) }
    #expect(timeline.elapsed == 0)
    let recovered = timeline.sampled(at: 30 + 1.0 / 60, ready: true, state: confirmed)
    #expect(abs(recovered.frame.reveal - 1.0 / 84) < 0.000001)
    #expect(recovered.frame.waveProgress == nil && !recovered.frame.finished)
}

@Test @MainActor
func lateReceiptCanReplaceAnUnconfirmedPresentationWithoutReplayingThePatch() {
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter(), holdFrame: { nil })
    let id = UUID().uuidString
    observer.receive(event(id, 1, "receiving"))
    observer.receive(event(id, 2, "applying"))
    observer.markPresentationUnconfirmed(requestID: id, sequence: 1)
    #expect(observer.presentation?.phase == .applying)
    observer.markPresentationUnconfirmed(requestID: id, sequence: 2)
    #expect(observer.presentation?.phase == .failed)
    #expect(observer.reducer.current?.phase == .applying)
    var receipt = event(id, 3, "refreshed")
    receipt["applied"] = true; receipt["dynamic_replacements"] = 1
    receipt["refresh_acknowledged"] = true; receipt["revision"] = 5
    observer.receive(receipt)
    #expect(observer.presentation?.phase == .refreshed)
}

@Test
func feedbackRequiresAReceivedRequestAndItsActualCompleteReceipt() {
    var reducer = SwiftSimDeliveryFeedbackReducer()
    func consume(_ info: [AnyHashable: Any]) -> Bool { reducer.consume(info) }
    let id = UUID().uuidString
    #expect(!consume(event(id, 1, "queued")))
    #expect(!consume(event(id, 2, "refreshed")))
    #expect(reducer.current == nil)
    #expect(consume(event(id, 3, "receiving")))
    #expect(consume(event(id, 4, "applying")))
    #expect(consume(event(id, 5, "waiting-for-refresh")))
    var success = event(id, 6, "refreshed")
    success["applied"] = true; success["dynamic_replacements"] = 1
    success["refresh_acknowledged"] = true; success["revision"] = 5
    for (key, bad) in [("applied", false), ("dynamic_replacements", 0), ("refresh_acknowledged", false), ("revision", 4)] as [(String, Any)] {
        var missing = success; missing[key] = bad
        #expect(!consume(missing))
        #expect(reducer.current?.phase == .waitingForRefresh)
    }
    #expect(consume(success))
    #expect(reducer.current?.phase == .refreshed)
    #expect(!consume(event(id, 7, "failed")))
}

@Test
func completeObjectiveCOnlyReceiptsStartTheRippleWithoutSwiftReplacements() {
    var reducer = SwiftSimDeliveryFeedbackReducer()
    func consume(_ info: [AnyHashable: Any]) -> Bool { reducer.consume(info) }
    let id = UUID().uuidString
    #expect(consume(event(id, 1, "receiving")))
    #expect(consume(event(id, 2, "applying")))
    #expect(!consume(event(UUID().uuidString, 3, "preparing")))
    var receipt = event(id, 4, "refreshed")
    receipt["applied"] = true
    receipt["dynamic_replacements"] = 0
    receipt["replacement_proof_version"] = 3
    receipt["represented_replacements"] = 1
    receipt["refresh_acknowledged"] = true
    receipt["revision"] = 5
    #expect(!consume(receipt))
    receipt["complete_replacement_coverage"] = true
    #expect(consume(receipt))
    #expect(reducer.current?.phase == .refreshed)
}

@Test
func staleAndForeignFeedbackCannotChangeCurrentPresentation() {
    var reducer = SwiftSimDeliveryFeedbackReducer()
    func consume(_ info: [AnyHashable: Any]) -> Bool { reducer.consume(info) }
    let a = UUID().uuidString; let b = UUID().uuidString
    #expect(consume(event(a, 1, "receiving")))
    #expect(consume(event(a, 2, "applying")))
    #expect(!consume(event(a, 1, "receiving")))
    #expect(consume(event(b, 3, "receiving")))
    #expect(!consume(event(a, 4, "failed")))
    #expect(!consume(event(b, 4, "applying", digest: String(repeating: "b", count: 64))))
    #expect(consume(event(b, 5, "applying")))
    #expect(!consume(event(b, 6, "receiving")))
    #expect(reducer.current?.requestID == b)
    #expect(reducer.current?.phase == .applying)
}

@MainActor
@Test
func pacingOnlyConfirmsAfterTheObserverAdmitsTheNativeReceipt() throws {
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter(), holdFrame: { nil })
    let id = UUID().uuidString
    observer.receive(event(id, 1, "receiving"))
    observer.receive(event(id, 2, "applying"))
    observer.receive(event(id, 3, "waiting-for-refresh"))
    var receipt = event(id, 4, "refreshed")
    observer.receive(receipt)
    let waiting = try #require(observer.presentation)
    #expect(waiting.phase == .waitingForRefresh)
    var timeline = SwiftSimReloadVisualTimeline()
    for tick in 0..<120 {
        let sample = timeline.sampled(at: Double(tick) / 60, ready: true,
            state: waiting)
        #expect(sample.frame.waveProgress == nil)
        timeline = sample.timeline
    }
    receipt["applied"] = true
    receipt["dynamic_replacements"] = 1
    receipt["refresh_acknowledged"] = true
    receipt["revision"] = 5
    observer.receive(receipt)
    let confirmed = try #require(observer.presentation)
    #expect(confirmed.phase == .refreshed)
    var startedWave = false
    for tick in 120..<240 {
        let sample = timeline.sampled(at: Double(tick) / 60, ready: true,
            state: confirmed)
        startedWave = startedWave || sample.frame.waveProgress != nil
        timeline = sample.timeline
    }
    #expect(startedWave)
    observer.dismissPresentation(requestID: id, sequence: 4)
}

@MainActor
@Test
func aFastApplyRevealsTheCapturedScreenAtFirstRippleFrame() throws {
    let center = NotificationCenter()
    var contentHasChanged = false
    var holdingOldScreen = false
    var releases = 0
    let observer = SwiftSimDeliveryFeedbackObserver(center: center, holdFrame: {
        #expect(!contentHasChanged)
        holdingOldScreen = true
        return { holdingOldScreen = false; releases += 1 }
    })
    func post(_ info: [AnyHashable: Any]) {
        center.post(name: Notification.Name("SWIFT_SIM_LIVE_DELIVERY_FEEDBACK"), object: nil, userInfo: info)
    }
    let id = UUID().uuidString
    // Both phases can arrive in the same run-loop turn on a warm connection.
    post(event(id, 1, "receiving"))
    post(event(id, 2, "applying"))
    contentHasChanged = true
    #expect(observer.hasHeldFrame && holdingOldScreen)
    post(event(id, 3, "waiting-for-refresh"))
    var receipt = event(id, 4, "refreshed")
    receipt["applied"] = true
    receipt["dynamic_replacements"] = 1
    receipt["refresh_acknowledged"] = true
    receipt["revision"] = 5
    post(receipt)

    let state = try #require(observer.presentation)
    #expect(state.phase == .refreshed)
    var timeline = SwiftSimReloadVisualTimeline()
    var sawWave = false
    for tick in 0..<360 {
        let sample = timeline.sampled(at: Double(tick) / 60, ready: true,
            state: state)
        timeline = sample.timeline
        if !sawWave, sample.frame.waveProgress != nil {
            #expect(sample.frame.waveProgress == 0)
            #expect(tick >= 84)
            observer.revealAtContact(requestID: UUID().uuidString, sequence: state.sequence)
            observer.revealAtContact(requestID: id, sequence: state.sequence - 1)
            #expect(holdingOldScreen, "An old renderer callback cannot uncover the app")
            observer.revealAtContact(requestID: id, sequence: state.sequence)
            #expect(!observer.hasHeldFrame && !holdingOldScreen)
            #expect(observer.presentation?.requestID == id, "The ripple persists after the cover is removed")
            sawWave = true
        } else {
            #expect(holdingOldScreen == !sawWave)
        }
        if sample.frame.finished {
            observer.finishPresentation(requestID: id, sequence: state.sequence)
            break
        }
    }
    #expect(sawWave)
    #expect(!observer.hasHeldFrame && !holdingOldScreen && releases == 1)
    #expect(observer.presentation == nil)
}

@MainActor
@Test
func aSecondAdmittedEditDoesNotUncoverTheFirstEditMidRipple() {
    let first = UUID().uuidString
    let second = UUID().uuidString
    var captures = 0
    var releases = 0
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter(), holdFrame: {
        captures += 1
        return { releases += 1 }
    })
    func receipt(_ request: String, _ sequence: Int) -> [AnyHashable: Any] {
        var info = event(request, sequence, "refreshed")
        info["applied"] = true
        info["dynamic_replacements"] = 1
        info["refresh_acknowledged"] = true
        info["revision"] = 5
        return info
    }
    observer.receive(event(first, 1, "receiving"))
    observer.receive(event(first, 2, "applying"))
    observer.receive(receipt(first, 3))
    observer.receive(event(second, 4, "receiving"))
    observer.receive(event(second, 5, "applying"))
    observer.finishPresentation(requestID: first, sequence: 3)
    #expect(observer.hasHeldFrame && captures == 1 && releases == 0)
    observer.receive(receipt(second, 6))
    observer.finishPresentation(requestID: second, sequence: 6)
    #expect(!observer.hasHeldFrame && releases == 1)
}

@MainActor
@Test
func aRendererFailureReleasesOnlyTheConfirmedCoverAndLeavesUpdatedStatusVisible() {
    let id = UUID().uuidString
    var releases = 0
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter(), holdFrame: { { releases += 1 } })
    observer.receive(event(id, 1, "receiving"))
    observer.receive(event(id, 2, "applying"))
    observer.discardCover(requestID: id, sequence: 2)
    #expect(observer.hasHeldFrame)
    var receipt = event(id, 3, "refreshed")
    receipt["applied"] = true
    receipt["dynamic_replacements"] = 1
    receipt["refresh_acknowledged"] = true
    receipt["revision"] = 5
    observer.receive(receipt)
    observer.discardCover(requestID: id, sequence: 2)
    #expect(observer.hasHeldFrame)
    observer.discardCover(requestID: id, sequence: 3)
    #expect(!observer.hasHeldFrame && releases == 1)
    #expect(observer.presentation?.phase == .refreshed)
}

@MainActor
@Test
func feedbackAndPresentationDismissalDoNotAdvanceTheHostRevisionOrFabricateSuccess() {
    _ = Text("Host content").swiftSimLive()
    let before = InjectionClientExecutionState() as? [String: Any] ?? [:]
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter())
    let id = UUID().uuidString
    observer.receive(event(id, 1, "receiving"))
    observer.receive(event(id, 2, "applying"))
    observer.dismissPresentation(requestID: id, sequence: 1)
    #expect(observer.presentation?.phase == .applying)
    observer.dismissPresentation(requestID: id, sequence: 2)
    #expect(observer.presentation == nil)
    #expect(observer.reducer.current?.phase == .applying)
    let after = InjectionClientExecutionState() as? [String: Any] ?? [:]
    #expect(after["root_revision"] as? Int == before["root_revision"] as? Int)
    #expect(after["root_ready"] as? Bool == before["root_ready"] as? Bool)
}
#endif

#if DEBUG
@MainActor
@Test
func legacyPreparationDoesNotPresentUntilThePhoneAdmitsThePatch() {
    let observer = SwiftSimDeliveryFeedbackObserver(center: NotificationCenter(), holdFrame: { nil })
    let id = UUID().uuidString
    var preparing = event(id, 1, "preparing", digest: String(repeating: "0", count: 64))
    preparing["estimate_ms"] = 2_400
    observer.receive(preparing)
    #expect(observer.presentation == nil && !observer.hasHeldFrame)
    observer.receive(event(id, 2, "receiving"))
    #expect(observer.presentation?.phase == .receiving)
    #expect(observer.presentation?.patchDigest == String(repeating: "a", count: 64))
}
#endif
