import Foundation
import LocalAuthentication
import Combine
import CryptoKit

struct ActivityPreferences: Codable, Equatable {
    var queued = true
    var buildReady = true
    var attention = true
    var hotReload = true
    var launchConfirmed = false

    init(queued: Bool = true, buildReady: Bool = true, attention: Bool = true, hotReload: Bool = true, launchConfirmed: Bool = false) {
        self.queued = queued; self.buildReady = buildReady; self.attention = attention; self.hotReload = hotReload; self.launchConfirmed = launchConfirmed
    }
    // Only the complete original default profile is upgraded. Customized
    // legacy preferences and choices saved by the new version are preserved.
    func adoptingCurrentDefaults(previousVersion: Int?) -> Self {
        let originalDefaults = Self(hotReload: false)
        guard previousVersion == nil, self == originalDefaults else { return self }
        var updated = self
        updated.hotReload = true
        return updated
    }

    private enum CodingKeys: String, CodingKey { case queued, buildReady, attention, hotReload, launchConfirmed }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        queued = try values.decodeIfPresent(Bool.self, forKey: .queued) ?? true
        buildReady = try values.decodeIfPresent(Bool.self, forKey: .buildReady) ?? true
        attention = try values.decodeIfPresent(Bool.self, forKey: .attention) ?? true
        hotReload = try values.decodeIfPresent(Bool.self, forKey: .hotReload) ?? true
        launchConfirmed = try values.decodeIfPresent(Bool.self, forKey: .launchConfirmed) ?? false
    }
}

struct ActivityEvent: Identifiable, Codable, Equatable {
    let id: String
    let sequence: Int
    let kind: String
    let title: String
    let message: String
    let createdAt: String
    let updatedAt: String?
    let state: String
    let buildId: String?
    let requestId: String?
    let revision: Int?
    let targetAppName: String?
    let launchURL: String?
    let presentationOnly: Bool?

    var supportedLaunchURL: URL? {
        guard let launchURL, launchURL.count <= 512, let url = URL(string: launchURL),
              let scheme = url.scheme?.lowercased(), url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil,
              !["http", "file", "data", "javascript", "tel", "sms", "facetime", "mailto", "itms-services", "itms-apps", "swift-sim", "app-settings"].contains(scheme),
              scheme != "https" || url.host != nil else { return nil }
        return url
    }
    var date: Date? { SwiftSimISO8601.date(from: updatedAt ?? createdAt) }
    var canApplyQueuedChange: Bool { kind == "queued" && requestId != nil && ["waiting-for-device", "waiting-for-foreground"].contains(state) }
    var isAttention: Bool { kind == "attention" }
    var isMeaningful: Bool {
        // Retained history can expire while an unrelated current install opens.
        // Keep that state in the inbox without presenting it as a new action.
        presentationOnly != true && !["expired", "superseded", "unavailable"].contains(state)
            && ["queued", "build-ready", "attention", "live-applied", "launch-confirmed"].contains(kind)
    }
    func hasSameOccurrence(as other: ActivityEvent) -> Bool {
        id == other.id && kind == other.kind && state == other.state
            && revision == other.revision && launchURL == other.launchURL
    }
    var symbol: String {
        switch kind {
        case "build-ready": return "shippingbox.fill"
        case "live-applied": return "bolt.circle.fill"
        case "attention": return "exclamationmark.triangle.fill"
        case "launch-confirmed": return "checkmark.iphone"
        default: return "clock"
        }
    }
    var statusLabel: String {
        switch state {
        case "expired": return "Expired"
        case "superseded": return "Replaced by a newer change"
        case "unavailable": return "No longer available"
        default: break
        }
        switch kind {
        case "build-ready": return "Ready to install"
        case "live-applied": return "Applied successfully"
        case "attention": return "Needs attention"
        case "launch-confirmed": return "Installed & launched"
        default:
            return state == "waiting-for-foreground" ? "Waiting for the app" : "Queued"
        }
    }

    var isValid: Bool {
        Self.validID(id) && sequence > 0 && title.count <= 160 && message.count <= 800
            && createdAt.count <= 64 && SwiftSimISO8601.date(from: createdAt) != nil && date != nil
            && (updatedAt.map { $0.count <= 64 } ?? true) && kind.count <= 64 && state.count <= 80
            && (buildId.map(Self.validID) ?? true) && (requestId.map(Self.validID) ?? true)
            && (revision.map { $0 >= 0 } ?? true)
            && (targetAppName.map { !$0.isEmpty && $0.count <= 80 } ?? true)
            && (launchURL == nil || supportedLaunchURL != nil)
    }
    static func validID(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 128 && value.unicodeScalars.allSatisfy {
            CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-").contains($0)
        }
    }
}

