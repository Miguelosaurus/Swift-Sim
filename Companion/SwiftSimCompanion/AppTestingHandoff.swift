import Foundation

/// A launch receipt is only a handoff hint. The Mac authenticates the runner
/// independently before opening a testing session or sending any app input.
struct AppTestingHandoff: Codable, Equatable {
    let attempt: UUID
    let startedAt: Date
    let approval: AppTestingRequest?
    let durationMinutes: Int?
    let macID: String?
    private(set) var runnerReturnedAt: Date?

    static let storageKey = "swiftSim.appTesting.pendingLaunch"
    static let lifetime: TimeInterval = 180

    init(attempt: UUID = UUID(), startedAt: Date = Date(), approval: AppTestingRequest? = nil, minutes: Int = 10, macID: String? = nil) {
        precondition([5, 10, 30, 60].contains(minutes))
        self.attempt = attempt
        self.startedAt = startedAt
        self.approval = approval
        self.durationMinutes = minutes
        self.macID = macID
    }

    var secondsRemaining: TimeInterval {
        max(0, Self.lifetime - Date().timeIntervalSince(startedAt))
    }

    func matches(app: String?, macID: String?) -> Bool {
        (secondsRemaining > 0 || (runnerReturnedAt != nil && approval?.canAllow == true))
            && self.macID == macID
            && (approval == nil || (macID != nil && approval?.isValid == true && (app == nil || approval?.app == app)))
    }

    var launchURL: URL {
        var callback = URLComponents()
        callback.scheme = "swift-sim"
        callback.host = "app-testing"
        callback.path = "/return"
        callback.queryItems = [URLQueryItem(name: "attempt", value: attempt.uuidString)]
        var launch = URLComponents()
        launch.scheme = "ictrl"
        launch.host = "start"
        launch.queryItems = [URLQueryItem(name: "callback", value: callback.url!.absoluteString),
                             URLQueryItem(name: "swiftSimMinutes", value: String(durationMinutes ?? 10))]
        return launch.url!
    }

    static func handles(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "swift-sim" && url.host?.lowercased() == "app-testing"
    }

    enum Receipt: Equatable { case returned, failed }

    func receipt(from url: URL, now: Date = Date()) -> Receipt? {
        guard Self.handles(url), url.path == "/return", url.user == nil,
              url.password == nil, url.port == nil, url.fragment == nil,
              now >= startedAt, now.timeIntervalSince(startedAt) <= Self.lifetime,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, items.count == 2,
              items.filter({ $0.name == "attempt" }).count == 1,
              items.filter({ $0.name == "status" }).count == 1,
              items.first(where: { $0.name == "attempt" })?.value == attempt.uuidString
        else { return nil }
        switch items.first(where: { $0.name == "status" })?.value {
        case "ready": return .returned
        case "failed": return .failed
        default: return nil
        }
    }

    mutating func acceptReturn(from url: URL, now: Date = Date()) -> Receipt? {
        guard runnerReturnedAt == nil, let receipt = receipt(from: url, now: now) else { return nil }
        if receipt == .returned { runnerReturnedAt = now }
        return receipt
    }
}

struct AppTestingRequest: Codable, Equatable {
    let id: String
    let app: String
    let name: String
    var expiresAt: TimeInterval
    let state: String
    var minutes: Int? = nil
    var leaseStartedAt: TimeInterval? = nil
    var leaseEndsAt: TimeInterval? = nil
    var endedAt: TimeInterval? = nil

    var isValid: Bool {
        UUID(uuidString: id) != nil && id.count == 36 && !app.isEmpty && app.count <= 256
            && app.range(of: #"^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$"#, options: .regularExpression) != nil
            && !app.hasPrefix("com.apple.") && !name.isEmpty && name.count <= 80
            && expiresAt.isFinite && ["waiting", "pending", "approved", "consumed", "cancelled", "closed"].contains(state)
            && (minutes == nil || [5, 10, 30, 60].contains(minutes!))
    }
    var canAllow: Bool { isValid && Date().timeIntervalSince1970 < expiresAt && ["pending", "approved"].contains(state) }
    var isApproved: Bool { state == "approved" || state == "consumed" }
    var finishedTesting: Bool { (state == "closed" || state == "cancelled") && endedAt != nil && leaseStartedAt != nil }
}

struct AppTestingBusy: Decodable, Equatable {
    let app: String
    let name: String
    let startedAt: TimeInterval?
    let leaseEndsAt: TimeInterval
    let idleEndsAt: TimeInterval?
    let state: String

    var isValid: Bool {
        !name.isEmpty && name.count <= 256 && app.count <= 256
            && leaseEndsAt.isFinite && (startedAt?.isFinite ?? true) && (idleEndsAt?.isFinite ?? true)
            && ["active", "ending"].contains(state)
    }

    var title: String {
        if state == "ending" { return "Waiting for \(name) testing to stop" }
        let deadline = Date(timeIntervalSince1970: leaseEndsAt).formatted(date: .omitted, time: .shortened)
        return "Busy: testing \(name) until \(deadline)"
    }
}

struct AppTestingPushTarget: Hashable {
    let requestID: String
    let macID: String
    let allowOnOpen: Bool
    init?(userInfo: [AnyHashable: Any], allowOnOpen: Bool = false) {
        guard let id = userInfo["appTestingRequestId"] as? String, id.count == 36, UUID(uuidString: id) != nil,
              let mac = userInfo["macID"] as? String, !mac.isEmpty, mac.count <= 128 else { return nil }
        requestID = id
        macID = mac
        self.allowOnOpen = allowOnOpen
    }
}
