import Combine
import Foundation
import UIKit
import UserNotifications

@MainActor
final class CompanionNotifications: ObservableObject {
    static let shared = CompanionNotifications()
    @Published private(set) var deviceToken: String?
    @Published private(set) var pendingTap: ActivityPushTarget?
    @Published private(set) var pendingTestingTap: AppTestingPushTarget?
    @Published private(set) var foregroundUpdate: ActivityPushTarget?
    @Published private(set) var authorization: UNAuthorizationStatus = .notDetermined
    @Published private(set) var registrationMessage: String?
    @Published private(set) var deliveryMessage: String?
    @Published private(set) var diagnostics: CompanionNotificationDiagnostics?
    private let defaults: UserDefaults
    private let now: () -> Date
    private var observations: CompanionPushObservations
    private static let observationsKey = "swiftSim.notificationObservations.v1"

    init(defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.defaults = defaults
        self.now = now
        if let data = defaults.data(forKey: Self.observationsKey), data.count < 2048,
           let saved = try? JSONDecoder().decode(CompanionPushObservations.self, from: data), saved.isValid {
            observations = saved
        } else {
            observations = CompanionPushObservations()
        }
    }

    func refreshAuthorization() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        recordPresentation(authorization: settings.authorizationStatus, alerts: settings.alertSetting, style: settings.alertStyle, scheduled: settings.scheduledDeliverySetting)
        if [.authorized, .provisional, .ephemeral].contains(authorization) { UIApplication.shared.registerForRemoteNotifications() }
    }
    func recordPresentation(authorization: UNAuthorizationStatus, alerts: UNNotificationSetting, style: UNAlertStyle, scheduled: UNNotificationSetting) {
        self.authorization = authorization
        deliveryMessage = Self.deliveryMessage(authorization: authorization, alerts: alerts, style: style, scheduled: scheduled)
        diagnostics = CompanionNotificationDiagnostics(authorization: Self.authorizationValue(authorization), alerts: Self.settingValue(alerts), alertStyle: Self.styleValue(style), scheduledDelivery: Self.settingValue(scheduled), observedAt: now().ISO8601Format(), lastForegroundReceipt: observations.lastForegroundReceipt, lastTap: observations.lastTap)
    }
    static func deliveryMessage(authorization: UNAuthorizationStatus, alerts: UNNotificationSetting, style: UNAlertStyle, scheduled: UNNotificationSetting) -> String? {
        if authorization == .provisional {
            return "Notifications are delivered quietly. Choose immediate alerts in iPhone Settings to see banners."
        }
        guard [.authorized, .ephemeral].contains(authorization) else { return nil }
        if alerts == .disabled {
            return "Notification alerts are off in iPhone Settings. Updates still appear in Swift Sim."
        }
        if style == .none {
            return "Notification banners are off in iPhone Settings. Updates may still appear in Notification Center."
        }
        if scheduled == .enabled {
            return "Scheduled Summary may delay alerts. Choose immediate delivery in iPhone Settings for timely updates."
        }
        return "iPhone Settings allow alerts. Focus, connectivity and iOS scheduling can still delay them."
    }
    func requestPermission() async {
        do { _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) }
        catch { registrationMessage = "Notification permission could not be requested. Try again in Settings." }
        await refreshAuthorization()
    }
    func registered(_ data: Data) {
        deviceToken = data.map { String(format: "%02x", $0) }.joined()
        registrationMessage = nil
    }
    func failedRegistration() {
        registrationMessage = "This build could not register for push. Install a push-enabled Swift Sim build and try again."
    }
    func received(_ target: ActivityPushTarget, foreground: Bool) {
        let observation = CompanionPushObservation(eventId: target.eventId, macID: target.macID, observedAt: now().ISO8601Format())
        if observation.isValid {
            if foreground { observations.lastForegroundReceipt = observation }
            else { observations.lastTap = observation }
            if let encoded = try? JSONEncoder().encode(observations), encoded.count < 2048 {
                defaults.set(encoded, forKey: Self.observationsKey)
            }
            if var current = diagnostics {
                current.lastForegroundReceipt = observations.lastForegroundReceipt
                current.lastTap = observations.lastTap
                diagnostics = current
            }
        }
        if foreground { foregroundUpdate = target } else { pendingTap = target }
    }
    func clearTap(_ target: ActivityPushTarget) { if pendingTap == target { pendingTap = nil } }
    func receivedTesting(_ target: AppTestingPushTarget) { pendingTestingTap = target }
    func clearTestingTap(_ target: AppTestingPushTarget) { if pendingTestingTap == target { pendingTestingTap = nil } }
    private static func authorizationValue(_ value: UNAuthorizationStatus) -> String {
        switch value {
        case .authorized: return "authorized"
        case .provisional: return "provisional"
        case .ephemeral: return "ephemeral"
        case .denied: return "denied"
        default: return "not-determined"
        }
    }
    private static func settingValue(_ value: UNNotificationSetting) -> String {
        switch value {
        case .enabled: return "enabled"
        case .disabled: return "disabled"
        default: return "unsupported"
        }
    }
    private static func styleValue(_ value: UNAlertStyle) -> String {
        switch value {
        case .banner: return "banner"
        case .alert: return "alert"
        default: return "none"
        }
    }
}