struct ActivityProviderStatus: Codable, Equatable {
    let configured: Bool
    let reason: String?
}

struct AppDeliveryPresentation: Decodable, Equatable {
    let schemaVersion: Int
    let code: String
    let title: String
    let message: String
    let nextAction: String
    let completionVerified: Bool
    let updatedAt: String
    let buildId: String?
    let requestId: String?
    let revision: Int?

    var isValid: Bool {
        let codes = ["STATUS_UNAVAILABLE", "PREPARING", "CHANGES_APPLIED", "BUILD_INSTALLED", "READY_TO_INSTALL", "INSTALL_QUEUED", "CONFIRM_INSTALL", "INSTALL_CONFIRMING", "UNCONFIRMED", "CHECK_MAC", "NEEDS_ATTENTION", "EXPIRED", "SUPERSEDED", "WAITING_FOR_APP", "APPLYING", "BUILT_IN_XCODE", "INSTALL_CANCELLED", "MULTIPLE_PENDING", "MAC_UNREACHABLE"]
        return schemaVersion == 1 && codes.contains(code) && !title.isEmpty && title.count <= 160 && message.count <= 800
            && ["check-status", "check-mac", "wait", "open-app", "open-swift-sim", "confirm-install", "none"].contains(nextAction)
            && completionVerified == ["CHANGES_APPLIED", "BUILD_INSTALLED"].contains(code)
            && updatedAt.count <= 64 && SwiftSimISO8601.date(from: updatedAt) != nil
            && (buildId.map(ActivityEvent.validID) ?? true) && (requestId.map(ActivityEvent.validID) ?? true)
            && (revision.map { $0 > 0 } ?? true)
    }
    var needsAttention: Bool { ["STATUS_UNAVAILABLE", "UNCONFIRMED", "CHECK_MAC", "NEEDS_ATTENTION", "MULTIPLE_PENDING", "MAC_UNREACHABLE"].contains(code) }
    var symbol: String { completionVerified ? "checkmark.circle.fill" : needsAttention ? "exclamationmark.circle" : "clock.arrow.circlepath" }
    func label(for appName: String) -> String {
        let prefix = appName + " — "
        if title.hasPrefix(prefix) { return String(title.dropFirst(prefix.count)) }
        return title == appName + " updated" ? "Changes applied" : title
    }
    static func macUnavailable(previous: Self?) -> Self {
        Self(schemaVersion: 1, code: "MAC_UNREACHABLE", title: "Waiting for your Mac",
             message: previous?.code == "UNCONFIRMED" ? "Reconnect to confirm this update before trying again." : "Reconnect to your Mac to check this app’s latest update.",
             nextAction: "check-mac", completionVerified: false, updatedAt: Date().ISO8601Format(), buildId: previous?.buildId, requestId: previous?.requestId, revision: nil)
    }
}
struct AppDeliveryFeed: Decodable {
    let schemaVersion: Int
    let apps: [String: AppDeliveryPresentation]
    var isValid: Bool { schemaVersion == 1 && apps.count <= 128 && apps.keys.allSatisfy(ActivityEvent.validID) && apps.values.allSatisfy(\.isValid) }
}

struct ActivityFeed: Decodable {
    let schemaVersion: Int
    let events: [ActivityEvent]
    let cursor: Int
    let truncated: Bool?
    let installationId: String
    let notificationStatus: ActivityProviderStatus
    let preferences: ActivityPreferences?
    let deliveryStatus: AppDeliveryFeed?

    var isValid: Bool {
        schemaVersion == 1 && (deliveryStatus?.isValid ?? true) && cursor >= 0 && events.count <= 200 && !installationId.isEmpty
            && installationId.count <= 256 && events.allSatisfy(\.isValid)
            && Set(events.map(\.id)).count == events.count
            && events.allSatisfy { $0.sequence <= cursor }
    }
}

struct ActivityPushTarget: Codable, Equatable, Sendable {
    let eventId: String
    let macID: String

    init?(userInfo: [AnyHashable: Any]) {
        guard let event = userInfo["eventId"] as? String,
              let mac = userInfo["macID"] as? String,
              ActivityEvent.validID(event), !mac.isEmpty, mac.count <= 256 else { return nil }
        eventId = event
        macID = mac
    }
}

