import Combine
import LocalAuthentication
import XCTest
import UserNotifications
@testable import SwiftSimCompanion

final class ActivityTests: XCTestCase {
    private func event(_ id: String = "event-1", sequence: Int = 1, buildID: String? = nil, kind: String = "build-ready") -> [String: Any] {
        var value: [String: Any] = ["id": id, "sequence": sequence, "kind": kind, "title": "Build ready", "message": "Open this build to install it.", "createdAt": "2026-10-30T12:00:00.000Z", "state": "ready"]
        if let buildID { value["buildId"] = buildID }
        return value
    }
    private func feed(_ events: [[String: Any]], macID: String = "installation-one") throws -> Data {
        try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "events": events, "cursor": events.compactMap { $0["sequence"] as? Int }.max() ?? 0, "installationId": macID, "notificationStatus": ["configured": false]])
    }
    private func response(_ request: URLRequest) -> HTTPURLResponse { HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)! }
    private func defaults() -> (UserDefaults, String) {
        let name = "ActivityTests.\(UUID().uuidString)"
        return (UserDefaults(suiteName: name)!, name)
    }

    @MainActor
    func testNewTestingNotificationReplacesAnOpenOldRequestWithTheExactPendingRequest() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let oldID = UUID().uuidString.lowercased()
        let newID = UUID().uuidString.lowercased()
        let macID = "installation-one"
        let item = AppTestingRequest(id: newID, app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending")
        let transport = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            XCTAssertEqual(request.httpMethod, "GET")
            if request.url?.lastPathComponent == "activity" {
                return (try self.feed([]), self.response(request))
            }
            XCTAssertEqual(request.url?.lastPathComponent, newID)
            let requestObject = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item))
            let data = try JSONSerialization.data(withJSONObject: ["request": requestObject, "macID": macID, "maximumSeconds": 3600])
            return (data, self.response(request))
        })
        let pairing = PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!)
        let session = SessionStore(activity: transport, initialPairedMac: pairing)
        session.isAppTestingPresented = true
        session.appTestingTarget = AppTestingPushTarget(userInfo: ["appTestingRequestId": oldID, "macID": macID])
        let target = try XCTUnwrap(AppTestingPushTarget(userInfo: ["appTestingRequestId": newID, "macID": macID]))

        await session.openTestingNotification(target)

        XCTAssertTrue(session.isAppTestingPresented)
        XCTAssertEqual(session.appTestingTarget, target)
        XCTAssertEqual(session.appTestingBundleID, item.app)
        XCTAssertNil(session.appTestingAutoAllowRequestID)
    }

    @MainActor
    func testNotificationTapOpensTheRequestAndWaitsForAllowInCompanion() async throws {
        try await checkTestingEntry(.notification)
    }

    @MainActor
    func testInAppTestWithAgentAuthenticatesWithRunnerReady() async throws {
        try await checkTestingEntry(.inApp)
    }

    @MainActor
    func testColdAllowNotificationWaitsForForegroundPresentation() async throws {
        try await checkTestingEntry(.coldAllow)
    }

    @MainActor
    func testWarmAllowNotificationWaitsForReactivation() async throws {
        try await checkTestingEntry(.warmAllow)
    }

    private enum TestingEntry { case notification, inApp, coldAllow, warmAllow }

    @MainActor
    private func checkTestingEntry(_ entry: TestingEntry) async throws {
        let (storage, name) = defaults()
        defer { storage.removePersistentDomain(forName: name) }
        let macID = "installation-one"
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 10)
        let notifications = CompanionNotifications(defaults: storage)
        var steps: [String] = []
        let center = ActivityCenter(defaults: storage, notifications: notifications, transport: { request in
            if request.httpMethod == "POST" {
                XCTAssertEqual(request.url?.lastPathComponent, item.id)
                steps.append("approved")
                return try self.receipt(request, item: item)
            }
            if let ready = self.testingRunnerResponse(request) { return ready }
            if request.url?.path.contains("/app-testing/") == true {
                XCTAssertEqual(request.url?.lastPathComponent, entry == .inApp ? "pending" : item.id)
                let requestObject = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item))
                let data = try JSONSerialization.data(withJSONObject: ["request": requestObject, "macID": macID, "maximumSeconds": 3600])
                return (data, self.response(request))
            }
            return (try self.feed([]), self.response(request))
        })
        let pairing = PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!)
        let action = entry == .notification ? UNNotificationDefaultActionIdentifier : CompanionNotificationDelegate.allowTestingAction
        let payload = ["appTestingRequestId": item.id, "macID": macID]
        let target = try XCTUnwrap(CompanionNotificationDelegate.testingTarget(userInfo: payload, action: action))
        XCTAssertNil(CompanionNotificationDelegate.testingTarget(userInfo: payload, action: UNNotificationDismissActionIdentifier))
        if entry == .coldAllow { notifications.receivedTesting(target) }
        let session = SessionStore(activity: center, initialPairedMac: pairing)
        let presented = expectation(description: "Exact testing screen selected")
        let presentation = session.$isAppTestingPresented.dropFirst().first(where: { $0 }).sink { _ in presented.fulfill() }
        defer { presentation.cancel() }
        if entry == .inApp {
            center.connect(to: pairing)
            session.showTesting(for: item.app, named: item.name)
        } else if entry != .coldAllow {
            notifications.receivedTesting(target)
        }
        await fulfillment(of: [presented], timeout: 2)
        XCTAssertEqual(session.appTestingBundleID, item.app)
        XCTAssertEqual(session.appTestingAutoAllowRequestID, entry == .coldAllow || entry == .warmAllow ? item.id : nil)
        XCTAssertEqual(session.appTestingTarget, entry == .inApp ? nil : target)
        let resolved = try await center.testingRequest(id: session.appTestingTarget?.requestID, app: session.appTestingBundleID,
                                                       expectedMacID: session.appTestingTarget?.macID)
        let resolvedItem = try XCTUnwrap(resolved.request)
        do {
            _ = try await center.approveTesting(resolvedItem, macID: macID, isPresented: { false }, authenticate: { _ in
                XCTFail("Pending scene activation must not start device authentication")
                return false
            }) { _ in XCTFail("An inactive presentation must not advance approval") }
            XCTFail("Wait for a foreground presentation")
        } catch ActivityCenter.TestingApprovalError.presentationInactive {}
        XCTAssertTrue(steps.isEmpty)
        _ = try await center.approveTesting(resolvedItem, macID: macID, isPresented: { true }, authenticate: { _ in
            steps.append("authenticated")
            return true
        }) { _ in }
        XCTAssertEqual(steps, ["authenticated", "approved"])
    }

    private func testingRunnerResponse(_ request: URLRequest, ready: Bool = true) -> (Data, HTTPURLResponse)? {
        guard request.httpMethod == "GET", request.url?.query()?.contains("runnerMinutes=") == true else { return nil }
        let outcome = ready ? "runner-ready" : "runner-preparation-required"
        return (Data(#"{"macID":"installation-one","outcome":"\#(outcome)"}"#.utf8), response(request))
    }

    private func receipt(_ request: URLRequest, item: AppTestingRequest, state: String = "approved") throws -> (Data, HTTPURLResponse) {
        var details = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(item)) as? [String: Any])
        details["state"] = state
        let data = try JSONSerialization.data(withJSONObject: ["macID": "installation-one", "request": details,
            "outcome": "request-\(state)", "maximumSeconds": 3600])
        return (data, response(request))
    }

    @MainActor
    func testLostApprovalReplyChecksExactReceiptOnceWithoutReposting() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 30)
        var steps: [String] = []
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if request.url?.lastPathComponent == "activity" { return (try self.feed([]), self.response(request)) }
            XCTAssertEqual(request.url?.lastPathComponent, item.id)
            if let ready = self.testingRunnerResponse(request) { return ready }
            if request.httpMethod == "POST" {
                steps.append("post")
                throw URLError(.networkConnectionLost)
            }
            steps.append("read")
            return try self.receipt(request, item: item, state: "consumed")
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let confirmed = try await center.approveTesting(item, macID: "installation-one", isPresented: { true },
            authenticate: { _ in steps.append("auth"); return true }) { _ in }
        XCTAssertEqual(confirmed.state, "consumed")
        XCTAssertEqual(steps, ["auth", "post", "read"])
    }

    @MainActor
    func testInterruptedStopRequiresMatchingTerminalReceiptWithoutSendingAnotherStop() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "consumed", minutes: 10)
        for state in ["consumed", "closed", "cancelled"] {
            var operations: [String] = []
            let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
                if request.url?.lastPathComponent == "activity" { return (try self.feed([]), self.response(request)) }
                XCTAssertEqual(request.url?.lastPathComponent, item.id)
                operations.append(request.httpMethod ?? "")
                if request.httpMethod == "POST" { throw URLError(.timedOut) }
                return try self.receipt(request, item: item, state: state)
            })
            center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
            await center.refresh()
            do {
                try await center.cancelTesting(item, macID: "installation-one")
                XCTAssertNotEqual(state, "consumed")
            } catch let error as URLError {
                XCTAssertEqual(state, "consumed")
                XCTAssertEqual(error.code, .timedOut)
            }
            XCTAssertEqual(operations, ["POST", "GET"])
        }
    }

    @MainActor
    func testApprovalRejectsMismatchedDurationAppStateAndMissingReceipt() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 30)
        for scenario in ["duration", "app", "state", "missing", "lost"] {
            let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
                if request.url?.lastPathComponent == "activity" { return (try self.feed([]), self.response(request)) }
                if let ready = self.testingRunnerResponse(request) { return ready }
                if scenario == "missing" {
                    return (Data(#"{"macID":"installation-one","outcome":"request-approved"}"#.utf8), self.response(request))
                }
                if scenario == "lost", request.httpMethod == "POST" { throw URLError(.timedOut) }
                let other = AppTestingRequest(id: item.id, app: scenario == "app" ? "dev.other.app" : item.app,
                    name: item.name, expiresAt: item.expiresAt, state: "pending",
                    minutes: ["duration", "lost"].contains(scenario) ? 60 : item.minutes)
                return try self.receipt(request, item: other, state: scenario == "state" ? "pending" : "approved")
            })
            center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
            await center.refresh()
            do {
                _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true },
                    authenticate: { _ in true }) { _ in }
                XCTFail("Invalid receipt confirmed: \(scenario)")
            } catch let error as URLError {
                XCTAssertEqual(error.code, scenario == "lost" ? .timedOut : .badServerResponse)
            }
        }
    }

    @MainActor
    func testTestingNotificationJoinsFirstFeedAndAllowSharesOnlyAnInFlightProbe() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 10)
        var feeds = 0
        var probes = 0
        var releaseFeed: CheckedContinuation<Void, Never>?
        var releaseProbe: CheckedContinuation<Void, Never>?
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if request.url?.lastPathComponent == "activity" {
                feeds += 1
                if feeds == 1 { await withCheckedContinuation { releaseFeed = $0 } }
                return (try self.feed([]), self.response(request))
            }
            if let ready = self.testingRunnerResponse(request) {
                probes += 1
                if probes == 1 { await withCheckedContinuation { releaseProbe = $0 } }
                return ready
            }
            return try self.receipt(request, item: item, state: request.httpMethod == "POST" ? "approved" : "pending")
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        let poll = Task { await center.refresh() }
        while releaseFeed == nil { await Task.yield() }
        Task { @MainActor in releaseFeed?.resume() }
        let lookup = try await center.testingRequest(id: item.id, expectedMacID: "installation-one")
        await poll.value
        XCTAssertEqual(lookup.request, item)
        XCTAssertEqual(feeds, 1)

        let preview = Task { try await center.testingRunnerState(item, macID: "installation-one") }
        while releaseProbe == nil { await Task.yield() }
        preview.cancel()
        Task { @MainActor in releaseProbe?.resume() }
        let result = try await center.approveTesting(item, macID: "installation-one", isPresented: { true },
            authenticate: { _ in true }) { _ in }
        _ = await preview.result
        XCTAssertTrue(result.isApproved)
        XCTAssertEqual(probes, 1)
        _ = try await center.testingRunnerState(item, macID: "installation-one")
        XCTAssertEqual(probes, 2)
    }

    @MainActor
    func testTestingApprovalOnlyPostsAfterDeviceAuthenticationSucceeds() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: "00000000-0000-0000-0000-000000000001", app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 30)
        var stages: [String] = []
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if let ready = self.testingRunnerResponse(request) { return ready }
            if request.httpMethod == "POST" {
                stages.append("post")
                XCTAssertEqual(request.url?.lastPathComponent, "00000000-0000-0000-0000-000000000001")
                let payload = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any]
                XCTAssertEqual(payload?["action"] as? String, "approve")
                XCTAssertEqual(payload?["minutes"] as? Int, 30)
                return try self.receipt(request, item: item)
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()

        for authenticate in [ { (_: String) async throws -> Bool in false },
                              { (_: String) async throws -> Bool in throw LAError(.userCancel) } ] {
            do {
                _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: authenticate) { stage in
                    XCTAssertNotEqual(stage, .sending)
                }
                XCTFail("A failed attempt cannot approve testing")
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {}
            XCTAssertEqual(stages, [])
        }

        _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: { app in
            XCTAssertEqual(app, "Fixture")
            stages.append("authenticate")
            return true
        }) { stage in
            if stage != .checking { stages.append(stage == .authenticating ? "prompt" : "sending") }
        }
        XCTAssertEqual(stages, ["prompt", "authenticate", "sending", "post"])
    }

    @MainActor
    func testTestingReadinessDistinguishesOldHelpersAndExpiredRequests() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        var outcome = "request-pending"
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            XCTAssertNotEqual(request.httpMethod, "POST")
            if request.url?.query()?.contains("runnerMinutes=60") == true {
                return (Data(#"{"macID":"installation-one","outcome":"\#(outcome)"}"#.utf8), self.response(request))
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 60)
        let authenticate: (String) async throws -> Bool = { _ in
            XCTFail("Approval must wait for an explicit runner readiness receipt")
            return true
        }

        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: authenticate) { _ in }
            XCTFail("A legacy status response needs the Mac helper update")
        } catch ActivityCenter.TestingApprovalError.helperUpdateRequired {}

        outcome = "no-pending-request"
        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: authenticate) { _ in }
            XCTFail("The Mac no longer has this request")
        } catch ActivityCenter.TestingApprovalError.expired {}
    }

    @MainActor
    func testTestingReadinessReportsActualGrantedRunnerDurationOnMismatch() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            XCTAssertNotEqual(request.httpMethod, "POST")
            if request.url?.query()?.contains("runnerMinutes=60") == true {
                return (Data(#"{"macID":"installation-one","outcome":"runner-duration-mismatch","runnerDurationMinutes":10}"#.utf8), self.response(request))
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 60)

        let state = try await center.testingRunnerState(item, macID: "installation-one")
        XCTAssertEqual(state, .durationMismatch(expiresAt: nil, actualMinutes: 10))
        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: { _ in
                XCTFail("Mismatched runner duration must not prompt for device auth")
                return true
            }) { _ in }
            XCTFail("Expected runnerDurationMismatch")
        } catch ActivityCenter.TestingApprovalError.runnerDurationMismatch(let actualMinutes) {
            XCTAssertEqual(actualMinutes, 10)
        }
    }

    @MainActor
    func testColdTestingPreparesBeforeAuthenticationAndRetriesApprovalWithoutReprompting() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let id = UUID().uuidString.lowercased()
        let item = AppTestingRequest(id: id, app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 30)
        var runnerReady = false
        var authentications = 0
        var posts = 0
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if let runner = self.testingRunnerResponse(request, ready: runnerReady) {
                XCTAssertEqual(request.url?.lastPathComponent, id)
                return runner
            }
            if request.httpMethod == "POST" {
                posts += 1
                if posts == 1 { throw URLError(.networkConnectionLost) }
                return try self.receipt(request, item: item)
            }
            if request.url?.lastPathComponent == id {
                var refreshed = item
                refreshed.expiresAt += 45
                let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(refreshed))
                let data = try JSONSerialization.data(withJSONObject: ["request": body, "macID": "installation-one", "maximumSeconds": 3600])
                return (data, self.response(request))
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let authenticate: (String) async throws -> Bool = { _ in authentications += 1; return true }

        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: authenticate) { _ in }
            XCTFail("A cold runner requires explicit preparation")
        } catch ActivityCenter.TestingApprovalError.runnerPreparationRequired {}
        XCTAssertEqual(authentications, 0)
        XCTAssertEqual(posts, 0)
        runnerReady = true
        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: authenticate) { _ in }
            XCTFail("The simulated first POST lost its connection")
        } catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }
        _ = try await center.approveTesting(item, macID: "installation-one", retry: true, isPresented: { true }, authenticate: authenticate) { _ in }
        XCTAssertEqual(authentications, 1)
        XCTAssertEqual(posts, 2)
    }

    @MainActor
    func testApprovalWaitsForTheKeyWindowAfterAuthentication() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let item = AppTestingRequest(id: UUID().uuidString.lowercased(), app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending", minutes: 30)
        var presented = true
        var authentications = 0
        var posts = 0
        var waits = 0
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if let ready = self.testingRunnerResponse(request) { return ready }
            if request.httpMethod == "POST" {
                XCTAssertTrue(presented)
                posts += 1
                return try self.receipt(request, item: item)
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let authenticate: (String) async throws -> Bool = { _ in
            authentications += 1
            presented = false
            return true
        }

        _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { presented },
                                            authenticate: authenticate, sleep: { _ in
            waits += 1
            presented = true
        }) { _ in }
        XCTAssertEqual(waits, 1)
        XCTAssertEqual(authentications, 1)
        XCTAssertEqual(posts, 1)

        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { presented },
                                                authenticate: authenticate, sleep: { _ in }) { _ in }
            XCTFail("Approval must stay on the presenting screen")
        } catch ActivityCenter.TestingApprovalError.presentationInactive {}
        XCTAssertEqual(posts, 1)
    }

    @MainActor
    func testRunnerPrecheckAndPostPreparationApprovalRetryTransientStartupAndKeepAuth() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let id = UUID().uuidString.lowercased()
        let initialExpiry = Date().timeIntervalSince1970 + 30
        let extendedExpiry = Date().timeIntervalSince1970 + 300
        let item = AppTestingRequest(id: id, app: "dev.fixture.app", name: "Fixture",
                                     expiresAt: initialExpiry, state: "pending", minutes: 10)
        var storedRequest = item
        var expiryUpdates: [TimeInterval] = []
        var readinessChecks = 0
        var authentications = 0
        var posts = 0
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if request.httpMethod == "GET", request.url?.query()?.contains("runnerMinutes=") == true {
                readinessChecks += 1
                // Check 1 (pre-check): cold with extended expiry. Check 2 (after return): briefly still cold. Check 3: ready.
                let outcome = readinessChecks < 3 ? "runner-preparation-required" : "runner-ready"
                if readinessChecks == 1 { storedRequest.expiresAt = extendedExpiry }
                let payload: [String: Any] = ["macID": "installation-one", "outcome": outcome, "expiresAt": storedRequest.expiresAt]
                return (try JSONSerialization.data(withJSONObject: payload), self.response(request))
            }
            if request.httpMethod == "POST" {
                posts += 1
                return try self.receipt(request, item: storedRequest)
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()

        let precheck = try await center.testingRunnerState(item, macID: "installation-one")
        XCTAssertEqual(precheck, .preparationRequired(expiresAt: extendedExpiry))

        let approved = try await center.approveTesting(
            item,
            macID: "installation-one",
            afterPreparation: true,
            isPresented: { true },
            authenticate: { _ in
                XCTAssertEqual(expiryUpdates, [extendedExpiry])
                authentications += 1
                return true
            },
            sleep: { _ in },
            onExpiry: { expiryUpdates.append($0) }
        ) { _ in }
        XCTAssertEqual(readinessChecks, 3)
        XCTAssertEqual(authentications, 1)
        XCTAssertEqual(posts, 1)
        XCTAssertEqual(approved.state, "approved")
        XCTAssertEqual(approved.expiresAt, extendedExpiry)
    }

    @MainActor
    func testTestingApprovalRejectsAnExpiredRequestOrAChangedPairing() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if let ready = self.testingRunnerResponse(request) { return ready }
            XCTAssertNotEqual(request.httpMethod, "POST")
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let id = UUID().uuidString.lowercased()
        let expired = AppTestingRequest(id: id, app: "dev.fixture.app", name: "Fixture", expiresAt: 1, state: "pending")
        do {
            _ = try await center.approveTesting(expired, macID: "installation-one", isPresented: { true }, authenticate: { _ in
                XCTFail("An expired request cannot prompt for authentication")
                return true
            }) { _ in XCTFail("An expired request cannot enter the sending stage") }
            XCTFail("An expired request cannot approve testing")
        } catch ActivityCenter.TestingApprovalError.expired {}

        let item = AppTestingRequest(id: id, app: expired.app, name: expired.name,
                                     expiresAt: Date().timeIntervalSince1970 + 60, state: "pending")
        do {
            _ = try await center.approveTesting(item, macID: "installation-one", isPresented: { true }, authenticate: { _ in
                center.connect(to: PairedMac(token: "other", baseURL: URL(string: "https://other.example")!))
                return true
            }) { XCTAssertNotEqual($0, .sending) }
            XCTFail("A changed pairing cannot approve testing")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .userAuthenticationRequired)
        }
    }

    @MainActor
    func testTestingApprovalRetryRecoversConsumedRequestAfterOriginalExpiry() async throws {
        let (store, name) = defaults()
        defer { store.removePersistentDomain(forName: name) }
        let id = UUID().uuidString.lowercased()
        let pending = AppTestingRequest(id: id, app: "dev.fixture.app", name: "Fixture", expiresAt: 1,
                                        state: "pending", minutes: 30)
        let consumed = AppTestingRequest(id: id, app: pending.app, name: pending.name,
                                         expiresAt: Date().timeIntervalSince1970 + 60, state: "consumed", minutes: 30)
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            XCTAssertEqual(request.httpMethod, "GET")
            if request.url?.lastPathComponent == "activity" {
                return (try self.feed([]), self.response(request))
            }
            XCTAssertEqual(request.url?.lastPathComponent, id)
            let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(consumed))
            let data = try JSONSerialization.data(withJSONObject: ["request": body, "macID": "installation-one", "maximumSeconds": 3600])
            return (data, self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let recovered = try await center.approveTesting(pending, macID: "installation-one", retry: true, isPresented: { true }, authenticate: { _ in
            XCTFail("Checking an existing session cannot prompt for a new approval")
            return true
        }) { XCTAssertEqual($0, .checking) }
        XCTAssertTrue(recovered.isApproved)
        XCTAssertEqual(recovered, consumed)
    }

    @MainActor
    func testActivePairingPollsLibraryWithoutAnyNotificationOrActivityEvent() async {
        let (storage, name) = defaults()
        defer { storage.removePersistentDomain(forName: name) }
        let refreshed = expectation(description: "Paired library refreshed")
        let center = ActivityCenter(defaults: storage, transport: { _ in
            throw URLError(.notConnectedToInternet)
        })
        center.onActivePoll = { refreshed.fulfill() }
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        center.setActive(true)
        await fulfillment(of: [refreshed], timeout: 2)
        center.setActive(false)
        XCTAssertTrue(center.events.isEmpty)
    }

    func testFeedRejectsMalformedEventsAndUnboundPayloads() throws {
        var invalid = event()
        invalid["id"] = "https://arbitrary.example/install?token=secret"
        let value = try JSONDecoder().decode(ActivityFeed.self, from: feed([invalid]))
        XCTAssertFalse(value.isValid)
        var updated = event()
        updated["updatedAt"] = "2026-10-30T12:05:00.000Z"
        let changed = try JSONDecoder().decode(ActivityFeed.self, from: feed([updated])).events[0]
        XCTAssertEqual(changed.date, SwiftSimISO8601.date(from: "2026-10-30T12:05:00.000Z"))
        XCTAssertNil(ActivityPushTarget(userInfo: ["eventId": "event-1", "url": "https://untrusted.example"]))
        XCTAssertNil(ActivityPushTarget(userInfo: ["eventId": "../bad?token=x", "macID": "installation-one"]))
        XCTAssertNotNil(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "installation-one"]))
        let preferences = ActivityPreferences()
        XCTAssertTrue(preferences.queued)
        XCTAssertTrue(preferences.buildReady)
        XCTAssertTrue(preferences.attention)
        XCTAssertTrue(preferences.hotReload)
        XCTAssertFalse(preferences.launchConfirmed)
        let legacyPreferences = try JSONDecoder().decode(ActivityPreferences.self, from: Data("{}".utf8))
        XCTAssertEqual(legacyPreferences, preferences)
    }

    @MainActor
    func testActivityPageRoutingPrefersExactBuildAndStaysWithinThePairedMac() throws {
        func app(_ build: String, name: String, owner: String?) -> ManagedApp {
            var value = ManagedApp(build: ManagedBuild(pending: DeviceBuildSession(
                id: build, token: "fixture", baseURL: URL(string: "https://paired.example")!)))
            value.displayName = name
            value.ownerPairingID = owner
            return value
        }
        let owned = app("old-build", name: "Renamed app", owner: "current-mac")
        let other = app("other-build", name: "Example", owner: "current-mac")
        let foreign = app("foreign-build", name: "Example", owner: "other-mac")
        var item = event(buildID: "old-build"); item["targetAppName"] = "Example"
        let exact = try JSONDecoder().decode(ActivityFeed.self, from: feed([item])).events[0]
        XCTAssertEqual(SessionStore.activityApp(for: exact, in: [other, foreign, owned], ownerPairingID: "current-mac")?.id, owned.id)

        item.removeValue(forKey: "buildId"); item["kind"] = "queued"
        let live = try JSONDecoder().decode(ActivityFeed.self, from: feed([item])).events[0]
        XCTAssertEqual(SessionStore.activityApp(for: live, in: [foreign, other], ownerPairingID: "current-mac")?.id, other.id)
        XCTAssertNil(SessionStore.activityApp(for: live, in: [foreign], ownerPairingID: "current-mac"))
        let duplicate = app("duplicate-build", name: "Example", owner: "current-mac")
        XCTAssertNil(SessionStore.activityApp(for: live, in: [other, duplicate], ownerPairingID: "current-mac"))
    }

    @MainActor
    func testLiveNotificationTapOpensTheAuthenticatedAppPageAndClearsAnOldDetailSheet() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: store)
        var item = event(kind: "queued"); item["targetAppName"] = "Example"
        let center = ActivityCenter(defaults: store, notifications: notifications, transport: { request in
            (try self.feed([item]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        center.selectedEvent = center.events.first
        center.isPresented = true
        var opened: [String?] = []
        center.onOpenEvent = { opened.append($0.targetAppName) }
        notifications.received(try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "installation-one"])), foreground: false)
        await center.refresh()
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(opened, ["Example"])
        XCTAssertNil(center.selectedEvent)
        XCTAssertFalse(center.isPresented)
    }

    @MainActor
    func testProblemOpensItsExplanationInsteadOfTheAppPage() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var item = event(buildID: "build-one", kind: "attention")
        item["state"] = "failed"
        item["targetAppName"] = "Example"
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            (try self.feed([item]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        var openedApp = false
        center.onOpenEvent = { _ in openedApp = true }
        await center.open(try XCTUnwrap(center.events.first))
        XCTAssertFalse(openedApp)
        XCTAssertEqual(center.selectedEvent?.id, center.events.first?.id)
        XCTAssertTrue(center.isPresented)
    }

    @MainActor
    func testQueuedUpdateOpensItsAppPageWithoutLaunchingItsApp() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var item = event(buildID: "build-one", kind: "queued")
        item["requestId"] = "request-one"
        item["state"] = "waiting-for-device"
        item["targetAppName"] = "Example"
        item["launchURL"] = "example-debug://open"
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            (try self.feed([item]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        var openedBuild = false
        center.onOpenEvent = { _ in openedBuild = true }
        let queued = try XCTUnwrap(center.events.first)
        await center.open(queued)
        XCTAssertTrue(openedBuild)
        XCTAssertNil(center.selectedEvent)
        XCTAssertFalse(center.isPresented)
        XCTAssertEqual(queued.supportedLaunchURL?.absoluteString, "example-debug://open")
        for state in ["expired", "superseded", "unavailable"] {
            item["state"] = state
            let settled = try JSONDecoder().decode(ActivityFeed.self, from: feed([item])).events[0]
            XCTAssertFalse(settled.canApplyQueuedChange)
            XCTAssertNotEqual(settled.statusLabel, "Queued")
        }
        for unsupported in ["file:///private/fixture", "itms-services://install", "example-debug://open?token=secret"] {
            item["launchURL"] = unsupported
            let invalid = try JSONDecoder().decode(ActivityFeed.self, from: feed([item]))
            XCTAssertFalse(invalid.isValid)
        }
    }

    func testSignedBuildProgressAndUnpreparedChangesNeverOfferTheNoInstallAppHandoff() throws {
        for state in ["queued", "preparing", "building", "delivering", "applying", "applied"] {
            var item = event(kind: "queued"); item["state"] = state
            item["buildId"] = "build-one"
            XCTAssertFalse(try JSONDecoder().decode(ActivityFeed.self, from: feed([item])).events[0].canApplyQueuedChange)
            item["requestId"] = "request-one"
            XCTAssertFalse(try JSONDecoder().decode(ActivityFeed.self, from: feed([item])).events[0].canApplyQueuedChange)
        }
        var ready = event(kind: "queued"); ready["state"] = "waiting-for-foreground"; ready["requestId"] = "request-one"
        XCTAssertTrue(try JSONDecoder().decode(ActivityFeed.self, from: feed([ready])).events[0].canApplyQueuedChange)
    }

    @MainActor
    func testInitialHistoryDoesNotBecomeUnreadAndNewEventsDedupeAcrossReopen() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var items = [event()]
        let mac = PairedMac(token: "fixture-token", baseURL: URL(string: "https://paired.example")!)
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-token")
            XCTAssertNil(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "token" }))
            return (try self.feed(items), self.response(request))
        })
        center.connect(to: mac)
        await center.refresh()
        XCTAssertEqual(center.unreadCount, 0)
        items.append(event("event-2", sequence: 2))
        await center.refresh(); await center.refresh()
        XCTAssertEqual(center.events.count, 2)
        XCTAssertEqual(center.unreadCount, 1)
        center.markAllRead()
        let restored = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in (Data("{\"removed\":true}".utf8), self.response(request)) })
        restored.connect(to: mac)
        XCTAssertEqual(restored.events.map(\.id), ["event-2", "event-1"])
        XCTAssertEqual(restored.unreadCount, 0)
        restored.connect(to: PairedMac(token: "rotated-token", baseURL: mac.baseURL))
        XCTAssertTrue(restored.events.isEmpty)
    }

    @MainActor
    func testNotificationTapResolvesOnlyAnAuthenticatedMatchingMacEvent() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: store)
        let center = ActivityCenter(defaults: store, notifications: notifications, transport: { request in
            (try self.feed([self.event(buildID: "build-one")]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        var opened: [String] = []
        center.onOpenEvent = { opened.append($0.buildId ?? "missing-build") }
        notifications.received(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "foreign-installation", "buildId": "build-one"])!, foreground: false)
        await center.refresh()
        XCTAssertTrue(opened.isEmpty)
        // The push's optional build ID is not authority. The refreshed feed is.
        notifications.received(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "installation-one", "buildId": "different-build"])!, foreground: false)
        await center.refresh()
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(opened, ["build-one"])
        XCTAssertNil(notifications.pendingTap)
    }

    @MainActor
    func testReadyBuildNotificationReplacesAnExpiredRequestedBuildWithTheExactBuild() async throws {
        let (defaults, name) = defaults()
        defer { defaults.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: defaults)
        let mac = PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!)
        var expiredEvent = event("old-event", sequence: 1, buildID: "build-130", kind: "queued")
        expiredEvent["state"] = "expired"
        let readyEvent = event("new-event", sequence: 2, buildID: "build-133")

        func statusData(build: String, expiresAt: String, installation: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: [
                "id": "build-\(build)", "state": "ready", "preserveData": true,
                "createdAt": "2026-11-28T00:00:00Z", "updatedAt": "2026-11-28T00:00:00Z", "expiresAt": expiresAt,
                "app": ["identity": "app-1", "name": "Example", "bundleIdentifier": "com.example.app",
                        "version": "1.0", "build": build, "teamID": "TEAM123"],
                "signing": ["method": "development", "deviceInstallable": true,
                            "updateSafe": "same-bundle-update", "warnings": []],
                "installation": ["state": installation, "requestedAt": "", "verifiedAt": "", "devices": []],
                "links": ["customScheme": "swift-sim://device-build/build-\(build)?token=build-token&base=https%3A%2F%2Fdelivery.example",
                          "universalLink": "", "installURL": ""],
            ])
        }

        let center = ActivityCenter(defaults: defaults, notifications: notifications, transport: { request in
            switch request.url?.path {
            case "/api/activity":
                return (try self.feed([expiredEvent, readyEvent]), self.response(request))
            case "/api/device-builds/build-133":
                XCTAssertEqual(request.httpMethod, "GET")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture")
                return (try statusData(build: "133", expiresAt: "2099-11-28T02:00:00Z", installation: "unknown"), self.response(request))
            default:
                XCTFail("Unexpected request path: \(request.url?.path ?? "")")
                throw URLError(.unsupportedURL)
            }
        })
        let store = SessionStore(activity: center, initialPairedMac: mac)
        center.connect(to: mac)
        store.currentDeviceBuild = DeviceBuildSession(id: "build-130", token: "old-token", baseURL: mac.baseURL)
        store.deviceBuildStatus = try JSONDecoder().decode(DeviceBuildStatus.self, from:
            statusData(build: "130", expiresAt: "2020-11-28T02:00:00Z", installation: "requested"))
        XCTAssertEqual(store.currentBuildInstallationState, .requested)
        XCTAssertNil(store.currentBuildInstallURL())

        let opened = expectation(description: "Build 133 presented")
        let observation = store.$currentDeviceBuild.sink { if $0?.id == "build-133" { opened.fulfill() } }
        defer { observation.cancel() }
        notifications.received(try XCTUnwrap(ActivityPushTarget(userInfo: [
            "eventId": "new-event", "macID": "installation-one", "buildId": "build-130",
        ])), foreground: false)
        await fulfillment(of: [opened], timeout: 2)
        XCTAssertEqual(store.deviceBuildStatus?.app.build, "133")
        XCTAssertEqual(store.currentBuildInstallationState, .unknown)
        XCTAssertNotNil(store.currentBuildInstallURL())
        XCTAssertFalse(store.isStartingInstallation)
        XCTAssertNil(notifications.pendingTap)
    }

    @MainActor
    func testOpeningStaleBuildRowRoutesCurrentEventToTheAppPageWithoutAnInstallHandoff() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var item = event(buildID: "build-one")
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            (try self.feed([item]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        let staleRow = try XCTUnwrap(center.events.first)
        item = event(sequence: 2, buildID: "build-one", kind: "queued")
        item["state"] = "expired"
        await center.refresh()
        var opened: ActivityEvent?
        center.onOpenEvent = { opened = $0 }
        await center.open(staleRow)
        XCTAssertEqual(opened?.state, "expired")
        XCTAssertFalse(opened?.canApplyQueuedChange ?? true)
        XCTAssertNil(center.selectedEvent)
    }

    @MainActor
    func testPushReceivedBeforePairingAndInitialFeedWaitsForAuthenticatedExactBuild() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: store)
        let target = try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "installation-one"]))
        notifications.received(target, foreground: false)
        let center = ActivityCenter(defaults: store, notifications: notifications, transport: { request in
            XCTAssertEqual(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "after" })?.value, "0")
            return (try self.feed([self.event(buildID: "exact-build")]), self.response(request))
        })
        var opened: [String] = []
        center.onOpenEvent = { opened.append($0.buildId ?? "missing-build") }
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh(fromBeginning: true)
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(opened, ["exact-build"])
        XCTAssertNil(notifications.pendingTap)
    }

    @MainActor
    func testPresentationDiagnosticsDistinguishPermissionFromBannerAndSummarySettings() {
        XCTAssertNil(CompanionNotifications.deliveryMessage(authorization: .denied, alerts: .disabled, style: .none, scheduled: .disabled))
        XCTAssertTrue(CompanionNotifications.deliveryMessage(authorization: .provisional, alerts: .enabled, style: .banner, scheduled: .disabled)?.contains("quietly") == true)
        XCTAssertTrue(CompanionNotifications.deliveryMessage(authorization: .authorized, alerts: .disabled, style: .banner, scheduled: .disabled)?.contains("Alerts are off") == true)
        let noBanner = CompanionNotifications.deliveryMessage(authorization: .authorized, alerts: .enabled, style: .none, scheduled: .disabled)
        XCTAssertTrue(noBanner?.contains("Banners are off") == true)
        XCTAssertTrue(noBanner?.contains("may still appear") == true)
        XCTAssertTrue(CompanionNotifications.deliveryMessage(authorization: .authorized, alerts: .enabled, style: .banner, scheduled: .enabled)?.contains("Scheduled Summary") == true)
        let allowed = CompanionNotifications.deliveryMessage(authorization: .authorized, alerts: .enabled, style: .banner, scheduled: .disabled)
        XCTAssertTrue(allowed?.contains("Alerts are enabled") == true)
        XCTAssertFalse(allowed?.contains("delivered successfully") == true)
    }

    @MainActor
    func testObservedPushMetadataIsBoundedPersistedAndScopedToThePairedMac() throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let time = Date(timeIntervalSince1970: 1_793_400_000)
        let notifications = CompanionNotifications(defaults: store, now: { time })
        let foreground = try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": String(repeating: "a", count: 64), "macID": "installation-one"]))
        let tapped = try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": String(repeating: "b", count: 64), "macID": "other-installation"]))
        notifications.received(foreground, foreground: true)
        notifications.received(tapped, foreground: false)
        let restored = CompanionNotifications(defaults: store, now: { time })
        restored.recordPresentation(authorization: .authorized, alerts: .enabled, style: .banner, scheduled: .disabled)
        let local = try XCTUnwrap(restored.diagnostics)
        XCTAssertEqual(local.lastForegroundReceipt?.eventId, String(repeating: "a", count: 64))
        XCTAssertEqual(local.lastTap?.eventId, String(repeating: "b", count: 64))
        XCTAssertEqual(local.lastForegroundReceipt?.observedAt, time.ISO8601Format())
        XCTAssertNil(restored.pendingTap, "An old tap observation must not replay navigation after relaunch.")
        let paired = local.scoped(to: "installation-one")
        XCTAssertEqual(paired.lastForegroundReceipt?.eventId, String(repeating: "a", count: 64))
        XCTAssertNil(paired.lastTap)
        XCTAssertNil(local.scoped(to: nil).lastForegroundReceipt)
        XCTAssertNil(local.scoped(to: nil).lastTap)
        let encoded = String(decoding: try JSONEncoder().encode(paired), as: UTF8.self)
        XCTAssertFalse(encoded.contains("other-installation"))
        XCTAssertFalse(encoded.contains("token"))
        XCTAssertFalse(encoded.contains("displayed"))
    }

    @MainActor
    func testRegistrationSharesOnlyCurrentMacObservations() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: store)
        var registrations: [[String: Any]] = []
        let center = ActivityCenter(defaults: store, notifications: notifications, transport: { request in
            if request.httpMethod == "POST" {
                registrations.append(try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any]))
                return (Data("{\"notificationStatus\":{\"configured\":true}}".utf8), self.response(request))
            }
            return (try self.feed([]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        await center.refresh()
        notifications.recordPresentation(authorization: .authorized, alerts: .enabled, style: .banner, scheduled: .disabled)
        notifications.received(try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": String(repeating: "c", count: 64), "macID": "installation-one"])), foreground: true)
        notifications.received(try XCTUnwrap(ActivityPushTarget(userInfo: ["eventId": String(repeating: "d", count: 64), "macID": "other-installation"])), foreground: false)
        center.setActive(true)
        defer { center.setActive(false) }
        await center.synchronizeRegistration()
        for _ in 0..<10 { await Task.yield() }
        let diagnostics = try XCTUnwrap(registrations.compactMap { $0["diagnostics"] as? [String: Any] }.first)
        XCTAssertEqual(diagnostics["schemaVersion"] as? Int, 1)
        XCTAssertEqual((diagnostics["lastForegroundReceipt"] as? [String: Any])?["eventId"] as? String, String(repeating: "c", count: 64))
        XCTAssertNil(diagnostics["lastTap"])
        for payload in registrations {
            XCTAssertFalse(String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self).contains("other-installation"))
        }
    }

    @MainActor
    func testTapDuringPollingWaitsForCurrentFullFeedBeforePresentingQueuedStatus() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let notifications = CompanionNotifications(defaults: store)
        var first: CheckedContinuation<(Data, HTTPURLResponse), Error>?
        var requests = 0
        let center = ActivityCenter(defaults: store, notifications: notifications, transport: { request in
            requests += 1
            if requests == 1 { return try await withCheckedThrowingContinuation { first = $0 } }
            XCTAssertEqual(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "after" })?.value, "0")
            var expired = self.event(sequence: 2, kind: "queued")
            expired["state"] = "expired"
            return (try self.feed([expired]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        let polling = Task { await center.refresh() }
        while first == nil { await Task.yield() }
        notifications.received(ActivityPushTarget(userInfo: ["eventId": "event-1", "macID": "installation-one"])!, foreground: false)
        for _ in 0..<5 { await Task.yield() }
        first?.resume(returning: (try feed([event(kind: "queued")]), HTTPURLResponse(url: URL(string: "https://paired.example")!, statusCode: 200, httpVersion: nil, headerFields: nil)!))
        await polling.value
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(requests, 2)
        XCTAssertEqual(center.selectedEvent?.state, "expired")
        XCTAssertFalse(center.selectedEvent?.canApplyQueuedChange ?? true)
    }

    @MainActor
    func testLateFeedFromReplacedPairingCannotPopulateNewMac() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            if request.httpMethod == "DELETE" { return (Data("{\"removed\":true}".utf8), self.response(request)) }
            return try await withCheckedThrowingContinuation { continuation = $0 }
        })
        center.connect(to: PairedMac(token: "old", baseURL: URL(string: "https://first.example")!))
        let task = Task { await center.refresh() }
        while continuation == nil { await Task.yield() }
        center.connect(to: PairedMac(token: "new", baseURL: URL(string: "https://second.example")!))
        continuation?.resume(returning: (try feed([event()]), HTTPURLResponse(url: URL(string: "https://first.example")!, statusCode: 200, httpVersion: nil, headerFields: nil)!))
        await task.value
        XCTAssertTrue(center.events.isEmpty)
        XCTAssertFalse(center.isRefreshing)
    }

    func testLaunchConfirmedInstallationSurvivesOldCacheAndInstallRequestProjection() throws {
        XCTAssertEqual(InstallationState(serverValue: "launch-confirmed"), .launchConfirmed)
        let json: [String: Any] = [
            "id": "build-one", "createdAt": "2026-10-30T12:00:00Z", "updatedAt": "2026-10-30T12:00:00Z", "expiresAt": "2026-10-31T12:00:00Z", "state": "ready", "configuration": "Debug", "preserveData": true,
            "app": ["identity": "app-one", "name": "Example", "bundleIdentifier": "com.example.fixture", "version": "1", "build": "28", "teamID": "FIXTURE"],
            "signing": ["method": "development", "deviceInstallable": true, "updateSafe": "same-bundle-update", "warnings": []],
            "installation": ["state": "launch-confirmed", "requestedAt": "", "verifiedAt": "2026-10-30T12:00:00Z", "devices": [], "source": "live-client", "launchConfirmedAt": "2026-10-30T12:00:00Z", "lastSeenAt": "2026-10-30T12:01:00Z"]
        ]
        let status = try JSONDecoder().decode(DeviceBuildStatus.self, from: JSONSerialization.data(withJSONObject: json))
        let session = DeviceBuildSession(id: "build-one", token: "fixture", baseURL: URL(string: "https://paired.example")!)
        let managed = ManagedBuild(session: session, status: status)
        let roundtrip = try JSONDecoder().decode(ManagedBuild.self, from: JSONEncoder().encode(managed))
        XCTAssertEqual(roundtrip.installationStatus, .launchConfirmed)
        XCTAssertEqual(roundtrip.installationSource, "live-client")
        XCTAssertNotNil(roundtrip.lastSeenAt)
        XCTAssertEqual(roundtrip.markingInstallRequested().installationStatus, .launchConfirmed)
        XCTAssertEqual(DeviceBuildStatus(cached: roundtrip).markingInstallRequested().installation?.state, "launch-confirmed")
    }
    func testCurrentPreferenceDefaultsPreserveCustomizedLegacyChoices() {
        let original = ActivityPreferences(hotReload: false)
        XCTAssertTrue(original.adoptingCurrentDefaults(previousVersion: nil).hotReload)
        XCTAssertFalse(original.adoptingCurrentDefaults(previousVersion: 1).hotReload)
        let customized = ActivityPreferences(queued: false, hotReload: false)
        XCTAssertEqual(customized.adoptingCurrentDefaults(previousVersion: nil), customized)
    }

    @MainActor
    func testLegacyDefaultUpgradePersistsAndLaterExplicitOptOutSurvivesReconnect() throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let mac = PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!)
        let initial = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store))
        initial.connect(to: mac)
        let key = try XCTUnwrap(store.dictionaryRepresentation().keys.first(where: { $0.hasPrefix("swiftSim.activity.") }))
        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(store.data(forKey: key))) as? [String: Any])
        legacy.removeValue(forKey: "preferenceDefaultsVersion")
        legacy["preferences"] = ["queued": true, "buildReady": true, "attention": true, "hotReload": false, "launchConfirmed": false]
        store.set(try JSONSerialization.data(withJSONObject: legacy), forKey: key)
        let upgraded = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store))
        upgraded.connect(to: mac)
        XCTAssertTrue(upgraded.preferences.hotReload)
        let saved = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(store.data(forKey: key))) as? [String: Any])
        XCTAssertEqual(saved["preferenceDefaultsVersion"] as? Int, 1)
        var optedOut = upgraded.preferences
        optedOut.hotReload = false
        upgraded.updatePreferences(optedOut)
        let reopened = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store))
        reopened.connect(to: mac)
        XCTAssertFalse(reopened.preferences.hotReload)
    }

    @MainActor
    func testHistoricalExpiryDoesNotAnnounceAnErrorDuringAnotherBuildHandoff() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var next = event("current-build", sequence: 1, buildID: "current")
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            (try self.feed([next]), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        var announced: [String] = []
        center.onForegroundEvent = { announced.append($0.id) }
        await center.refresh()
        for (index, state) in ["expired", "superseded", "unavailable"].enumerated() {
            next = event("old-\(state)", sequence: index + 2, buildID: "old-build", kind: "queued")
            next["state"] = state
            await center.refresh()
            XCTAssertTrue(announced.isEmpty)
            let historical = try XCTUnwrap(center.events.first(where: { $0.id == "old-\(state)" }))
            XCTAssertEqual(historical.state, state)
            await center.open(historical)
            XCTAssertEqual(center.selectedEvent?.state, state)
            XCTAssertFalse(center.selectedEvent?.canApplyQueuedChange ?? true)
        }
        next = event("new-build", sequence: 5, buildID: "new-build")
        await center.refresh()
        XCTAssertEqual(announced, ["new-build"])
        next = event("real-failure", sequence: 6, kind: "attention")
        next["state"] = "failed"
        await center.refresh()
        XCTAssertEqual(announced, ["new-build", "real-failure"])
    }

    @MainActor
    func testPresentationRefreshDoesNotReplayCachedOrUncachedHistoryButNewTransitionsAnnounce() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        var ready = event("ready-build", sequence: 1, buildID: "build-one")
        var success = event("applied-edit", sequence: 2, kind: "live-applied")
        success["state"] = "refreshed"
        success["revision"] = 1
        var items = [ready, success]
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            (try self.feed(items), self.response(request))
        })
        center.connect(to: PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!))
        var announced: [String] = []
        center.onForegroundEvent = { announced.append($0.id) }
        await center.refresh()

        // Older helpers may refresh copy without the additive presentation flag.
        ready["sequence"] = 3
        ready["title"] = "Zenics — Ready to install"
        ready["message"] = "Your new version is ready. Open Swift Sim to install it."
        success["sequence"] = 4
        success["title"] = "Zenics updated"
        success["message"] = "Your changes were applied successfully."
        items = [ready, success]
        await center.refresh()
        XCTAssertTrue(announced.isEmpty)
        XCTAssertEqual(center.events.first(where: { $0.id == "applied-edit" })?.title, "Zenics updated")

        // The server marks presentation migrations even when this phone did not
        // retain the original occurrence in its local cache.
        var uncached = event("old-uncached-build", sequence: 5, buildID: "old-build")
        uncached["presentationOnly"] = true
        items = [uncached]
        await center.refresh()
        XCTAssertTrue(announced.isEmpty)
        XCTAssertFalse(try XCTUnwrap(center.events.first(where: { $0.id == "old-uncached-build" })).isMeaningful)

        // A genuine state change, revision increase, or new build remains visible.
        ready["sequence"] = 6
        ready["kind"] = "attention"
        ready["state"] = "failed"
        items = [ready]
        await center.refresh()
        success["sequence"] = 7
        success["revision"] = 2
        items = [success]
        await center.refresh()
        uncached["sequence"] = 8
        uncached["kind"] = "attention"
        uncached["state"] = "failed"
        uncached["presentationOnly"] = false
        items = [uncached]
        await center.refresh()
        items = [event("new-build", sequence: 9, buildID: "new-build")]
        await center.refresh()
        XCTAssertEqual(announced, ["ready-build", "applied-edit", "old-uncached-build", "new-build"])
    }

    func testDeliveryPresentationRejectsInventedCompletionAndPreservesUncertaintyOffline() throws {
        let value: [String: Any] = ["schemaVersion": 1, "code": "UNCONFIRMED", "title": "Zenics — Check installation status",
            "message": "Check the existing request before trying again.", "nextAction": "check-status", "completionVerified": false,
            "updatedAt": "2026-11-07T12:00:00.000Z", "buildId": "build-one"]
        let status = try JSONDecoder().decode(AppDeliveryPresentation.self, from: JSONSerialization.data(withJSONObject: value))
        XCTAssertTrue(status.isValid)
        XCTAssertEqual(status.label(for: "Zenics"), "Check installation status")
        let offline = AppDeliveryPresentation.macUnavailable(previous: status)
        XCTAssertTrue(offline.isValid)
        XCTAssertFalse(offline.completionVerified)
        XCTAssertEqual(offline.buildId, "build-one")
        XCTAssertTrue(offline.message.contains("before trying again"))
        var invented = value; invented["completionVerified"] = true
        XCTAssertFalse(try JSONDecoder().decode(AppDeliveryPresentation.self, from: JSONSerialization.data(withJSONObject: invented)).isValid)
        var unknown = value; unknown["code"] = "NEW_UNKNOWN_STATE"
        XCTAssertFalse(try JSONDecoder().decode(AppDeliveryPresentation.self, from: JSONSerialization.data(withJSONObject: unknown)).isValid)
        let oldFeed = try JSONDecoder().decode(ActivityFeed.self, from: feed([]))
        XCTAssertTrue(oldFeed.isValid)
        XCTAssertNil(oldFeed.deliveryStatus)
    }

    @MainActor
    func testDeliveryStatusUsesExistingFeedAndClearsOnPairingChange() async throws {
        let (store, name) = defaults(); defer { store.removePersistentDomain(forName: name) }
        let mac = PairedMac(token: "fixture", baseURL: URL(string: "https://paired.example")!)
        var app = ManagedApp(build: ManagedBuild(pending: DeviceBuildSession(id: "build-one", token: "fixture", baseURL: mac.baseURL)))
        app.ownerPairingID = mac.id
        let appID = app.id
        let center = ActivityCenter(defaults: store, notifications: CompanionNotifications(defaults: store), transport: { request in
            let payload: [String: Any] = ["schemaVersion": 1, "events": [], "cursor": 0, "installationId": "mac-one", "notificationStatus": ["configured": false],
                "deliveryStatus": ["schemaVersion": 1, "apps": [appID: ["schemaVersion": 1, "code": "INSTALL_QUEUED", "title": "Zenics — Ready to install", "message": "Open Zenics to install.", "nextAction": "open-app", "completionVerified": false, "updatedAt": "2026-11-07T12:00:00.000Z"]]]]
            return (try JSONSerialization.data(withJSONObject: payload), self.response(request))
        })
        center.connect(to: mac)
        await center.refresh()
        XCTAssertEqual(center.deliveryStatus(for: app)?.code, "INSTALL_QUEUED")
        var foreign = app; foreign.ownerPairingID = "other-mac"
        XCTAssertNil(center.deliveryStatus(for: foreign))
        center.connect(to: PairedMac(token: "different", baseURL: URL(string: "https://other.example")!))
        XCTAssertTrue(center.deliveryStatuses.isEmpty)
        XCTAssertNil(center.deliveryStatus(for: app))
        center.connect(to: nil)
    }

}