struct CompanionPushObservation: Codable, Equatable {
    let eventId: String
    let macID: String
    let observedAt: String
    var isValid: Bool { eventId.count == 64 && eventId.allSatisfy { "0123456789abcdef".contains($0) } && ActivityEvent.validID(macID) && observedAt.count <= 64 && SwiftSimISO8601.date(from: observedAt) != nil }
}

private struct CompanionPushObservations: Codable {
    var lastForegroundReceipt: CompanionPushObservation?
    var lastTap: CompanionPushObservation?
    var isValid: Bool { (lastForegroundReceipt?.isValid ?? true) && (lastTap?.isValid ?? true) }
}

struct CompanionNotificationDiagnostics: Codable, Equatable {
    var schemaVersion = 1
    let authorization: String
    let alerts: String
    let alertStyle: String
    let scheduledDelivery: String
    let observedAt: String
    var lastForegroundReceipt: CompanionPushObservation?
    var lastTap: CompanionPushObservation?

    func scoped(to installationID: String?) -> Self {
        var result = self
        if result.lastForegroundReceipt?.macID != installationID { result.lastForegroundReceipt = nil }
        if result.lastTap?.macID != installationID { result.lastTap = nil }
        return result
    }
}

final class CompanionNotificationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    nonisolated static let allowTestingAction = "ALLOW_APP_TESTING"

    nonisolated static func testingTarget(userInfo: [AnyHashable: Any], action: String) -> AppTestingPushTarget? {
        switch action {
        case allowTestingAction: return AppTestingPushTarget(userInfo: userInfo, allowOnOpen: true)
        case UNNotificationDefaultActionIdentifier: return AppTestingPushTarget(userInfo: userInfo)
        default: return nil
        }
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        let allow = UNNotificationAction(identifier: Self.allowTestingAction, title: "Allow Testing", options: [.foreground, .authenticationRequired])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: "SWIFT_SIM_APP_TESTING", actions: [allow], intentIdentifiers: [])
        ])
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in CompanionNotifications.shared.registered(deviceToken) }
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in CompanionNotifications.shared.failedRegistration() }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if AppTestingPushTarget(userInfo: notification.request.content.userInfo) != nil {
            completionHandler([.banner, .sound]); return
        }
        let target = ActivityPushTarget(userInfo: notification.request.content.userInfo)
        if let target { Task { @MainActor in CompanionNotifications.shared.received(target, foreground: true) } }
        completionHandler([])
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let testing = Self.testingTarget(userInfo: response.notification.request.content.userInfo, action: response.actionIdentifier) {
            Task { @MainActor in CompanionNotifications.shared.receivedTesting(testing) }
            completionHandler(); return
        }
        let target = ActivityPushTarget(userInfo: response.notification.request.content.userInfo)
        if let target { Task { @MainActor in CompanionNotifications.shared.received(target, foreground: false) } }
        completionHandler()
    }
}