private struct ActivityCache: Codable {
    var events: [ActivityEvent] = []
    var cursor = 0
    var readCursor = 0
    var installationId: String?
    var preferences = ActivityPreferences()
    var hasSynced = false
    var preferenceDefaultsVersion: Int? = 1
}

enum ActivityPresentation: String, Identifiable {
    case inbox
    var id: String { rawValue }
}

@MainActor
final class ActivityCenter: ObservableObject {
    @Published private(set) var events: [ActivityEvent] = []
    @Published private(set) var deliveryStatuses: [String: AppDeliveryPresentation] = [:]
    @Published private(set) var unreadCount = 0
    @Published private(set) var preferences = ActivityPreferences()
    @Published private(set) var providerStatus: ActivityProviderStatus?
    @Published private(set) var isRefreshing = false
    @Published private(set) var errorMessage: String?
    @Published var presentation: ActivityPresentation?
    var isPresented: Bool { get { presentation != nil } set { presentation = newValue ? .inbox : nil } }
    @Published var selectedEvent: ActivityEvent?
    var onOpenEvent: ((ActivityEvent) async -> Void)?
    var onForegroundEvent: ((ActivityEvent) -> Void)?
    var onActivePoll: (() async -> Void)?

    private var mac: PairedMac?
    private var generation: UInt64 = 0
    private var cache = ActivityCache()
    private var cacheKey: String?
    private var active = false
    private var poll: Task<Void, Never>?
    private var registrationRunning = false
    private var registrationNeeded = false
    private var baselineReceived = false
    private var pendingFullRefresh = false
    private var feedTask: Task<Void, Never>?
    private var subscriptions: Set<AnyCancellable> = []
    private let defaults: UserDefaults
    private let transport: ((URLRequest) async throws -> (Data, HTTPURLResponse))?
    private let jsonDecoder = JSONDecoder()
    private let jsonEncoder = JSONEncoder()
    private lazy var httpSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForResource = 65
        return URLSession(configuration: configuration, delegate: ActivityRedirectFence(), delegateQueue: nil)
    }()
    let notifications: CompanionNotifications

    init(defaults: UserDefaults = .standard, notifications: CompanionNotifications? = nil, transport: ((URLRequest) async throws -> (Data, HTTPURLResponse))? = nil) {
        self.defaults = defaults
        self.transport = transport
        self.notifications = notifications ?? .shared
        self.notifications.$deviceToken.dropFirst().sink { [weak self] _ in
            Task { @MainActor in await self?.synchronizeRegistration() }
        }.store(in: &subscriptions)
        self.notifications.$diagnostics.dropFirst().sink { [weak self] _ in
            Task { @MainActor in await self?.synchronizeRegistration() }
        }.store(in: &subscriptions)
        self.notifications.$pendingTap.compactMap { $0 }.sink { [weak self] _ in
            Task { @MainActor in await self?.handlePendingTap() }
        }.store(in: &subscriptions)
        self.notifications.$foregroundUpdate.compactMap { $0 }.sink { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }.store(in: &subscriptions)
    }

    func connect(to next: PairedMac?) {
        if mac?.id == next?.id && mac?.token == next?.token { mac = next; return }
        let previous = mac
        if let previous { Task { try? await self.request(url: previous.baseURL.appending(path: "api/activity/device/\(self.deviceId)"), method: "DELETE", body: nil, mac: previous) } }
        generation &+= 1
        testingAuthorization = nil
        feedTask?.cancel()
        feedTask = nil
        for task in runnerChecks.values { task.cancel() }
        runnerChecks.removeAll()
        isRefreshing = false
        poll?.cancel()
        mac = next
        cache = ActivityCache()
        cacheKey = nil
        baselineReceived = false
        pendingFullRefresh = false
        providerStatus = nil
        deliveryStatuses = [:]
        errorMessage = nil
        selectedEvent = nil
        if let next {
            let digest = SHA256.hash(data: Data("\(next.id)\u{0}\(next.token)".utf8)).map { String(format: "%02x", $0) }.joined()
            let key = "swiftSim.activity.\(digest)"
            cacheKey = key
            if let data = defaults.data(forKey: key), data.count < 512 * 1024,
               let saved = try? jsonDecoder.decode(ActivityCache.self, from: data) {
                cache = saved
                cache.preferences = saved.preferences.adoptingCurrentDefaults(previousVersion: saved.preferenceDefaultsVersion)
                cache.preferenceDefaultsVersion = 1
                cache.events = saved.events.filter(\.isValid).suffix(200).map { $0 }
            }
        }
        publishCache()
        if active { startPolling() }
    }

    func setActive(_ value: Bool) {
        active = value
        poll?.cancel()
        if value {
            Task { await notifications.refreshAuthorization() }
            startPolling()
        }
    }

    private func startPolling() {
        poll?.cancel()
        guard mac != nil, active else { return }
        poll = Task { [weak self] in
            var turns = 0
            while !Task.isCancelled {
                await self?.onActivePoll?()
                guard !Task.isCancelled else { return }
                if turns % 6 == 0 { await self?.synchronizeRegistration() }
                await self?.refresh()
                turns += 1
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    func refresh(fromBeginning: Bool = false) async {
        guard let mac else { return }
        if let feedTask {
            if fromBeginning { pendingFullRefresh = true }
            await feedTask.value
            return
        }
        let expected = generation
        isRefreshing = true
        let task = Task { await loadFeed(mac, expected: expected, fromBeginning: fromBeginning) }
        feedTask = task
        await task.value
    }

    private func loadFeed(_ mac: PairedMac, expected: UInt64, fromBeginning: Bool) async {
        defer {
            if generation == expected {
                feedTask = nil
                isRefreshing = false
                if pendingFullRefresh {
                    pendingFullRefresh = false
                    Task { await refresh(fromBeginning: true) }
                }
            }
        }
        do {
            var url = mac.baseURL.appending(path: "api/activity")
            url = url.appending(queryItems: [.init(name: "after", value: String(fromBeginning ? 0 : cache.cursor)), .init(name: "deviceId", value: deviceId)])
            let data = try await request(url: url, method: "GET", body: nil, mac: mac)
            let feed = try jsonDecoder.decode(ActivityFeed.self, from: data)
            guard feed.isValid, feed.cursor >= cache.cursor else { throw URLError(.cannotParseResponse) }
            guard isCurrent(mac, expected) else { return }
            let previousInstallationID = cache.installationId
            let nextStatuses = feed.deliveryStatus?.apps ?? [:]
            if feed.events.isEmpty && feed.cursor == cache.cursor && cache.hasSynced && previousInstallationID == feed.installationId {
                if providerStatus != feed.notificationStatus { providerStatus = feed.notificationStatus }
                if deliveryStatuses != nextStatuses { deliveryStatuses = nextStatuses }
                if errorMessage != nil { errorMessage = nil }
                baselineReceived = true
                if !pendingFullRefresh { await handlePendingTap(refreshFirst: false) }
                return
            }
            let previousCursor = cache.cursor
            let previousEvents = Dictionary(uniqueKeysWithValues: cache.events.map { ($0.id, $0) })
            var merged = previousEvents
            for event in feed.events { merged[event.id] = event }
            cache.events = merged.values.sorted { $0.sequence < $1.sequence }.suffix(200).map { $0 }
            cache.cursor = max(cache.cursor, feed.cursor)
            cache.installationId = feed.installationId
            if previousInstallationID != feed.installationId {
                Task { await synchronizeRegistration() }
            }
            if !cache.hasSynced { cache.readCursor = cache.cursor }
            cache.hasSynced = true
            if providerStatus != feed.notificationStatus { providerStatus = feed.notificationStatus }
            if deliveryStatuses != nextStatuses { deliveryStatuses = nextStatuses }
            if errorMessage != nil { errorMessage = nil }
            if baselineReceived, let event = feed.events.last(where: { event in
                event.sequence > previousCursor && event.isMeaningful
                    && !(previousEvents[event.id]?.hasSameOccurrence(as: event) ?? false)
            }) {
                onForegroundEvent?(event)
            }
            baselineReceived = true
            publishCache()
            if !pendingFullRefresh { await handlePendingTap(refreshFirst: false) }
        } catch {
            guard isCurrent(mac, expected) else { return }
            errorMessage = "Activity couldn’t refresh. Keep the Mac awake and check your private connection."
            if notifications.pendingTap != nil {
                selectedEvent = nil
                isPresented = true
            }
        }
    }

    func buildStatus(id: String, from expectedMac: PairedMac) async throws -> DeviceBuildStatus {
        let expected = generation
        guard isCurrent(expectedMac, expected) else { throw URLError(.userAuthenticationRequired) }
        let data = try await request(url: expectedMac.baseURL.appending(path: "api/device-builds/\(id)"),
                                     method: "GET", body: nil, mac: expectedMac, timeout: 8)
        let status = try jsonDecoder.decode(DeviceBuildStatus.self, from: data)
        guard isCurrent(expectedMac, expected), status.id == id else { throw URLError(.badServerResponse) }
        return status
    }

    func deliveryStatus(for app: ManagedApp) -> AppDeliveryPresentation? {
        guard let mac, app.ownerPairingID == mac.id else { return nil }
        let status = deliveryStatuses[app.id]
        return errorMessage == nil ? status : .macUnavailable(previous: status)
    }

    func updatePreferences(_ value: ActivityPreferences) {
        preferences = value
        cache.preferences = value
        saveCache()
        Task { await synchronizeRegistration() }
    }

    func enableNotifications() async {
        await notifications.requestPermission()
        await synchronizeRegistration()
    }

    func synchronizeRegistration() async {
        registrationNeeded = true
        guard !registrationRunning else { return }
        registrationRunning = true
        defer { registrationRunning = false }
        while registrationNeeded {
            registrationNeeded = false
            guard let mac, active else { return }
            let expected = generation
            var body: [String: Any] = ["deviceId": deviceId, "environment": Self.pushEnvironment, "preferences": ["queued": preferences.queued, "buildReady": preferences.buildReady, "attention": preferences.attention, "hotReload": preferences.hotReload, "launchConfirmed": preferences.launchConfirmed]]
            if notifications.authorization == .denied { body["token"] = "" }
            else if let token = notifications.deviceToken { body["token"] = token }
            if let diagnostics = notifications.diagnostics?.scoped(to: cache.installationId),
               let encoded = try? jsonEncoder.encode(diagnostics),
               let value = try? JSONSerialization.jsonObject(with: encoded) {
                body["diagnostics"] = value
            }
            do {
                let data = try await request(url: mac.baseURL.appending(path: "api/activity/device"), method: "POST", body: JSONSerialization.data(withJSONObject: body), mac: mac)
                guard isCurrent(mac, expected) else { continue }
                struct Registration: Decodable { let notificationStatus: ActivityProviderStatus }
                providerStatus = try jsonDecoder.decode(Registration.self, from: data).notificationStatus
            } catch {
                guard isCurrent(mac, expected) else { continue }
                errorMessage = "Notification preferences will sync when this Mac reconnects."
            }
        }
    }

    func markAllRead() {
        cache.readCursor = cache.cursor
        publishCache()
    }

    // On-demand only: ordinary activity refresh/registration never calls these.
    func testingRequest(
        id: String? = nil, app: String? = nil, expectedMacID: String? = nil, restoring handoff: AppTestingHandoff? = nil
    ) async throws -> (request: AppTestingRequest?, macID: String, busy: AppTestingBusy?, next: AppTestingRequest?) {
        guard let mac else { throw URLError(.userAuthenticationRequired) }
        let expected = generation
        if cache.installationId == nil { await refresh() }
        try Task.checkCancellation()
        guard isCurrent(mac, expected), let installation = cache.installationId,
              expectedMacID == nil || expectedMacID == installation else { throw URLError(.userAuthenticationRequired) }
        let restoredID = handoff?.matches(app: app, macID: installation) == true ? handoff?.approval?.id : nil
        let requestID = id ?? restoredID
        var url = mac.baseURL.appending(path: "api/app-testing/\(requestID ?? "pending")")
        var items = [URLQueryItem(name: "deviceId", value: deviceId)]
        if let app { items.append(.init(name: "app", value: app)) }
        url = url.appending(queryItems: items)
        let data = try await request(url: url, method: "GET", body: nil, mac: mac)
        struct Envelope: Decodable {
            let macID: String
            let request: AppTestingRequest?
            let maximumSeconds: Int?
            let busy: AppTestingBusy?
            let nextRequest: AppTestingRequest?
        }
        let value = try jsonDecoder.decode(Envelope.self, from: data)
        guard isCurrent(mac, expected), value.macID == installation, value.macID == testingMacID else { throw URLError(.badServerResponse) }
        if let item = value.request {
            guard [600, 3600].contains(value.maximumSeconds ?? 0), item.isValid,
                  requestID == nil || requestID == item.id, app == nil || app == item.app else { throw URLError(.badServerResponse) }
        }
        let next = value.nextRequest.flatMap { item in
            item.state == "pending" && item.canAllow && value.request?.finishedTesting == true ? item : nil
        }
        return (value.request, installation, value.busy.flatMap { $0.isValid ? $0 : nil }, next)
    }

    var testingMacID: String? { cache.installationId }

    typealias TestingApprovalError = AppTestingRequest.ApprovalError
    typealias TestingApprovalStage = AppTestingRequest.ApprovalStage
    typealias TestingRunnerState = AppTestingRequest.RunnerState
    private var testingAuthorization: AppTestingRequest.Authorization?

    func testingRunnerState(_ item: AppTestingRequest, macID: String?) async throws -> TestingRunnerState {
        guard let mac, let macID, macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
        return try await fetchTestingRunnerState(item, mac: mac, revision: generation)
    }

    // A tap can arrive while the screen is already checking this exact runner.
    // Share only a live probe. Never cache a ready result for a later approval.
    private struct RunnerCheck: Hashable {
        let requestID: String
        let minutes: Int
        let revision: UInt64
        let installation: String?
    }
    private var runnerChecks: [RunnerCheck: Task<TestingRunnerState, Error>] = [:]

    private func fetchTestingRunnerState(_ item: AppTestingRequest, mac: PairedMac, revision: UInt64) async throws -> TestingRunnerState {
        let key = RunnerCheck(requestID: item.id, minutes: item.minutes ?? 10, revision: revision, installation: testingMacID)
        if let task = runnerChecks[key] { return try await task.value }
        let task = Task {
            defer { runnerChecks[key] = nil }
            return try await probeRunner(item, mac: mac, revision: revision)
        }
        runnerChecks[key] = task
        return try await task.value
    }

    private func probeRunner(_ item: AppTestingRequest, mac: PairedMac, revision: UInt64) async throws -> TestingRunnerState {
        let url = mac.baseURL.appending(path: "api/app-testing/\(item.id)").appending(queryItems: [
            .init(name: "deviceId", value: deviceId), .init(name: "runnerMinutes", value: String(item.minutes ?? 10)),
        ])
        let data = try await request(url: url, method: "GET", body: nil, mac: mac, timeout: 17)
        struct Envelope: Decodable {
            let macID: String
            let outcome: String
            let expiresAt: TimeInterval?
            let runnerDurationMinutes: Int?
        }
        let value = try jsonDecoder.decode(Envelope.self, from: data)
        guard isCurrent(mac, revision), value.macID == testingMacID else { throw URLError(.badServerResponse) }
        let actualMinutes = value.runnerDurationMinutes.flatMap { [5, 10, 30, 60].contains($0) ? $0 : nil }
        switch value.outcome {
        case "runner-ready": return .ready(expiresAt: value.expiresAt)
        // The old helper ignores runnerMinutes and returns ordinary request status.
        case "request-pending": throw TestingApprovalError.helperUpdateRequired
        case "no-pending-request", "request-closed", "request-cancelled": throw TestingApprovalError.expired
        case "runner-preparation-required": return .preparationRequired(expiresAt: value.expiresAt)
        case "runner-duration-mismatch": return .durationMismatch(expiresAt: value.expiresAt, actualMinutes: actualMinutes)
        default: throw URLError(.badServerResponse)
        }
    }

    private func requireTestingRunner(
        _ item: inout AppTestingRequest,
        mac: PairedMac,
        revision: UInt64,
        afterPreparation: Bool,
        isPresented: () -> Bool,
        sleep: (Duration) async throws -> Void,
        onExpiry: (TimeInterval) -> Void
    ) async throws {
        let maxAttempts = afterPreparation ? 6 : 1
        let settleDeadline = ContinuousClock.now.advanced(by: .seconds(6))
        for attempt in 0..<maxAttempts {
            let state = try await fetchTestingRunnerState(item, mac: mac, revision: revision)
            if let expiresAt = state.expiresAt, expiresAt.isFinite, expiresAt > item.expiresAt {
                item.expiresAt = expiresAt
                onExpiry(expiresAt)
            }
            switch state {
            case .ready: return
            case .durationMismatch(_, let actualMinutes): throw TestingApprovalError.runnerDurationMismatch(actualMinutes: actualMinutes)
            case .preparationRequired:
                if attempt + 1 < maxAttempts, ContinuousClock.now < settleDeadline {
                    try await sleep(.seconds(1))
                    try Task.checkCancellation()
                    guard isCurrent(mac, revision) else { throw URLError(.userAuthenticationRequired) }
                    guard item.canAllow else { throw TestingApprovalError.expired }
                    guard isPresented() else { throw TestingApprovalError.presentationInactive }
                    continue
                }
                throw TestingApprovalError.runnerPreparationRequired
            }
        }
    }

    func approveTesting(
        _ item: AppTestingRequest,
        macID: String?,
        retry: Bool = false,
        afterPreparation: Bool = false,
        isPresented: () -> Bool,
        authenticate: (String) async throws -> Bool = ActivityCenter.authenticateTesting,
        sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onExpiry: (TimeInterval) -> Void = { _ in },
        progress: (TestingApprovalStage) -> Void
    ) async throws -> AppTestingRequest {
        guard let mac, let macID, macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
        let expected = generation
        var current = item
        if retry {
            progress(.checking)
            let lookup = try await testingRequest(id: item.id, app: item.app, expectedMacID: macID)
            guard let latest = lookup.request else { throw TestingApprovalError.expired }
            if latest.isApproved {
                guard latest.confirms("approve", for: item) else { throw URLError(.badServerResponse) }
                testingAuthorization = nil
                return latest
            }
            current = latest
            current.minutes = item.minutes
        }
        try Task.checkCancellation()
        guard current.canAllow else { throw TestingApprovalError.expired }
        guard isPresented() else { throw TestingApprovalError.presentationInactive }
        progress(.checking)
        try await requireTestingRunner(&current, mac: mac, revision: expected, afterPreparation: afterPreparation, isPresented: isPresented, sleep: sleep, onExpiry: onExpiry)
        try Task.checkCancellation()
        guard isCurrent(mac, expected), macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
        if !retry || testingAuthorization?.matches(current, generation: expected) != true {
            testingAuthorization = nil
            progress(.authenticating)
            try await requireTestingAuthentication(current, isPresented: isPresented, authenticate: authenticate)
            testingAuthorization = AppTestingRequest.Authorization(current, generation: expected)
        }
        // LocalAuthentication may return before its system sheet yields the
        // key window. Briefly wait for the original approval screen to return.
        for _ in 0..<10 {
            if isPresented() { break }
            try Task.checkCancellation()
            guard isCurrent(mac, expected), macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
            guard current.canAllow else { throw TestingApprovalError.expired }
            try await sleep(.milliseconds(100))
        }
        try Task.checkCancellation()
        guard isCurrent(mac, expected), macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
        guard current.canAllow, testingAuthorization?.matches(current, generation: expected) == true else {
            throw TestingApprovalError.expired
        }
        guard isPresented() else { throw TestingApprovalError.presentationInactive }
        progress(.sending)
        let confirmed = try await respondToTesting(current, action: "approve", mac: mac, revision: expected)
        testingAuthorization = nil
        return confirmed
    }

    private func requireTestingAuthentication(
        _ item: AppTestingRequest, isPresented: () -> Bool, authenticate: (String) async throws -> Bool
    ) async throws {
        try Task.checkCancellation()
        guard item.canAllow else { throw TestingApprovalError.expired }
        guard isPresented() else { throw TestingApprovalError.presentationInactive }
        do {
            guard try await authenticate(item.name) else { throw TestingApprovalError.authenticationFailed }
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as LAError where !isPresented() && [.appCancel, .systemCancel, .notInteractive].contains(error.code) {
            throw TestingApprovalError.presentationInactive
        } catch { throw TestingApprovalError.authenticationFailed }
        try Task.checkCancellation()
    }

    private static func authenticateTesting(_ app: String) async throws -> Bool {
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Allow your agent to test \(app) on this iPhone.")
    }

    func cancelTesting(_ item: AppTestingRequest, macID: String?) async throws {
        guard let mac, let macID, macID == testingMacID else { throw URLError(.userAuthenticationRequired) }
        try await respondToTesting(item, action: "cancel", mac: mac, revision: generation)
    }

    @discardableResult
    private func respondToTesting(_ item: AppTestingRequest, action: String, mac: PairedMac, revision: UInt64) async throws -> AppTestingRequest {
        guard item.isValid, let installation = testingMacID else { throw URLError(.badURL) }
        var payload: [String: Any] = ["deviceId": deviceId, "action": action]
        if action == "approve" { payload["minutes"] = item.minutes ?? 10 }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let receipt: AppTestingRequest
        do {
            let data = try await request(url: mac.baseURL.appending(path: "api/app-testing/\(item.id)"), method: "POST", body: body, mac: mac, timeout: action == "cancel" ? 55 : 12)
            struct Envelope: Decodable { let macID: String; let outcome: String; let request: AppTestingRequest? }
            let value = try jsonDecoder.decode(Envelope.self, from: data)
            guard value.macID == installation, let result = value.request,
                  value.outcome == "request-" + result.state else { throw URLError(.badServerResponse) }
            receipt = result
        } catch let error as URLError where [.networkConnectionLost, .timedOut].contains(error.code) {
            // An interrupted reply can follow a committed change. Only read back
            // the exact request. Never repeat the action to learn its outcome.
            guard !Task.isCancelled, isCurrent(mac, revision), installation == testingMacID,
                  let latest = try? await testingRequest(id: item.id, app: item.app, expectedMacID: installation).request,
                  latest.confirms(action, for: item) else { throw error }
            receipt = latest
        }
        guard isCurrent(mac, revision), installation == testingMacID,
              receipt.confirms(action, for: item) else { throw URLError(.badServerResponse) }
        return receipt
    }

    func open(_ requestedEvent: ActivityEvent) async {
        // A row can stay on screen while its build expires or is removed.
        // Route using the current authenticated event, never that stale row.
        guard let event = cache.events.first(where: { $0.id == requestedEvent.id }) else { return }
        cache.readCursor = max(cache.readCursor, event.sequence)
        publishCache()
        // A problem opens its explanation; other events open their app.
        if !event.isAttention, (event.buildId != nil || event.targetAppName != nil), let onOpenEvent {
            selectedEvent = nil
            isPresented = false
            await onOpenEvent(event)
        } else {
            isPresented = true
            selectedEvent = event
        }
    }

    private func handlePendingTap(refreshFirst: Bool = true) async {
        guard let target = notifications.pendingTap else { return }
        guard mac != nil else {
            errorMessage = "Connect to the original Mac to view this notification."
            isPresented = true
            return
        }
        if refreshFirst { await refresh(fromBeginning: true); return }
        guard target.macID == cache.installationId else {
            errorMessage = "Connect to the original Mac to view this notification."
            isPresented = true
            return
        }
        guard let event = cache.events.first(where: { $0.id == target.eventId }) else {
            errorMessage = "This update is no longer in recent activity."
            isPresented = true
            notifications.clearTap(target)
            return
        }
        notifications.clearTap(target)
        await open(event)
    }

    private var deviceId: String {
        let key = "swiftSim.notificationDeviceId"
        if let saved = defaults.string(forKey: key), UUID(uuidString: saved) != nil { return saved }
        let value = UUID().uuidString.lowercased()
        defaults.set(value, forKey: key)
        return value
    }
    static var pushEnvironment: String {
        Bundle.main.object(forInfoDictionaryKey: "SwiftSimPushEnvironment") as? String == "production" ? "production" : "sandbox"
    }
    private func isCurrent(_ expected: PairedMac, _ revision: UInt64) -> Bool {
        generation == revision && mac?.id == expected.id && mac?.token == expected.token
    }
    private func publishCache() {
        let nextEvents = Array(cache.events.reversed())
        if events != nextEvents { events = nextEvents }
        if preferences != cache.preferences { preferences = cache.preferences }
        let nextUnread = cache.events.reduce(0) { $0 + ($1.sequence > cache.readCursor ? 1 : 0) }
        if unreadCount != nextUnread { unreadCount = nextUnread }
        saveCache()
    }
    private func saveCache() {
        guard let cacheKey, let data = try? jsonEncoder.encode(cache), data.count < 512 * 1024 else { return }
        defaults.set(data, forKey: cacheKey)
    }
    private func request(url: URL, method: String, body: Data?, mac: PairedMac, timeout: TimeInterval = 12) async throws -> Data {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpBody = body
        request.timeoutInterval = timeout
        request.setValue("Bearer \(mac.token)", forHTTPHeaderField: "Authorization")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let transport {
            let (data, response) = try await transport(request)
            guard response.statusCode == 200, data.count < 512 * 1024 else { throw URLError(.badServerResponse) }
            return data
        }
        let (data, response) = try await httpSession.data(for: request)
        guard let response = response as? HTTPURLResponse, response.statusCode == 200, data.count < 512 * 1024 else { throw URLError(.badServerResponse) }
        return data
    }
}

private final class ActivityRedirectFence: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
