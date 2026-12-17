import Combine
import Foundation

struct LibraryActionNotice: Equatable {
    enum Kind: Equatable {
        case success
        case error
        case information
    }

    let message: String
    let kind: Kind
    var supportIssue: SupportIssue? = nil
}

@MainActor
final class SessionStore: ObservableObject {
    let activity: ActivityCenter

    @Published var isAppTestingPresented = false
    @Published var appTestingReturnURL: URL?
    @Published var appTestingAppName: String?
    @Published var appTestingBundleID: String?
    @Published var appTestingTarget: AppTestingPushTarget?
    @Published var appTestingAutoAllowRequestID: String?
    private var openingTestingNotification: AppTestingPushTarget?
    private var testingTapSubscription: AnyCancellable?
    private var testingPresentationPending = false
    private let jsonDecoder = JSONDecoder()
    private let jsonEncoder = JSONEncoder()
    private var lastSyncedAppsSignature: (macID: String, selector: String?, revision: UInt64, data: Data)?
    private let transportSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        config.networkServiceType = .responsiveData
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: config)
    }()

    func presentPendingTestingRequest() {
        guard testingPresentationPending else { return }
        testingPresentationPending = false
        isAppTestingPresented = true
    }

    func showTesting(for app: String, named name: String) {
        appTestingAppName = name
        appTestingBundleID = app
        appTestingTarget = nil
        appTestingAutoAllowRequestID = nil
        isAppTestingPresented = true
    }

    func openTestingNotification(_ target: AppTestingPushTarget) async {
        guard let mac = pairedMac, openingTestingNotification != target else { return }
        openingTestingNotification = target
        defer { if openingTestingNotification == target { openingTestingNotification = nil } }
        let revision = pairingRevision
        activity.connect(to: mac)
        do {
            let loaded = try await activity.testingRequest(id: target.requestID, expectedMacID: target.macID)
            guard openingTestingNotification == target,
                  Self.pairingResponseIsCurrent(current: pairedMac, expected: mac, currentRevision: pairingRevision, expectedRevision: revision) else { return }
            guard let request = loaded.request else {
                activity.notifications.clearTestingTap(target)
                showLibraryAction("This testing request has ended. Ask your agent to start a new one.", kind: .information)
                return
            }
            appTestingAppName = request.name
            appTestingBundleID = request.app
            appTestingTarget = target
            appTestingAutoAllowRequestID = target.allowOnOpen ? request.id : nil
            testingPresentationPending = activity.isPresented || isMacSettingsPresented
            activity.isPresented = false
            isMacSettingsPresented = false
            if !testingPresentationPending { isAppTestingPresented = true }
            activity.notifications.clearTestingTap(target)
        } catch {
            guard openingTestingNotification == target,
                  Self.pairingResponseIsCurrent(current: pairedMac, expected: mac, currentRevision: pairingRevision, expectedRevision: revision) else { return }
            showLibraryAction("This testing request could not be verified. Check that the original Mac is connected.", kind: .information)
        }
    }

    @Published var currentSession: SimulatorSession?
    @Published var currentDeviceBuild: DeviceBuildSession?
    @Published var isConnected = false
    @Published var deviceBuildStatus: DeviceBuildStatus?
    @Published private(set) var deviceBuildLoadError: String?
    @Published var deviceBuildLogs: [String] = []
    @Published var logs: [String] = []
    @Published var activeTransport: SessionTransport?
    @Published private(set) var isRenewingDeviceBuildLink = false
    @Published private(set) var isStartingCurrentSourceBuild = false
    @Published private(set) var isStartingInstallation = false
    @Published private(set) var deviceBuildActionMessage: String?
    @Published private(set) var buildCurrentSourceMessage: String?
    @Published private(set) var libraryActionNotice: LibraryActionNotice?
    @Published private(set) var pairedMac: PairedMac?
    @Published private(set) var pendingInventoryDeviceLink: InventoryDeviceLink?
    @Published private(set) var helperStatus: HelperConnectionStatus = .notPaired
    @Published private(set) var isPairingMac = false
    @Published private(set) var pairingErrorMessage: String?
    @Published var isMacSettingsPresented = false
    @Published private(set) var recentSessions: [RecentSession] = []
    @Published private(set) var managedApps: [ManagedApp] = []
    @Published private(set) var selectedManagedAppID: String?
    @Published private(set) var tailscaleCheck = ConnectionCheck.notConfigured("Open a Simulator link before checking the connection")
    @Published private(set) var macHelperCheck = ConnectionCheck.notConfigured("Connect your Mac to check its status")
    @Published private(set) var simulatorCheck = ConnectionCheck.notConfigured("Open a Simulator link in Swift Sim")

    private let recentSessionsKey = "recentSessions"
    private let recentDeviceBuildsKey = "recentDeviceBuilds"
    private let managedAppsKey = "managedApps.v1"
    private let pairedMacKey = "pairedMac"
    private var keyboardTail: Task<Void, Never>?
    private var libraryActionDismissTask: Task<Void, Never>?
    private var installHandoff: (id: UUID, build: DeviceBuildSession, viewRevision: UInt64)?
    private var installHandoffDeadline: Date = .distantPast
    private var currentSourceBuildRequestKeys: [String: String] = [:]
    private var pairingRevision: UInt64 = 0
    private var pairingAttemptRevision: UInt64 = 0
    private var connectionChecksRevision: UInt64 = 0
    private var deviceBuildViewRevision: UInt64 = 0
    private var managedAppsRevision: UInt64 = 0
    private var managedAppOperationRevisions: [String: UInt64] = [:]
    private var managedAppMutationsInFlight: [String: UInt64] = [:]

    init(activity: ActivityCenter? = nil, initialPairedMac: PairedMac? = nil) {
        self.activity = activity ?? ActivityCenter()
        loadRecentSessions()
        loadManagedApps()
        if let initialPairedMac {
            pairedMac = initialPairedMac
        } else {
            loadPairedMac()
            Task { await refreshHelperStatus() }
        }
        self.activity.onOpenEvent = { [weak self] event in await self?.openActivityEvent(event) }
        self.activity.onActivePoll = { [weak self] in await self?.syncManagedAppsFromMac() }
        self.activity.onForegroundEvent = { [weak self] event in
            let kind: LibraryActionNotice.Kind = event.isAttention ? .error : event.kind == "queued" ? .information : .success
            self?.showLibraryAction(event.isAttention ? "\(event.targetAppName ?? "Your app") needs attention. Ask your agent to check this update." : event.message.isEmpty ? event.title : "\(event.title). \(event.message)", kind: kind, dismissAfter: 7, supportIssue: event.isAttention ? event.supportIssue : nil)
        }
        testingTapSubscription = self.activity.notifications.$pendingTestingTap.compactMap { $0 }.sink { [weak self] target in
            Task { @MainActor in
                guard let self, self.activity.notifications.pendingTestingTap == target else { return }
                await self.openTestingNotification(target)
            }
        }
    }

    @discardableResult
    func open(_ url: URL) -> Bool {
        if let link = InventoryDeviceLink(url: url) {
            pendingInventoryDeviceLink = link
            return true
        }
        if PairingInvite(url: url) != nil {
            isMacSettingsPresented = true
            Task { _ = await pairMac(using: url) }
            return true
        }

        if PairedMac(url: url) != nil {
            isMacSettingsPresented = true
            Task { _ = await pairMac(using: url) }
            return true
        }

        if let build = DeviceBuildSession(url: url) {
            closeCurrentBuild()
            currentSession = nil
            currentDeviceBuild = build
            if !managedApps.contains(where: { app in app.builds.contains(where: { $0.id == build.id }) }) {
                upsertManagedBuild(ManagedBuild(pending: build))
            }
            Task { await refreshAppState() }
            return true
        }

        guard let session = SimulatorSession(url: url) else { return false }
        closeCurrentBuild()
        currentSession = session
        activeTransport = nil
        simulatorCheck = .checking("Checking this Simulator preview")
        upsertRecentSession(RecentSession(session: session, displayName: nil))
        Task { await refresh() }
        return true
    }

    @discardableResult
    func pairMac(using url: URL) async -> Bool {
        guard PairedMac(url: url) != nil || PairingInvite(url: url) != nil else {
            pairingErrorMessage = "That is not a valid Swift Sim pairing link."
            return false
        }

        pairingAttemptRevision &+= 1
        connectionChecksRevision &+= 1
        let attemptRevision = pairingAttemptRevision
        isPairingMac = true
        pairingErrorMessage = nil
        helperStatus = .checking
        var resolvedCandidate: PairedMac?
        defer {
            if Self.revisionIsCurrent(current: pairingAttemptRevision, expected: attemptRevision) {
                isPairingMac = false
            }
        }

        do {
            let candidate: PairedMac
            if let invite = PairingInvite(url: url) {
                candidate = try await claimPairingInvite(invite)
            } else if let legacy = PairedMac(url: url) {
                candidate = legacy
            } else {
                throw PairingFlowError.invalidLink
            }
            resolvedCandidate = candidate

            var request = URLRequest(url: candidate.statusURL)
            request.timeoutInterval = 10
            let (data, response) = try await URLSession.shared.data(for: request)
            guard Self.revisionIsCurrent(current: pairingAttemptRevision, expected: attemptRevision) else { return false }
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard statusCode == 200 else {
                if statusCode == 401 {
                    pairingErrorMessage = "This pairing link expired or belongs to another Mac. Ask your agent for a fresh link."
                    helperStatus = pairedMac == nil ? .notPaired : .pairingExpired
                } else {
                    pairingErrorMessage = "Your iPhone reached the Mac, but Swift Sim rejected the pairing. Ask your agent to check the Mac helper."
                    helperStatus = pairedMac == nil ? .notPaired : .offline
                }
                showLibraryAction(pairingErrorMessage ?? "Could not connect to this Mac.", kind: .error)
                return false
            }

            let decoded = try jsonDecoder.decode(PairingStatus.self, from: data)
            let verified = candidate.updated(name: decoded.macName)
            let previousPairing = pairedMac
            pairedMac = verified
            guard savePairedMac() else {
                pairedMac = previousPairing
                pairingErrorMessage = "Swift Sim could not securely save this Mac pairing. Try the pairing link again."
                helperStatus = previousPairing == nil ? .notPaired : .offline
                showLibraryAction(pairingErrorMessage ?? "Could not save this Mac pairing.", kind: .error)
                return false
            }
            pairingRevision &+= 1
            if previousPairing?.id != verified.id {
                invalidateRemoteManagedAppsForPairingChange()
            }
            helperStatus = .online
            tailscaleCheck = .ready("Your iPhone can reach \(verified.displayName)")
            macHelperCheck = .ready("Pairing verified with \(verified.displayName)")
            pairingErrorMessage = nil
            showLibraryAction("Connected to \(verified.displayName).", kind: .success, dismissAfter: 7)
            await syncManagedAppsFromMac(expectedMac: verified, pairingRevision: pairingRevision)
            return true
        } catch {
            guard Self.revisionIsCurrent(current: pairingAttemptRevision, expected: attemptRevision) else { return false }
            let host = resolvedCandidate?.hostDisplayName
                ?? PairingInvite(url: url)?.baseURL.host
                ?? "this Mac"
            pairingErrorMessage = error is PairingFlowError
                ? error.localizedDescription
                : pairingFailureMessage(for: error, host: host)
            helperStatus = pairedMac == nil ? .notPaired : .offline
            showLibraryAction(pairingErrorMessage ?? "Could not connect to this Mac.", kind: .error)
            return false
        }
    }

    private func claimPairingInvite(_ invite: PairingInvite) async throws -> PairedMac {
        var request = URLRequest(url: invite.claimURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("Bearer \(invite.invite)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try jsonEncoder.encode(PairingClaimRequest(clientNonce: UUID().uuidString))

        for attempt in 0..<2 {
            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (statusCode == 408 || statusCode >= 500) && attempt == 0 {
                    continue
                }
                guard statusCode == 200 else {
                    switch statusCode {
                    case 409: throw PairingFlowError.consumed
                    case 410: throw PairingFlowError.expired
                    case 401: throw PairingFlowError.unreachable
                    default: throw PairingFlowError.rejected
                    }
                }

                let claim = try jsonDecoder.decode(PairingClaim.self, from: data)
                guard !claim.token.isEmpty,
                      invite.installationID.isEmpty || claim.installationID == invite.installationID else {
                    throw PairingFlowError.rejected
                }
                return PairedMac(
                    token: claim.token,
                    baseURL: invite.baseURL,
                    displayName: claim.macName.isEmpty ? invite.displayName : claim.macName
                )
            } catch {
                guard attempt == 0, shouldRetryPairingClaim(error) else { throw error }
            }
        }

        throw PairingFlowError.rejected
    }

    private func shouldRetryPairingClaim(_ error: Error) -> Bool {
        guard !Task.isCancelled, let urlError = error as? URLError else { return false }
        switch urlError.code {
        case .timedOut, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet:
            return true
        default:
            return false
        }
    }

    func reopen(_ recent: RecentSession) {
        closeCurrentBuild()
        currentSession = recent.session
        activeTransport = nil
        simulatorCheck = .checking("Checking (recent.displayName)")
        upsertRecentSession(recent.touch())
        Task { await refresh() }
    }

    private func openActivityEvent(_ event: ActivityEvent) async {
        guard let expectedMac = pairedMac else { return }
        let revision = pairingRevision
        let buildID = event.kind == "build-ready" ? event.buildId : nil
        // Fence the previous detail's refresh and installer callback before fetching the tapped build.
        if buildID != nil { closeCurrentSession() }
        let viewRevision = deviceBuildViewRevision
        var status: DeviceBuildStatus?
        if let buildID {
            status = try? await activity.buildStatus(id: buildID, from: expectedMac)
        } else {
            await refreshHelperStatus()
        }
        guard !Task.isCancelled,
              Self.pairingResponseIsCurrent(current: pairedMac, expected: expectedMac, currentRevision: pairingRevision, expectedRevision: revision),
              Self.revisionIsCurrent(current: deviceBuildViewRevision, expected: viewRevision) else { return }
        if let status, let session = Self.pairedDeviceBuildSession(from: status, mac: expectedMac) {
            isMacSettingsPresented = false
            reopen(ManagedBuild(session: session, status: status), status: status)
        } else if buildID == nil, let app = Self.activityApp(for: event, in: managedApps, ownerPairingID: expectedMac.id) {
            isMacSettingsPresented = false
            openManagedApp(app)
        } else {
            activity.isPresented = true
            activity.selectedEvent = event
            showLibraryAction("This update couldn't be opened from the connected Mac.", kind: .information)
        }
    }

    static func activityApp(for event: ActivityEvent, in apps: [ManagedApp], ownerPairingID: String) -> ManagedApp? {
        let owned = apps.filter { $0.ownerPairingID == ownerPairingID }
        if let buildID = event.buildId,
           let app = owned.first(where: { $0.builds.contains(where: { $0.id == buildID }) }) {
            return app
        }
        // Older authenticated live events carry an app name but no build ID.
        // Use it only for unambiguous page navigation within this paired Mac;
        // never use it to launch an app or choose an install artifact.
        guard let name = event.targetAppName else { return nil }
        let matches = owned.filter { $0.displayName == name }
        return matches.count == 1 ? matches[0] : nil
    }

    func closeCurrentSession() {
        closeCurrentBuild()
        currentSession = nil
        isConnected = false
        activeTransport = nil
        logs = []
        selectedManagedAppID = nil
    }

    func openManagedApp(_ app: ManagedApp) {
        closeCurrentBuild()
        selectedManagedAppID = app.id
        currentSession = nil
        buildCurrentSourceMessage = nil
        touchManagedApp(app.id)
    }

    func closeManagedApp() {
        selectedManagedAppID = nil
    }

    func reopen(_ build: ManagedBuild, status: DeviceBuildStatus? = nil) {
        closeCurrentBuild()
        selectedManagedAppID = build.appID
        currentSession = nil
        deviceBuildStatus = status ?? DeviceBuildStatus(cached: build)
        currentDeviceBuild = build.session
        touchManagedApp(build.appID)
        if status == nil { Task { await refreshAppState() } }
    }

    func closeCurrentBuild() {
        invalidateInstallHandoff()
        deviceBuildViewRevision &+= 1
        currentDeviceBuild = nil
        deviceBuildStatus = nil
        deviceBuildLoadError = nil
        deviceBuildLogs = []
        deviceBuildActionMessage = nil
    }

    func refresh() async {
        guard let session = currentSession else { return }
        let viewRevision = deviceBuildViewRevision
        do {
            let (data, response) = try await URLSession.shared.data(from: session.statusURL)
            guard Self.simulatorResponseIsCurrent(
                current: currentSession,
                expected: session,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                isConnected = false
                simulatorCheck = .issue("This saved preview is unavailable. Open a new Simulator link")
                return
            }
            var displayName = "Simulator"
            if let status = try? jsonDecoder.decode(SessionStatus.self, from: data) {
                let name = status.scheme.isEmpty ? nil : status.scheme
                displayName = name ?? displayName
                activeTransport = status.stream
                upsertRecentSession(
                    RecentSession(
                        session: session,
                        displayName: name,
                        recentProjectID: status.recentProjectID
                    )
                )
            }
            isConnected = true
            simulatorCheck = .ready("\(displayName) is available to open")
            await fetchLogs()
        } catch {
            guard Self.simulatorResponseIsCurrent(
                current: currentSession,
                expected: session,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            isConnected = false
            simulatorCheck = .issue("This saved preview is unavailable. Open a new Simulator link")
        }
    }

    func fetchLogs() async {
        guard let session = currentSession else { return }
        let viewRevision = deviceBuildViewRevision
        do {
            let (data, _) = try await URLSession.shared.data(from: session.logsURL)
            guard Self.simulatorResponseIsCurrent(
                current: currentSession,
                expected: session,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            let decoded = try jsonDecoder.decode(SessionLogs.self, from: data)
            logs = decoded.logs
        } catch {
            guard Self.simulatorResponseIsCurrent(
                current: currentSession,
                expected: session,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            logs = ["Unable to load logs: \(error.localizedDescription)"]
        }
    }

    func refreshDeviceBuild() async {
        guard let build = currentDeviceBuild else { return }
        let viewRevision = deviceBuildViewRevision
        let pairingSnapshot = pairingRevision
        do {
            let decoded = try await fetchDeviceBuildStatus(
                urls: preferredDeviceBuildURLs(
                    direct: build.statusURL,
                    paired: pairedMac?.buildStatusURL(build.id)
                )
            )
            guard Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ), pairingRevision == pairingSnapshot else { return }
            let resolvedSession = renewedDeviceBuildSession(from: decoded) ?? build
            if resolvedSession != build { invalidateInstallHandoff(); deviceBuildViewRevision &+= 1 }
            currentDeviceBuild = resolvedSession
            deviceBuildStatus = decoded
            deviceBuildLoadError = nil
            let managedBuild = ManagedBuild(session: resolvedSession, status: decoded)
            upsertManagedBuild(managedBuild)
            selectedManagedAppID = managedBuild.appID
            await fetchDeviceBuildLogs()
        } catch {
            guard Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ), pairingRevision == pairingSnapshot else { return }
            recordBuildStatusError(error)
        }
    }

    func recordBuildStatusError(_ error: Error, now: Date = Date()) {
        // iOS can interrupt this refresh while it takes over the installer,
        // especially when the app being replaced is Swift Sim itself.
        guard !isStartingInstallation, now >= installHandoffDeadline else { return }
        deviceBuildLoadError = error.localizedDescription
    }

    func refreshAppState() async {
        if currentDeviceBuild != nil {
            await refreshDeviceBuild()
        }
        await refreshHelperStatus()
    }

    private func decodeServerError(_ data: Data) -> String? {
        guard let decoded = try? jsonDecoder.decode(ServerError.self, from: data) else { return nil }
        return decoded.error
    }

    func fetchDeviceBuildLogs() async {
        guard let build = currentDeviceBuild else { return }
        let viewRevision = deviceBuildViewRevision
        do {
            let (data, _) = try await URLSession.shared.data(from: build.logsURL)
            guard Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            let decoded = try jsonDecoder.decode(DeviceBuildLogs.self, from: data)
            deviceBuildLogs = decoded.logs
        } catch {
            guard Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            deviceBuildLogs = ["Unable to load build logs: \(error.localizedDescription)"]
        }
    }

    var currentBuildInstallationState: InstallationState {
        guard let build = currentDeviceBuild else { return .unknown }
        let status = deviceBuildStatus?.id == build.id ? deviceBuildStatus : nil
        let cached = managedApps.lazy.flatMap(\.builds).first(where: { $0.id == build.id })
        let saved = Self.resolvedInstallationState(status: status, cached: cached)
        if let cached, let inventory = currentBuildInstalledApp {
            return inventory.installationStatus(version: cached.version, build: cached.buildNumber, saved: saved)
        }
        return saved
    }

    var currentBuildIsInstalled: Bool { currentBuildInstallationState.isInstalled }

    var currentBuildInstalledApp: InstalledAppObservation? {
        guard let build = currentDeviceBuild else { return nil }
        return managedApps.first { $0.builds.contains { $0.id == build.id } }?.recentInstalledApp
    }

    func iconReference(for build: ManagedBuild) -> AppIconReference? {
        guard let base = URL(string: build.baseURLString) else { return nil }
        let owner = managedApps.first(where: { $0.id == build.appID })?.ownerPairingID
        let mac = pairedMac.flatMap { owner == $0.id ? $0 : nil }
        return AppIconReference(digest: build.iconDigest, buildID: build.id, baseURL: base, token: build.token, pairedMac: mac)
    }

    func iconReference(for app: ManagedApp) -> AppIconReference? {
        for build in app.builds.sorted(by: { $0.createdAt > $1.createdAt }) {
            if let reference = iconReference(for: build) { return reference }
        }
        return nil
    }


    @discardableResult
    func beginCurrentBuildInstall() -> UUID? {
        guard !isStartingInstallation, !currentBuildIsInstalled,
              let build = currentDeviceBuild, currentBuildInstallURL() != nil else { return nil }
        let id = UUID()
        installHandoff = (id, build, deviceBuildViewRevision)
        isStartingInstallation = true
        deviceBuildActionMessage = nil
        deviceBuildLoadError = nil
        return id
    }

    @discardableResult
    func finishCurrentBuildInstallHandoff(opened: Bool, attemptID: UUID) -> Bool {
        guard let attempt = installHandoff, attempt.id == attemptID,
              Self.deviceBuildResponseIsCurrent(current: currentDeviceBuild, expected: attempt.build,
                currentRevision: deviceBuildViewRevision, expectedRevision: attempt.viewRevision) else { return false }
        invalidateInstallHandoff()
        guard opened else {
            deviceBuildActionMessage = "The installer didn't open. Try again."
            return false
        }
        // Opening the URL is a request, never proof of installation.
        installHandoffDeadline = Date().addingTimeInterval(30)
        updateManagedBuild(attempt.build.id) { $0.markingInstallRequested() }
        deviceBuildStatus = deviceBuildStatus?.markingInstallRequested()
        deviceBuildActionMessage = "Install requested. Approve the iOS prompt, then return here to check."
        return true
    }

    private func invalidateInstallHandoff() {
        installHandoff = nil
        installHandoffDeadline = .distantPast
        isStartingInstallation = false
    }

    func syncCurrentBuildInstallRequested() async {
        guard let build = currentDeviceBuild else { return }
        let viewRevision = deviceBuildViewRevision
        var request = URLRequest(url: build.installRequestURL)
        request.httpMethod = "POST"
        request.timeoutInterval = 8
        request.setValue("1", forHTTPHeaderField: "X-Swift-Sim-Companion-Install")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let decoded = try? jsonDecoder.decode(DeviceBuildStatus.self, from: data),
              Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
              ) else {
            if Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) {
                deviceBuildActionMessage = "Install requested. Return after iOS finishes installing."
            }
            return
        }
        deviceBuildStatus = decoded
        deviceBuildLoadError = nil
        upsertManagedBuild(ManagedBuild(session: build, status: decoded))
    }

    func currentBuildInstallURL() -> URL? {
        guard let build = currentDeviceBuild else { return nil }

        if let status = deviceBuildStatus {
            guard status.id == build.id, status.isReady, status.signing.deviceInstallable,
                  !status.isPreparingManagedLink else { return nil }
            if let expiry = status.expiryDate, expiry <= Date() {
                return nil
            }
            if let installURLString = status.links?.installURL, !installURLString.isEmpty,
               let installURL = URL(string: installURLString) {
                return installURL
            }
            return build.installURL ?? build.installPageURL
        }

        guard let managedBuild = managedApps.lazy.flatMap(\.builds).first(where: { $0.id == build.id }),
              managedBuild.state == "ready",
              managedBuild.origin != "xcode",
              managedBuild.isLinkActive else {
            return nil
        }
        return build.installURL ?? build.installPageURL
    }

    func prepareCurrentBuildInstallURL() async -> URL? {
        guard let build = currentDeviceBuild else { return nil }
        let viewRevision = deviceBuildViewRevision

        if let installURL = currentBuildInstallURL() {
            return installURL
        }

        if deviceBuildStatus?.isReady != true {
            await refreshDeviceBuild()
        }

        guard Self.deviceBuildResponseIsCurrent(current: currentDeviceBuild, expected: build,
            currentRevision: deviceBuildViewRevision, expectedRevision: viewRevision) else { return nil }
        guard let status = deviceBuildStatus, status.isReady else {
            deviceBuildActionMessage = "This app is still being prepared. Try again in a moment."
            return nil
        }

        if let expiry = status.expiryDate, expiry <= Date() {
            deviceBuildActionMessage = "This install link has expired. Create a new one to continue."
            return nil
        }

        return currentBuildInstallURL()
    }

    private func preferredDeviceBuildURLs(direct: URL, paired: URL?) -> [URL] {
        Self.preferredDeviceBuildURLs(
            direct: direct,
            paired: paired,
            helperIsOnline: helperStatus == .online
        )
    }

    static func preferredDeviceBuildURLs(direct: URL, paired: URL?, helperIsOnline: Bool) -> [URL] {
        let ordered: [URL?]
        if helperIsOnline {
            ordered = [paired, direct]
        } else {
            ordered = [direct, paired]
        }
        var seen = Set<String>()
        return ordered.compactMap { url in
            guard let url, seen.insert(url.absoluteString).inserted else { return nil }
            return url
        }
    }

    private func fetchDeviceBuildStatus(
        urls: [URL]
    ) async throws -> DeviceBuildStatus {
        var lastError: Error = SessionStoreRequestError.noReachableSource
        for url in urls {
            var request = URLRequest(url: url)
            request.timeoutInterval = 8
            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                    lastError = SessionStoreRequestError.unexpectedResponse
                    continue
                }
                return try jsonDecoder.decode(DeviceBuildStatus.self, from: data)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func renewedDeviceBuildSession(from status: DeviceBuildStatus) -> DeviceBuildSession? {
        guard let link = status.links?.customScheme,
              let url = URL(string: link) else { return nil }
        return DeviceBuildSession(url: url)
    }

    func renewCurrentDeviceBuildLink() async {
        guard let build = currentDeviceBuild else { return }
        guard let mac = pairedMac else {
            deviceBuildActionMessage = "Connect your Mac, then try creating the link again."
            return
        }

        let expectedPairingRevision = pairingRevision
        let viewRevision = deviceBuildViewRevision
        isRenewingDeviceBuildLink = true
        deviceBuildActionMessage = nil
        defer { isRenewingDeviceBuildLink = false }

        var request = URLRequest(url: mac.buildRenewURL(build.id))
        request.httpMethod = "POST"
        request.timeoutInterval = 60

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                deviceBuildActionMessage = decodeServerError(data) ?? "Swift Sim couldn't create a new link. Try again."
                return
            }
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
            ), Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            let decoded = try jsonDecoder.decode(DeviceBuildStatus.self, from: data)
            guard let link = decoded.links?.customScheme,
                  let url = URL(string: link),
                  let renewedSession = DeviceBuildSession(url: url) else {
                deviceBuildActionMessage = "Swift Sim couldn't create the link. Try again."
                return
            }
            invalidateInstallHandoff()
            deviceBuildViewRevision &+= 1
            currentDeviceBuild = renewedSession
            deviceBuildStatus = decoded
            deviceBuildLoadError = nil
            upsertManagedBuild(ManagedBuild(session: renewedSession, status: decoded))
            deviceBuildActionMessage = "New install link created."
        } catch {
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
            ), Self.deviceBuildResponseIsCurrent(
                current: currentDeviceBuild,
                expected: build,
                currentRevision: deviceBuildViewRevision,
                expectedRevision: viewRevision
            ) else { return }
            deviceBuildActionMessage = "Check that your Mac is awake and Tailscale is connected, then try again."
        }
    }

    func buildCurrentSource(for app: ManagedApp) async {
        guard !isStartingCurrentSourceBuild else { return }
        guard !app.id.hasPrefix("local:"), !app.id.hasPrefix("pending:") else {
            buildCurrentSourceMessage = "Pair the Mac that created this app once to enable remote builds. No cable or shared Wi-Fi is required."
            return
        }
        guard let mac = pairedMac else {
            buildCurrentSourceMessage = "Remote builds are not paired on this iPhone yet. Pair your Mac once—no cable or shared Wi-Fi is required."
            return
        }
        guard Self.managedAppOwnerIsCurrent(ownerPairingID: app.ownerPairingID, pairedMacID: mac.id) else {
            buildCurrentSourceMessage = "This app is not owned by the currently paired Mac. Refresh the library or pair the Mac that created it."
            return
        }
        let expectedPairingRevision = pairingRevision
        if helperStatus != .online {
            await refreshHelperStatus()
        }
        guard Self.pairingResponseIsCurrent(
            current: pairedMac,
            expected: mac,
            currentRevision: pairingRevision,
            expectedRevision: expectedPairingRevision
        ) else { return }
        guard helperStatus == .online else {
            buildCurrentSourceMessage = "Your Mac is offline or unreachable through Tailscale. Remote builds work from anywhere when both devices are online."
            return
        }

        isStartingCurrentSourceBuild = true
        buildCurrentSourceMessage = nil
        defer { isStartingCurrentSourceBuild = false }

        var request = URLRequest(url: mac.appBuildCurrentSourceURL(app.id))
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        let idempotencyKey = currentSourceBuildRequestKeys[app.id] ?? UUID().uuidString
        currentSourceBuildRequestKeys[app.id] = idempotencyKey
        request.httpBody = try? jsonEncoder.encode([
            "idempotencyKey": idempotencyKey,
        ])

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
            ) else { return }
            guard let httpResponse = response as? HTTPURLResponse,
                  httpResponse.statusCode == 200 || httpResponse.statusCode == 202 else {
                buildCurrentSourceMessage = decodeServerError(data)
                    ?? "Swift Sim couldn't start the build. Check the project on your Mac and try again."
                return
            }

            let status = try jsonDecoder.decode(DeviceBuildStatus.self, from: data)
            guard let session = Self.pairedDeviceBuildSession(from: status, mac: mac) else {
                buildCurrentSourceMessage = "The Mac started the build, but Swift Sim couldn't open its progress."
                return
            }

            currentDeviceBuild = session
            currentSession = nil
            deviceBuildStatus = status
            deviceBuildLogs = []
            deviceBuildActionMessage = nil
            let managedBuild = ManagedBuild(session: session, status: status)
            upsertManagedBuild(managedBuild)
            selectedManagedAppID = managedBuild.appID
            currentSourceBuildRequestKeys[app.id] = nil
            buildCurrentSourceMessage = nil
        } catch {
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
            ) else { return }
            buildCurrentSourceMessage = "Your Mac is unreachable through the private remote connection. Keep it awake and online, then try again."
        }
    }

    static func pairedDeviceBuildSession(from status: DeviceBuildStatus, mac: PairedMac) -> DeviceBuildSession? {
        guard let customScheme = status.links?.customScheme,
              let url = URL(string: customScheme),
              url.scheme == "swift-sim", url.host == "device-build",
              url.pathComponents.dropFirst().first == status.id,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let token = components.queryItems?.first(where: { $0.name == "token" })?.value,
              !token.isEmpty else {
            return nil
        }
        if status.origin != "xcode", let session = DeviceBuildSession(url: url),
           ["http", "https"].contains(session.baseURL.scheme), session.baseURL.host != nil {
            return session
        }
        return DeviceBuildSession(id: status.id, token: token, baseURL: mac.baseURL)
    }

    func sendControl(_ control: String) async {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.controlURL(control))
        request.httpMethod = "POST"
        _ = try? await transportSession.data(for: request)
        await refresh()
    }

    func typeText(_ text: String) {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.typeURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode(["text": text])
        enqueueKeyboardRequest(request)
    }

    func sendKey(_ key: String) {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.keyURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode(["key": key])
        enqueueKeyboardRequest(request)
    }

    private func enqueueKeyboardRequest(_ request: URLRequest) {
        let previous = keyboardTail
        let session = transportSession
        keyboardTail = Task {
            await previous?.value
            _ = try? await session.data(for: request)
        }
    }

    func tapSimulator(x: Double, y: Double) async {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.tapURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode([
            "x": min(max(x, 0), 1),
            "y": min(max(y, 0), 1),
        ])
        _ = try? await transportSession.data(for: request)
    }

    func sendGesture(_ event: SimulatorGestureEvent) async {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.gestureURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode(event)
        _ = try? await transportSession.data(for: request)
    }

    func sendMultiTouch(_ event: SimulatorMultiTouchEvent) async {
        guard let session = currentSession else { return }
        var request = URLRequest(url: session.multiTouchURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode(event)
        _ = try? await transportSession.data(for: request)
    }

    func refreshHelperStatus() async {
        guard let mac = pairedMac else {
            if helperStatus != .notPaired { helperStatus = .notPaired }
            return
        }
        let revision = pairingRevision

        if helperStatus != .checking { helperStatus = .checking }
        do {
            let (data, response) = try await transportSession.data(from: mac.statusURL)
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: revision
            ) else { return }
            guard statusCode == 200 else {
                let nextStatus: HelperConnectionStatus = statusCode == 401 ? .pairingExpired : .offline
                if helperStatus != nextStatus { helperStatus = nextStatus }
                return
            }
            let decoded = try jsonDecoder.decode(PairingStatus.self, from: data)
            let updatedMac = mac.updated(name: decoded.macName)
            if updatedMac != mac {
                pairedMac = updatedMac
                _ = savePairedMac()
            }
            if helperStatus != .online { helperStatus = .online }
            await syncManagedAppsFromMac(expectedMac: updatedMac, pairingRevision: revision)
        } catch {
            guard Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: revision
            ) else { return }
            if helperStatus != .offline { helperStatus = .offline }
        }
    }

    static func pairingResponseIsCurrent(
        current: PairedMac?,
        expected: PairedMac,
        currentRevision: UInt64,
        expectedRevision: UInt64
    ) -> Bool {
        pairingContextIsCurrent(
            current: current,
            expected: expected,
            currentRevision: currentRevision,
            expectedRevision: expectedRevision
        )
    }

    static func pairingContextIsCurrent(
        current: PairedMac?,
        expected: PairedMac?,
        currentRevision: UInt64,
        expectedRevision: UInt64
    ) -> Bool {
        currentRevision == expectedRevision
            && current?.id == expected?.id
            && current?.token == expected?.token
    }

    static func revisionIsCurrent(current: UInt64, expected: UInt64) -> Bool {
        current == expected
    }

    static func simulatorResponseIsCurrent(
        current: SimulatorSession?,
        expected: SimulatorSession,
        currentRevision: UInt64,
        expectedRevision: UInt64
    ) -> Bool {
        currentRevision == expectedRevision && current == expected
    }

    static func managedAppOwnerIsCurrent(ownerPairingID: String?, pairedMacID: String) -> Bool {
        ownerPairingID == pairedMacID
    }

    static func managedAppShouldBeRemovedDuringSync(
        appID: String,
        ownerPairingID: String?,
        syncingMacID: String,
        remoteIDs: Set<String>
    ) -> Bool {
        ownerPairingID == syncingMacID && !remoteIDs.contains(appID)
    }

    static func managedBuildShouldBePreservedDuringSync(
        buildID: String,
        buildBaseURLString: String,
        remoteIDs: Set<String>,
        syncingBaseURLString: String
    ) -> Bool {
        !remoteIDs.contains(buildID) && buildBaseURLString != syncingBaseURLString
    }

    static func connectionDiagnosticsAreCurrent(
        currentMac: PairedMac?,
        expectedMac: PairedMac?,
        currentPairingRevision: UInt64,
        expectedPairingRevision: UInt64,
        currentSimulatorViewRevision: UInt64,
        expectedSimulatorViewRevision: UInt64
    ) -> Bool {
        pairingContextIsCurrent(
            current: currentMac,
            expected: expectedMac,
            currentRevision: currentPairingRevision,
            expectedRevision: expectedPairingRevision
        ) && revisionIsCurrent(
            current: currentSimulatorViewRevision,
            expected: expectedSimulatorViewRevision
        )
    }

    func refreshConnectionChecks() async {
        connectionChecksRevision &+= 1
        let checkRevision = connectionChecksRevision
        let expectedMac = pairedMac
        let expectedPairingRevision = pairingRevision
        let expectedSimulatorViewRevision = deviceBuildViewRevision
        let recentSnapshot = recentSessions
        guard let baseURL = Self.preferredConnectionBaseURL(
            paired: expectedMac?.baseURL,
            recent: recentSnapshot.first?.session.baseURL
        ) else {
            tailscaleCheck = .notConfigured("Open a Simulator link before checking the connection")
            macHelperCheck = .notConfigured("Connect your Mac to check its status")
            simulatorCheck = .notConfigured("Open a Simulator link in Swift Sim")
            return
        }

        tailscaleCheck = .checking("Checking Tailscale")
        macHelperCheck = .checking("Looking for Swift Sim on your Mac")
        simulatorCheck = recentSnapshot.isEmpty
            ? .notConfigured("Open a Simulator link in Swift Sim")
            : .checking("Checking saved Simulator previews")

        let connectionURL = expectedMac?.statusURL ?? baseURL.appending(path: "health")
        var healthRequest = URLRequest(url: connectionURL)
        healthRequest.timeoutInterval = 8

        do {
            let (data, response) = try await URLSession.shared.data(for: healthRequest)
            guard Self.revisionIsCurrent(current: connectionChecksRevision, expected: checkRevision),
                  Self.pairingContextIsCurrent(
                    current: pairedMac,
                    expected: expectedMac,
                    currentRevision: pairingRevision,
                    expectedRevision: expectedPairingRevision
                  ) else { return }
            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            if statusCode == 200 {
                if let mac = expectedMac,
                   let decoded = try? jsonDecoder.decode(PairingStatus.self, from: data) {
                    pairedMac = mac.updated(name: decoded.macName)
                    savePairedMac()
                }
                tailscaleCheck = .ready("Your iPhone can reach your Mac")
                macHelperCheck = .ready("Swift Sim is running on your Mac")
            } else if statusCode == 401 {
                tailscaleCheck = .ready("Your iPhone reached the Mac")
                macHelperCheck = .issue("The pairing link expired. Pair again with a fresh link")
                helperStatus = .pairingExpired
            } else {
                tailscaleCheck = .ready("Your iPhone reached the Mac")
                macHelperCheck = .issue("Swift Sim answered unexpectedly. Ask your agent to check the helper")
            }
        } catch {
            guard Self.revisionIsCurrent(current: connectionChecksRevision, expected: checkRevision),
                  Self.pairingContextIsCurrent(
                    current: pairedMac,
                    expected: expectedMac,
                    currentRevision: pairingRevision,
                    expectedRevision: expectedPairingRevision
                  ) else { return }
            tailscaleCheck = .issue("Your iPhone could not reach your Mac. Check Tailscale on both devices")
            macHelperCheck = .notConfigured("Not checked because the Mac could not be reached")
        }

        guard !recentSnapshot.isEmpty else { return }

        let availableSession = await withTaskGroup(of: RecentSession?.self) { group in
            for recent in recentSnapshot {
                group.addTask {
                    var request = URLRequest(url: recent.session.statusURL)
                    request.timeoutInterval = 8
                    guard let (_, response) = try? await URLSession.shared.data(for: request),
                          (response as? HTTPURLResponse)?.statusCode == 200 else {
                        return Optional<RecentSession>.none
                    }
                    return Optional.some(recent)
                }
            }

            for await recent in group {
                if let recent {
                    group.cancelAll()
                    return Optional.some(recent)
                }
            }
            return Optional<RecentSession>.none
        }

        guard Self.revisionIsCurrent(current: connectionChecksRevision, expected: checkRevision),
              Self.connectionDiagnosticsAreCurrent(
                currentMac: pairedMac,
                expectedMac: expectedMac,
                currentPairingRevision: pairingRevision,
                expectedPairingRevision: expectedPairingRevision,
                currentSimulatorViewRevision: deviceBuildViewRevision,
                expectedSimulatorViewRevision: expectedSimulatorViewRevision
              ) else { return }

        if let availableSession {
            simulatorCheck = .ready("\(availableSession.displayName) is available to open")
            return
        }

        simulatorCheck = .issue("Saved previews are unavailable. Open a new Simulator link")
    }

    func forgetPairedMac() {
        pairingAttemptRevision &+= 1
        connectionChecksRevision &+= 1
        pairingRevision &+= 1
        pairedMac = nil
        invalidateRemoteManagedAppsForPairingChange()
        helperStatus = .notPaired
        pairingErrorMessage = nil
        isPairingMac = false
        UserDefaults.standard.removeObject(forKey: pairedMacKey)
    }

    func bindInventoryDevice(_ link: InventoryDeviceLink) {
        guard let mac = pairedMac, link.matches(mac) else {
            showLibraryAction("Connect the Mac that created this iPhone link first.", kind: .error)
            return
        }
        var bound = mac
        bound.inventoryDeviceSelector = link.selector
        pairedMac = bound
        guard savePairedMac() else {
            pairedMac = mac
            showLibraryAction("Swift Sim couldn't save this iPhone link. Try again.", kind: .error)
            return
        }
        pairingRevision &+= 1
        managedApps = managedApps.map { app in
            var updated = app
            updated.installedApp = nil
            return updated
        }
        saveManagedApps()
        Task { await refreshHelperStatus() }
    }

    private func pairingFailureMessage(for error: Error, mac: PairedMac) -> String {
        pairingFailureMessage(for: error, host: mac.hostDisplayName)
    }

    private func pairingFailureMessage(for error: Error, host: String) -> String {
        if let urlError = error as? URLError {
            switch urlError.code {
            case .timedOut:
                return "Timed out reaching \(host). Make sure Tailscale is on and the Mac is awake."
            case .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet:
                return "Could not reach \(host). No cable is needed—turn on Tailscale on this iPhone and the Mac, then try again."
            case .secureConnectionFailed, .serverCertificateUntrusted:
                return "The private connection to \(host) could not be verified. Ask your agent to repair the Tailscale Serve route."
            case .appTransportSecurityRequiresSecureConnection:
                return "This pairing handoff used an insecure HTTP address. Ask your agent for a new HTTPS pairing link."
            default:
                break
            }
        }
        return "Could not verify this Mac: \(error.localizedDescription)"
    }

    func removeRecentSession(_ recent: RecentSession) {
        recentSessions.removeAll { $0.id == recent.id }
        saveRecentSessions()
    }

    func archiveManagedApp(_ app: ManagedApp, archived: Bool) {
        guard let index = managedApps.firstIndex(where: { $0.id == app.id }) else { return }
        let expectedMac = pairedMac
        let expectedPairingRevision = pairingRevision
        guard app.ownerPairingID == nil || app.ownerPairingID == expectedMac?.id else {
            showLibraryAction(
                "This app belongs to a different Mac. Refresh the library before changing it.",
                kind: .error
            )
            return
        }
        managedAppsRevision &+= 1
        let operationRevision = nextManagedAppOperationRevision(app.id)
        managedAppMutationsInFlight[app.id] = operationRevision
        managedApps[index] = managedApps[index].settingArchived(archived)
        selectedManagedAppID = nil
        sortAndSaveManagedApps()
        dismissLibraryActionMessage()
        Task {
            defer { finishManagedAppMutation(app.id, revision: operationRevision) }
            guard await syncArchiveToMac(
                appID: app.id,
                archived: archived,
                expectedMac: expectedMac,
                expectedPairingRevision: expectedPairingRevision,
                expectedOwnerPairingID: app.ownerPairingID
            ) == false else { return }
            guard rollbackContextIsCurrent(
                appID: app.id,
                operationRevision: operationRevision,
                ownerPairingID: app.ownerPairingID,
                expectedMac: expectedMac,
                expectedPairingRevision: expectedPairingRevision
            ) else { return }
            if let index = managedApps.firstIndex(where: { $0.id == app.id }) {
                managedApps[index] = app
            } else {
                managedApps.append(app)
            }
            sortAndSaveManagedApps()
            showLibraryAction("Could not update your Mac. The app was restored here.", kind: .error)
        }
    }

    static func preferredConnectionBaseURL(paired: URL?, recent: URL?) -> URL? {
        paired ?? recent
    }

    func deleteManagedApp(_ app: ManagedApp) {
        let expectedMac = pairedMac
        let expectedPairingRevision = pairingRevision
        guard app.ownerPairingID == nil || app.ownerPairingID == expectedMac?.id else {
            showLibraryAction(
                "This app belongs to a different Mac. Refresh the library before deleting it.",
                kind: .error
            )
            return
        }
        managedAppsRevision &+= 1
        let operationRevision = nextManagedAppOperationRevision(app.id)
        managedAppMutationsInFlight[app.id] = operationRevision
        managedApps.removeAll { $0.id == app.id }
        if selectedManagedAppID == app.id {
            selectedManagedAppID = nil
        }
        saveManagedApps()
        dismissLibraryActionMessage()
        Task {
            defer { finishManagedAppMutation(app.id, revision: operationRevision) }
            guard await syncDeleteToMac(
                appID: app.id,
                expectedMac: expectedMac,
                expectedPairingRevision: expectedPairingRevision,
                expectedOwnerPairingID: app.ownerPairingID
            ) == false else { return }
            guard rollbackContextIsCurrent(
                appID: app.id,
                operationRevision: operationRevision,
                ownerPairingID: app.ownerPairingID,
                expectedMac: expectedMac,
                expectedPairingRevision: expectedPairingRevision
            ) else { return }
            if !managedApps.contains(where: { $0.id == app.id }) {
                managedApps.append(app)
                sortAndSaveManagedApps()
            }
            showLibraryAction("Could not delete this history from your Mac. It was restored here.", kind: .error)
        }
    }

    func dismissLibraryActionMessage() {
        libraryActionDismissTask?.cancel()
        libraryActionDismissTask = nil
        libraryActionNotice = nil
    }

    private func showLibraryAction(
        _ message: String,
        kind: LibraryActionNotice.Kind,
        dismissAfter seconds: UInt64? = nil,
        supportIssue: SupportIssue? = nil
    ) {
        libraryActionDismissTask?.cancel()
        libraryActionNotice = LibraryActionNotice(message: message, kind: kind, supportIssue: supportIssue)
        guard kind != .error, let seconds else {
            libraryActionDismissTask = nil
            return
        }
        libraryActionDismissTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.libraryActionNotice = nil
            self?.libraryActionDismissTask = nil
        }
    }

    private func loadRecentSessions() {
        guard let data = UserDefaults.standard.data(forKey: recentSessionsKey),
              let decoded = try? jsonDecoder.decode([RecentSession].self, from: data) else {
            recentSessions = []
            return
        }
        var seenLegacyProjects = Set<String>()
        recentSessions = decoded
            .sorted { $0.lastOpened > $1.lastOpened }
            .filter { recent in
                guard recent.recentProjectID == nil else { return true }
                let legacyKey = "\(recent.baseURLString)\u{0}\(recent.displayName)"
                return seenLegacyProjects.insert(legacyKey).inserted
            }
        saveRecentSessions()
    }

    private func saveRecentSessions() {
        guard let data = try? jsonEncoder.encode(recentSessions) else { return }
        UserDefaults.standard.set(data, forKey: recentSessionsKey)
    }

    private func loadManagedApps() {
        if let data = UserDefaults.standard.data(forKey: managedAppsKey),
           let decoded = try? jsonDecoder.decode([ManagedApp].self, from: data) {
            managedApps = decoded.sorted { $0.lastOpened > $1.lastOpened }
            return
        }

        guard let legacyData = UserDefaults.standard.data(forKey: recentDeviceBuildsKey),
              let legacyBuilds = try? jsonDecoder.decode([RecentDeviceBuild].self, from: legacyData) else {
            managedApps = []
            return
        }
        for legacy in legacyBuilds {
            upsertManagedBuild(ManagedBuild(legacy: legacy))
        }
        UserDefaults.standard.removeObject(forKey: recentDeviceBuildsKey)
    }

    private func upsertRecentSession(_ recent: RecentSession) {
        var next = recentSessions.filter { existing in
            if existing.id == recent.id { return false }
            if let identity = recent.recentProjectID,
               existing.recentProjectID == identity {
                return false
            }

            // Remove duplicate records created by older app versions once the
            // helper supplies the stable identity for this project.
            if existing.recentProjectID == nil,
               existing.baseURLString == recent.baseURLString,
               existing.displayName == recent.displayName {
                return false
            }
            return true
        }
        next.insert(recent, at: 0)
        recentSessions = Array(next.prefix(8))
        saveRecentSessions()
    }

    private func upsertManagedBuild(_ build: ManagedBuild) {
        managedApps.removeAll { app in
            app.id.hasPrefix("pending:") && app.builds.contains(where: { $0.id == build.id })
        }
        if let index = managedApps.firstIndex(where: { $0.id == build.appID }) {
            let alreadyOwnedBuild = managedApps[index].builds.contains { $0.id == build.id }
            var updated = managedApps[index].upserting(build)
            if managedApps[index].ownerPairingID != nil && !alreadyOwnedBuild {
                // A link from an unknown Mac must not inherit authority to mutate
                // a same-identity app on the currently paired Mac.
                updated.ownerPairingID = nil
            }
            managedApps[index] = updated
        } else {
            managedApps.append(ManagedApp(build: build))
        }
        sortAndSaveManagedApps()
    }

    private func updateManagedBuild(_ id: String, transform: (ManagedBuild) -> ManagedBuild) {
        for appIndex in managedApps.indices {
            guard let buildIndex = managedApps[appIndex].builds.firstIndex(where: { $0.id == id }) else { continue }
            managedApps[appIndex].builds[buildIndex] = transform(managedApps[appIndex].builds[buildIndex])
            sortAndSaveManagedApps()
            return
        }
    }

    private func touchManagedApp(_ id: String) {
        guard let index = managedApps.firstIndex(where: { $0.id == id }) else { return }
        managedApps[index].lastOpened = Date()
        sortAndSaveManagedApps()
    }

    private func sortAndSaveManagedApps() {
        managedApps.sort { $0.lastOpened > $1.lastOpened }
        saveManagedApps()
    }

    private func saveManagedApps() {
        guard let data = try? jsonEncoder.encode(managedApps) else { return }
        UserDefaults.standard.set(data, forKey: managedAppsKey)
    }

    private func syncManagedAppsFromMac(expectedMac: PairedMac? = nil, pairingRevision expectedPairingRevision: UInt64? = nil) async {
        guard let mac = expectedMac ?? pairedMac, managedAppMutationsInFlight.isEmpty else { return }
        let syncRevision = managedAppsRevision
        let pairingSnapshot = expectedPairingRevision ?? pairingRevision
        do {
            var request = URLRequest(url: mac.appsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
            request.setValue(mac.inventoryDeviceSelector, forHTTPHeaderField: "X-Swift-Sim-Inventory-Device")
            let (data, response) = try await transportSession.data(for: request)
            guard !Task.isCancelled, managedAppMutationsInFlight.isEmpty, Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: mac,
                currentRevision: pairingRevision,
                expectedRevision: pairingSnapshot
            ), managedAppsRevision == syncRevision else { return }
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return }
            if let last = lastSyncedAppsSignature,
               last.macID == mac.id,
               last.selector == mac.inventoryDeviceSelector,
               last.revision == syncRevision,
               last.data == data {
                return
            }
            let remote = try jsonDecoder.decode(RemoteAppList.self, from: data)
            let previousApps = managedApps
            let previousBuildsByAppID = Dictionary(
                previousApps.map { app in
                    (app.id, Dictionary(app.builds.map { ($0.id, $0.lastOpened) }, uniquingKeysWith: { first, _ in first }))
                },
                uniquingKeysWith: { first, _ in first }
            )
            let remoteIDs = Set(remote.apps.map(\.id))
            let existingRemoteIDs = Set(previousApps
                .filter { $0.ownerPairingID == mac.id }
                .map(\.id))
            invalidateManagedAppOperations(existingRemoteIDs.union(remoteIDs))
            var nextApps = previousApps
            nextApps.removeAll { app in
                Self.managedAppShouldBeRemovedDuringSync(
                    appID: app.id,
                    ownerPairingID: app.ownerPairingID,
                    syncingMacID: mac.id,
                    remoteIDs: remoteIDs
                )
            }
            for app in remote.apps {
                let previousBuildOpened = previousBuildsByAppID[app.id]
                let builds = app.builds.compactMap { status -> ManagedBuild? in
                    guard let session = Self.pairedDeviceBuildSession(from: status, mac: mac) else { return nil }
                    let lastOpened = previousBuildOpened?[status.id]
                    return ManagedBuild(session: session, status: status, lastOpened: lastOpened ?? Self.parseDate(status.createdAt))
                }
                guard let latest = builds.first else { continue }
                var managed = ManagedApp(build: latest)
                managed.detectedBuild = app.detectedBuild
                managed.installedApp = mac.inventoryDeviceSelector == nil ? nil : app.installedApp
                managed.ownerPairingID = mac.id
                managed.displayName = app.name
                managed.bundleIdentifier = app.bundleIdentifier
                managed.builds = builds.sorted { $0.createdAt > $1.createdAt }
                managed.archivedAt = Self.parseDate(app.archivedAt)
                managed.lastOpened = managed.builds.first?.lastOpened ?? Date()
                if let index = nextApps.firstIndex(where: { $0.id == managed.id }) {
                    let existing = nextApps[index]
                    let remoteBuildIDs = Set(managed.builds.map(\.id))
                    let preservedForeignBuilds = existing.builds.filter { build in
                        Self.managedBuildShouldBePreservedDuringSync(
                            buildID: build.id,
                            buildBaseURLString: build.baseURLString,
                            remoteIDs: remoteBuildIDs,
                            syncingBaseURLString: mac.baseURLString
                        )
                    }
                    managed.lastOpened = max(existing.lastOpened, managed.lastOpened)
                    if !preservedForeignBuilds.isEmpty {
                        var buildsByID = Dictionary(
                            uniqueKeysWithValues: managed.builds.map { ($0.id, $0) }
                        )
                        for build in preservedForeignBuilds where buildsByID[build.id] == nil {
                            buildsByID[build.id] = build
                        }
                        managed.builds = buildsByID.values.sorted { $0.createdAt > $1.createdAt }
                        // A same-identity library entry containing history from
                        // more than one source remains local-only. No single Mac
                        // may gain archive/delete/build authority over the mix.
                        managed.ownerPairingID = nil
                        managed.archivedAt = existing.archivedAt
                    }
                    nextApps[index] = managed
                } else {
                    nextApps.append(managed)
                }
            }
            if nextApps != previousApps {
                managedAppsRevision &+= 1
                managedApps = nextApps
                sortAndSaveManagedApps()
            }
            lastSyncedAppsSignature = (mac.id, mac.inventoryDeviceSelector, managedAppsRevision, data)
        } catch {
            // Link-ingested history remains available when optional Mac sync is offline.
        }
    }

    private func syncArchiveToMac(
        appID: String,
        archived: Bool,
        expectedMac: PairedMac?,
        expectedPairingRevision: UInt64,
        expectedOwnerPairingID: String?
    ) async -> Bool {
        guard !appID.hasPrefix("local:"), !appID.hasPrefix("pending:") else { return true }
        guard let expectedOwnerPairingID else { return true }
        guard let expectedMac, expectedMac.id == expectedOwnerPairingID,
              Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: expectedMac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
              ) else { return false }
        var request = URLRequest(url: expectedMac.appArchiveURL(appID))
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? jsonEncoder.encode(["archived": archived])
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: expectedMac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
              ) else { return false }
        return (response as? HTTPURLResponse)?.statusCode == 200
    }

    private func syncDeleteToMac(
        appID: String,
        expectedMac: PairedMac?,
        expectedPairingRevision: UInt64,
        expectedOwnerPairingID: String?
    ) async -> Bool {
        guard !appID.hasPrefix("local:"), !appID.hasPrefix("pending:") else { return true }
        guard let expectedOwnerPairingID else { return true }
        guard let expectedMac, expectedMac.id == expectedOwnerPairingID,
              Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: expectedMac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
              ) else { return false }
        var request = URLRequest(url: expectedMac.appURL(appID))
        request.httpMethod = "DELETE"
        request.timeoutInterval = 10
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              Self.pairingResponseIsCurrent(
                current: pairedMac,
                expected: expectedMac,
                currentRevision: pairingRevision,
                expectedRevision: expectedPairingRevision
              ) else { return false }
        let status = (response as? HTTPURLResponse)?.statusCode
        return status == 200 || status == 404
    }


    private func nextManagedAppOperationRevision(_ appID: String) -> UInt64 {
        let next = (managedAppOperationRevisions[appID] ?? 0) &+ 1
        managedAppOperationRevisions[appID] = next
        return next
    }

    private func finishManagedAppMutation(_ appID: String, revision: UInt64) {
        if managedAppMutationsInFlight[appID] == revision {
            managedAppMutationsInFlight[appID] = nil
        }
    }

    static func appOperationIsCurrent(currentRevision: UInt64?, expectedRevision: UInt64) -> Bool {
        currentRevision == expectedRevision
    }

    private func rollbackContextIsCurrent(
        appID: String,
        operationRevision: UInt64,
        ownerPairingID: String?,
        expectedMac: PairedMac?,
        expectedPairingRevision: UInt64
    ) -> Bool {
        guard Self.appOperationIsCurrent(
            currentRevision: managedAppOperationRevisions[appID],
            expectedRevision: operationRevision
        ) else { return false }
        guard let ownerPairingID else { return true }
        guard let expectedMac, expectedMac.id == ownerPairingID else { return false }
        return Self.pairingResponseIsCurrent(
            current: pairedMac,
            expected: expectedMac,
            currentRevision: pairingRevision,
            expectedRevision: expectedPairingRevision
        )
    }

    private func invalidateRemoteManagedAppsForPairingChange() {
        let remoteIDs = Set(managedApps.compactMap { $0.ownerPairingID == nil ? nil : $0.id })
        invalidateManagedAppOperations(remoteIDs)
        managedApps.removeAll { $0.ownerPairingID != nil }
        if let selectedManagedAppID, remoteIDs.contains(selectedManagedAppID) {
            self.selectedManagedAppID = nil
        }
        managedAppsRevision &+= 1
        saveManagedApps()
    }

    private func invalidateManagedAppOperations(_ ids: Set<String>) {
        for id in ids {
            managedAppOperationRevisions[id] = (managedAppOperationRevisions[id] ?? 0) &+ 1
        }
    }

    static func deviceBuildResponseIsCurrent(
        current: DeviceBuildSession?,
        expected: DeviceBuildSession,
        currentRevision: UInt64,
        expectedRevision: UInt64
    ) -> Bool {
        // round4-final-fencing
        currentRevision == expectedRevision && current == expected
    }

    nonisolated static func isRunningAppBuild(bundleIdentifier: String, version: String, build: String,
        runningBundleIdentifier: String? = Bundle.main.bundleIdentifier,
        runningVersion: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
        runningBuild: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) -> Bool {
        !bundleIdentifier.isEmpty && !version.isEmpty && !build.isEmpty
            && bundleIdentifier == runningBundleIdentifier && version == runningVersion && build == runningBuild
    }

    static func resolvedInstallationState(status: DeviceBuildStatus?, cached: ManagedBuild?,
        runningBundleIdentifier: String? = Bundle.main.bundleIdentifier,
        runningVersion: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
        runningBuild: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) -> InstallationState {
        let matchesSelf: (String, String, String) -> Bool = { identifier, version, build in
            isRunningAppBuild(bundleIdentifier: identifier, version: version, build: build,
                runningBundleIdentifier: runningBundleIdentifier, runningVersion: runningVersion, runningBuild: runningBuild)
        }
        if let status, matchesSelf(status.app.bundleIdentifier, status.app.version, status.app.build) { return .verified }
        if let cached, (status == nil || (cached.id == status?.id && cached.bundleIdentifier == status?.app.bundleIdentifier
            && cached.version == status?.app.version && cached.buildNumber == status?.app.build)),
           matchesSelf(cached.bundleIdentifier, cached.version, cached.buildNumber) { return .verified }
        let remote = InstallationState(serverValue: status?.installation?.state)
        guard let cached, (status == nil || (cached.id == status?.id && cached.bundleIdentifier == status?.app.bundleIdentifier
            && cached.version == status?.app.version && cached.buildNumber == status?.app.build)) else { return remote }
        let local = InstallationState(serverValue: cached.installationState)
        let remoteDate = SwiftSimISO8601.date(from: status?.installation?.updatedAt)
            ?? SwiftSimISO8601.date(from: status?.installation?.lastSeenAt
                ?? status?.installation?.launchConfirmedAt ?? status?.installation?.verifiedAt)
        let localDate = cached.installationUpdatedAt ?? cached.lastSeenAt ?? cached.launchConfirmedAt ?? cached.verifiedAt
        if let localDate, let remoteDate, localDate > remoteDate,
           local.isInstalled || [.differentVersion, .notInstalled].contains(local) { return local }
        if remote.isInstalled { return remote }
        if local.isInstalled {
            if status == nil || [.unknown, .requested].contains(remote) { return local }
            if localDate != nil && remoteDate == nil { return local }
        }
        return status == nil ? local : remote
    }

    private static func parseDate(_ value: String) -> Date? {
        SwiftSimISO8601.date(from: value)
    }

    private func loadPairedMac() {
        guard let data = UserDefaults.standard.data(forKey: pairedMacKey),
              let decoded = try? jsonDecoder.decode(PairedMac.self, from: data) else {
            pairedMac = nil
            helperStatus = .notPaired
            return
        }
        pairedMac = decoded
        helperStatus = .checking
    }

    @discardableResult
    private func savePairedMac() -> Bool {
        guard let pairedMac,
              let data = try? jsonEncoder.encode(pairedMac) else { return false }
        UserDefaults.standard.set(data, forKey: pairedMacKey)
        return UserDefaults.standard.data(forKey: pairedMacKey) == data
    }
}

enum HelperConnectionStatus: Equatable {
    case notPaired
    case checking
    case online
    case offline
    case pairingExpired

    var title: String {
        switch self {
        case .notPaired: "No Mac connected"
        case .checking: "Connecting to Mac"
        case .online: "Mac connected"
        case .offline: "Mac is offline"
        case .pairingExpired: "Pairing expired"
        }
    }

    var detail: String {
        switch self {
        case .notPaired: "Installs work without a Mac connection"
        case .checking: "Checking your private Mac connection"
        case .online: "Builds and app updates sync with your Mac"
        case .offline: "Installs still work and status updates when it reconnects"
        case .pairingExpired: "Your iPhone reached the Mac, but it needs a fresh pairing link"
        }
    }
}

struct ConnectionCheck: Equatable {
    enum State: Equatable {
        case notConfigured
        case checking
        case ready
        case issue
    }

    let state: State
    let detail: String

    static func notConfigured(_ detail: String) -> Self {
        Self(state: .notConfigured, detail: detail)
    }

    static func checking(_ detail: String) -> Self {
        Self(state: .checking, detail: detail)
    }

    static func ready(_ detail: String) -> Self {
        Self(state: .ready, detail: detail)
    }

    static func issue(_ detail: String) -> Self {
        Self(state: .issue, detail: detail)
    }
}

struct PairedMac: Identifiable, Codable, Equatable {
    let id: String
    let token: String
    let baseURLString: String
    let displayName: String
    let pairedAt: Date
    let lastSeenAt: Date?
    var inventoryDeviceSelector: String? = nil

    var baseURL: URL {
        URL(string: baseURLString)!
    }

    var hostDisplayName: String {
        URL(string: baseURLString)?.host ?? baseURLString
    }

    var statusURL: URL {
        baseURL.appending(path: "api/pairing/status").appending(queryItems: [.init(name: "token", value: token)])
    }

    var appsURL: URL {
        baseURL.appending(path: "api/apps").appending(queryItems: [
            .init(name: "token", value: token),
            .init(name: "archived", value: "true"),
        ])
    }

    func appURL(_ id: String) -> URL {
        baseURL.appending(path: "api/apps/\(id)").appending(queryItems: [.init(name: "token", value: token)])
    }

    func appArchiveURL(_ id: String) -> URL {
        baseURL.appending(path: "api/apps/\(id)/archive").appending(queryItems: [.init(name: "token", value: token)])
    }

    func appBuildCurrentSourceURL(_ id: String) -> URL {
        baseURL.appending(path: "api/apps/\(id)/build-current-source").appending(queryItems: [.init(name: "token", value: token)])
    }

    func buildStatusURL(_ id: String) -> URL {
        buildURL(id)
    }

    private func buildURL(_ id: String, action: String? = nil) -> URL {
        var url = baseURL.appending(path: "api/device-builds/\(id)")
        if let action { url = url.appending(path: action) }
        return url.appending(queryItems: [.init(name: "token", value: token)])
    }

    func buildRenewURL(_ id: String) -> URL {
        baseURL.appending(path: "api/device-builds/\(id)/renew").appending(queryItems: [.init(name: "token", value: token)])
    }

    init(token: String, baseURL: URL, displayName: String = "Paired Mac") {
        self.id = baseURL.absoluteString
        self.token = token
        self.baseURLString = baseURL.absoluteString
        self.displayName = displayName
        self.pairedAt = Date()
        self.lastSeenAt = nil
    }

    init?(url: URL) {
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let token = components?.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
        guard !token.isEmpty else { return nil }

        if url.scheme == "swift-sim" {
            guard url.host == "pair" else { return nil }
            let base = components?.queryItems?.first(where: { $0.name == "base" })?.value ?? ""
            let name = components?.queryItems?.first(where: { $0.name == "name" })?.value ?? "Paired Mac"
            guard let baseURL = URL(string: base) else { return nil }
            self.init(token: token, baseURL: baseURL, displayName: name)
            return
        }

        guard url.scheme == "https" || url.scheme == "http",
              url.path == "/pair" else { return nil }
        var baseComponents = URLComponents()
        baseComponents.scheme = url.scheme
        baseComponents.host = url.host
        baseComponents.port = url.port
        guard let baseURL = baseComponents.url else { return nil }
        self.init(token: token, baseURL: baseURL)
    }

    func updated(name: String) -> PairedMac {
        var updated = PairedMac(
            id: id,
            token: token,
            baseURLString: baseURLString,
            displayName: name.isEmpty ? displayName : name,
            pairedAt: pairedAt,
            lastSeenAt: Date()
        )
        updated.inventoryDeviceSelector = inventoryDeviceSelector
        return updated
    }

    private init(id: String, token: String, baseURLString: String, displayName: String, pairedAt: Date, lastSeenAt: Date?) {
        self.id = id
        self.token = token
        self.baseURLString = baseURLString
        self.displayName = displayName
        self.pairedAt = pairedAt
        self.lastSeenAt = lastSeenAt
    }
}

struct InventoryDeviceLink {
    let baseURL: URL
    let selector: String

    init?(url: URL) {
        guard url.scheme == "swift-sim", url.host == "inventory-device", url.path.isEmpty,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              items.count == 2,
              let base = items.first(where: { $0.name == "base" })?.value,
              let origin = URLComponents(string: base), origin.scheme == "https",
              origin.host != nil, origin.user == nil, origin.password == nil,
              origin.path.isEmpty, origin.query == nil, origin.fragment == nil,
              let baseURL = origin.url,
              let selector = items.first(where: { $0.name == "device" })?.value,
              selector.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return nil }
        self.baseURL = baseURL
        self.selector = selector
    }

    func matches(_ mac: PairedMac) -> Bool {
        baseURL.absoluteString == mac.baseURLString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }
}

struct SimulatorSession: Identifiable, Equatable {
    let id: String
    let token: String
    let baseURL: URL

    init(id: String, token: String, baseURL: URL) {
        self.id = id
        self.token = token
        self.baseURL = baseURL
    }

    var fallbackWebURL: URL {
        baseURL.appending(path: "s/\(id)").appending(queryItems: [.init(name: "token", value: token)])
    }

    var streamURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/stream").appending(queryItems: [.init(name: "token", value: token)])
    }

    var frameMaskURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/frame-mask").appending(queryItems: [.init(name: "token", value: token)])
    }

    var statusURL: URL {
        baseURL.appending(path: "api/sessions/\(id)").appending(queryItems: [.init(name: "token", value: token)])
    }

    var logsURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/logs").appending(queryItems: [.init(name: "token", value: token)])
    }

    func controlURL(_ control: String) -> URL {
        baseURL.appending(path: "api/sessions/\(id)/control/\(control)").appending(queryItems: [.init(name: "token", value: token)])
    }

    var typeURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/type").appending(queryItems: [.init(name: "token", value: token)])
    }

    var keyURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/key").appending(queryItems: [.init(name: "token", value: token)])
    }

    var tapURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/tap").appending(queryItems: [.init(name: "token", value: token)])
    }

    var gestureURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/gesture").appending(queryItems: [.init(name: "token", value: token)])
    }

    var multiTouchURL: URL {
        baseURL.appending(path: "api/sessions/\(id)/multitouch").appending(queryItems: [.init(name: "token", value: token)])
    }

    init?(url: URL) {
        if url.scheme == "swift-sim" {
            guard url.host == "session" else { return nil }
            let id = url.pathComponents.dropFirst().first ?? ""
            let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let token = components?.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
            let base = components?.queryItems?.first(where: { $0.name == "base" })?.value ?? ""
            guard !id.isEmpty, !token.isEmpty, let baseURL = URL(string: base) else { return nil }
            self.id = id
            self.token = token
            self.baseURL = baseURL
            return
        }

        guard url.scheme == "https" || url.scheme == "http" else { return nil }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let token = components?.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
        let parts = url.pathComponents
        guard parts.count >= 3, parts[1] == "s", !token.isEmpty else { return nil }
        self.id = parts[2]
        self.token = token
        var baseComponents = URLComponents()
        baseComponents.scheme = url.scheme
        baseComponents.host = url.host
        baseComponents.port = url.port
        guard let baseURL = baseComponents.url else { return nil }
        self.baseURL = baseURL
    }
}

struct DeviceBuildSession: Identifiable, Equatable {
    let id: String
    let token: String
    let baseURL: URL

    var statusURL: URL {
        baseURL.appending(path: "api/device-builds/\(id)").appending(queryItems: [.init(name: "token", value: token)])
    }

    var logsURL: URL {
        baseURL.appending(path: "api/device-builds/\(id)/logs").appending(queryItems: [.init(name: "token", value: token)])
    }

    var installRequestURL: URL {
        baseURL.appending(path: "api/device-builds/\(id)/install-request").appending(queryItems: [.init(name: "token", value: token)])
    }

    var installPageURL: URL {
        baseURL.appending(path: "d/\(id)").appending(queryItems: [.init(name: "token", value: token)])
    }

    var manifestURL: URL {
        baseURL.appending(path: "api/device-builds/\(id)/artifact/manifest").appending(queryItems: [.init(name: "token", value: token)])
    }

    var installURL: URL? {
        let escapedManifest = manifestURL.absoluteString.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? manifestURL.absoluteString
        return URL(string: "itms-services://?action=download-manifest&url=\(escapedManifest)")
    }

    init(id: String, token: String, baseURL: URL) {
        self.id = id
        self.token = token
        self.baseURL = baseURL
    }

    init?(url: URL) {
        if url.scheme == "swift-sim" {
            guard url.host == "device-build" else { return nil }
            let id = url.pathComponents.dropFirst().first ?? ""
            let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let token = components?.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
            let base = components?.queryItems?.first(where: { $0.name == "base" })?.value ?? ""
            guard !id.isEmpty, !token.isEmpty, let baseURL = URL(string: base) else { return nil }
            self.id = id
            self.token = token
            self.baseURL = baseURL
            return
        }

        guard url.scheme == "https" || url.scheme == "http" else { return nil }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let token = components?.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
        let parts = url.pathComponents
        guard parts.count >= 3, parts[1] == "d", !token.isEmpty else { return nil }
        self.id = parts[2]
        self.token = token
        var baseComponents = URLComponents()
        baseComponents.scheme = url.scheme
        baseComponents.host = url.host
        baseComponents.port = url.port
        guard let baseURL = baseComponents.url else { return nil }
        self.baseURL = baseURL
    }
}

struct SimulatorGestureEvent: Encodable {
    let type: String
    let x: Double
    let y: Double
    var scale: Double?
    var velocity: Double?
}

struct RecentDeviceBuild: Identifiable, Codable, Equatable {
    let id: String
    let token: String
    let baseURLString: String
    let displayName: String
    let bundleIdentifier: String
    let state: String
    let lastOpened: Date

    var session: DeviceBuildSession {
        DeviceBuildSession(id: id, token: token, baseURL: URL(string: baseURLString)!)
    }

    var hostDisplayName: String {
        URL(string: baseURLString)?.host ?? baseURLString
    }

    init(session: DeviceBuildSession, displayName: String?, bundleIdentifier: String?, state: String = "queued") {
        self.id = session.id
        self.token = session.token
        self.baseURLString = session.baseURL.absoluteString
        self.displayName = displayName ?? "Build \(session.id.prefix(6))"
        self.bundleIdentifier = bundleIdentifier ?? ""
        self.state = state
        self.lastOpened = Date()
    }

    private init(id: String, token: String, baseURLString: String, displayName: String, bundleIdentifier: String, state: String, lastOpened: Date) {
        self.id = id
        self.token = token
        self.baseURLString = baseURLString
        self.displayName = displayName
        self.bundleIdentifier = bundleIdentifier
        self.state = state
        self.lastOpened = lastOpened
    }

    func touch() -> RecentDeviceBuild {
        RecentDeviceBuild(
            id: id,
            token: token,
            baseURLString: baseURLString,
            displayName: displayName,
            bundleIdentifier: bundleIdentifier,
            state: state,
            lastOpened: Date()
        )
    }
}

struct ManagedApp: Identifiable, Codable, Equatable {
    let id: String
    var displayName: String
    var bundleIdentifier: String
    var teamID: String
    var ownerPairingID: String?
    var builds: [ManagedBuild]
    var archivedAt: Date?
    var lastOpened: Date
    var detectedBuild: DetectedDebugBuild?
    var installedApp: InstalledAppObservation?

    var recentInstalledApp: InstalledAppObservation? {
        guard ownerPairingID != nil, let installedApp, installedApp.isFresh(at: Date()) else { return nil }
        return installedApp
    }

    func installationStatus(for build: ManagedBuild) -> InstallationState {
        recentInstalledApp?.installationStatus(version: build.version, build: build.buildNumber, saved: build.installationStatus)
            ?? build.installationStatus
    }

    var recentDetectedBuild: DetectedDebugBuild? {
        guard let detectedBuild, detectedBuild.kind == "untracked-debug", let date = SwiftSimISO8601.date(from: detectedBuild.observedAt),
              Date().timeIntervalSince(date) >= 0, Date().timeIntervalSince(date) <= 30 else { return nil }
        return detectedBuild
    }

    var latestBuild: ManagedBuild? {
        builds.sorted { $0.createdAt > $1.createdAt }.first
    }

    var isArchived: Bool {
        archivedAt != nil
    }

    var initials: String {
        let letters = displayName.split(separator: " ").prefix(2).compactMap(\.first)
        let value = String(letters).uppercased()
        return value.isEmpty ? "APP" : value
    }

    init(build: ManagedBuild) {
        id = build.appID
        displayName = build.displayName
        bundleIdentifier = build.bundleIdentifier
        teamID = build.teamID
        ownerPairingID = nil
        builds = [build]
        archivedAt = nil
        lastOpened = build.lastOpened
    }

    func upserting(_ build: ManagedBuild) -> ManagedApp {
        var copy = self
        copy.displayName = build.displayName
        copy.bundleIdentifier = build.bundleIdentifier
        copy.teamID = build.teamID
        copy.lastOpened = Date()
        copy.builds.removeAll { $0.id == build.id }
        copy.builds.append(build)
        copy.builds.sort { $0.createdAt > $1.createdAt }
        return copy
    }

    func settingArchived(_ archived: Bool) -> ManagedApp {
        var copy = self
        copy.archivedAt = archived ? Date() : nil
        copy.lastOpened = Date()
        return copy
    }
}

struct ManagedBuild: Identifiable, Codable, Equatable {
    var origin: String?
    var deliveryMode: String? = nil
    let id: String
    let token: String
    let baseURLString: String
    let appID: String
    let displayName: String
    let bundleIdentifier: String
    let teamID: String
    let version: String
    let buildNumber: String
    let state: String
    let createdAt: Date
    let expiresAt: Date?
    let installationState: String
    let installRequestedAt: Date?
    let verifiedAt: Date?
    let verifiedDevices: [VerifiedDevice]
    let installationSource: String?
    let installationUpdatedAt: Date?
    let iconDigest: String?
    let configuration: String?
    let launchConfirmedAt: Date?
    let lastSeenAt: Date?
    let lastOpened: Date

    var session: DeviceBuildSession {
        DeviceBuildSession(id: id, token: token, baseURL: URL(string: baseURLString)!)
    }

    var isLinkActive: Bool {
        guard let expiresAt else { return false }
        return expiresAt > Date()
    }

    var isPreparingManagedLink: Bool {
        state == "ready" && deliveryMode == "managed-tunnel" && expiresAt == nil
    }

    var installationStatus: InstallationState {
        if SessionStore.isRunningAppBuild(bundleIdentifier: bundleIdentifier, version: version, build: buildNumber) { return .verified }
        return InstallationState(serverValue: installationState)
    }

    var isPreparing: Bool {
        !["ready", "failed"].contains(state)
    }

    var libraryStatusText: String { libraryStatusText(installationStatus: installationStatus) }

    func libraryStatusText(installationStatus: InstallationState) -> String {
        if state == "failed" { return "Build failed" }
        if isPreparing { return state == "exporting" ? "Signing build" : "Building" }
        if isPreparingManagedLink && !installationStatus.isInstalled { return "Preparing install link" }
        if origin == "xcode" && !installationStatus.isInstalled { return "Built in Xcode" }
        switch installationStatus {
        case .verified, .launchConfirmed: return "Installed"
        case .requested: return "Install requested"
        case .differentVersion: return "Update available"
        case .notInstalled, .unknown: return isLinkActive ? "Ready to install" : "Install link expired"
        }
    }

    var versionLabel: String {
        let versionText = version.isEmpty ? "Unversioned" : "Version \(version)"
        return buildNumber.isEmpty ? versionText : "\(versionText) • Build \(buildNumber)"
    }

    init(session: DeviceBuildSession, status: DeviceBuildStatus, lastOpened: Date? = nil) {
        id = status.id
        token = session.token
        baseURLString = session.baseURL.absoluteString
        appID = status.app.identity?.isEmpty == false
            ? status.app.identity!
            : ManagedBuild.localAppID(bundleIdentifier: status.app.bundleIdentifier, teamID: status.app.teamID, buildID: status.id)
        displayName = status.app.name.isEmpty ? "iPhone App" : status.app.name
        bundleIdentifier = status.app.bundleIdentifier
        teamID = status.app.teamID
        version = status.app.version
        buildNumber = status.app.build
        state = status.state
        createdAt = Self.parse(status.createdAt) ?? Date()
        expiresAt = Self.parse(status.expiresAt)
        deliveryMode = status.delivery?.mode
        installationState = status.installation?.state ?? "unknown"
        installRequestedAt = Self.parse(status.installation?.requestedAt)
        verifiedAt = Self.parse(status.installation?.verifiedAt)
        origin = status.origin
        verifiedDevices = status.installation?.devices ?? []
        installationSource = status.installation?.source
        configuration = status.configuration
        iconDigest = status.app.iconDigest
        installationUpdatedAt = Self.parse(status.installation?.updatedAt)
        launchConfirmedAt = Self.parse(status.installation?.launchConfirmedAt)
        lastSeenAt = Self.parse(status.installation?.lastSeenAt)
        self.lastOpened = lastOpened ?? Date()
    }

    init(pending session: DeviceBuildSession) {
        id = session.id
        token = session.token
        baseURLString = session.baseURL.absoluteString
        appID = "pending:\(session.id)"
        displayName = "Incoming Build"
        bundleIdentifier = ""
        teamID = ""
        version = ""
        buildNumber = ""
        state = "loading"
        createdAt = Date()
        expiresAt = nil
        installationState = "unknown"
        installRequestedAt = nil
        verifiedAt = nil
        verifiedDevices = []
        installationSource = nil
        configuration = nil
        iconDigest = nil
        installationUpdatedAt = nil
        launchConfirmedAt = nil
        lastSeenAt = nil
        lastOpened = Date()
    }

    init(legacy: RecentDeviceBuild) {
        id = legacy.id
        token = legacy.token
        baseURLString = legacy.baseURLString
        appID = Self.localAppID(bundleIdentifier: legacy.bundleIdentifier, teamID: "", buildID: legacy.id)
        displayName = legacy.displayName
        bundleIdentifier = legacy.bundleIdentifier
        teamID = ""
        version = ""
        buildNumber = ""
        state = legacy.state
        createdAt = legacy.lastOpened
        expiresAt = nil
        installationState = "unknown"
        installRequestedAt = nil
        verifiedAt = nil
        verifiedDevices = []
        installationSource = nil
        configuration = nil
        iconDigest = nil
        installationUpdatedAt = nil
        launchConfirmedAt = nil
        lastSeenAt = nil
        lastOpened = legacy.lastOpened
    }

    func markingInstallRequested() -> ManagedBuild {
        ManagedBuild(
            id: id,
            token: token,
            baseURLString: baseURLString,
            appID: appID,
            displayName: displayName,
            bundleIdentifier: bundleIdentifier,
            teamID: teamID,
            version: version,
            buildNumber: buildNumber,
            state: state,
            createdAt: createdAt,
            expiresAt: expiresAt,
            installationState: ["verified", "launch-confirmed"].contains(installationState) ? installationState : "requested",
            installRequestedAt: Date(),
            verifiedAt: verifiedAt,
            verifiedDevices: verifiedDevices,
            lastOpened: Date(),
            installationSource: installationSource,
            installationUpdatedAt: installationUpdatedAt,
            iconDigest: iconDigest,
            configuration: configuration,
            launchConfirmedAt: launchConfirmedAt,
            lastSeenAt: lastSeenAt,
            origin: origin,
            deliveryMode: deliveryMode
        )
    }

    private init(
        id: String,
        token: String,
        baseURLString: String,
        appID: String,
        displayName: String,
        bundleIdentifier: String,
        teamID: String,
        version: String,
        buildNumber: String,
        state: String,
        createdAt: Date,
        expiresAt: Date?,
        installationState: String,
        installRequestedAt: Date?,
        verifiedAt: Date?,
        verifiedDevices: [VerifiedDevice],
        lastOpened: Date,
        installationSource: String? = nil,
        installationUpdatedAt: Date? = nil,
        iconDigest: String? = nil,
        configuration: String? = nil,
        launchConfirmedAt: Date? = nil,
        lastSeenAt: Date? = nil,
        origin: String? = nil,
        deliveryMode: String? = nil
    ) {
        self.origin = origin
        self.deliveryMode = deliveryMode
        self.id = id
        self.token = token
        self.baseURLString = baseURLString
        self.appID = appID
        self.displayName = displayName
        self.bundleIdentifier = bundleIdentifier
        self.teamID = teamID
        self.version = version
        self.buildNumber = buildNumber
        self.state = state
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.installationState = installationState
        self.installRequestedAt = installRequestedAt
        self.verifiedAt = verifiedAt
        self.verifiedDevices = verifiedDevices
        self.installationSource = installationSource
        self.installationUpdatedAt = installationUpdatedAt
        self.iconDigest = iconDigest
        self.configuration = configuration
        self.launchConfirmedAt = launchConfirmedAt
        self.lastSeenAt = lastSeenAt
        self.lastOpened = lastOpened
    }

    private static func localAppID(bundleIdentifier: String, teamID: String, buildID: String) -> String {
        guard !bundleIdentifier.isEmpty else { return "pending:\(buildID)" }
        return "local:\(teamID.uppercased()):\(bundleIdentifier.lowercased())"
    }

    private static func parse(_ value: String?) -> Date? {
        SwiftSimISO8601.date(from: value)
    }
}

enum InstallationState: Equatable {
    case unknown
    case requested
    case verified
    case launchConfirmed
    case differentVersion
    case notInstalled

    var isInstalled: Bool { self == .verified || self == .launchConfirmed }

    init(serverValue: String?) {
        switch serverValue {
        case "requested": self = .requested
        case "verified": self = .verified
        case "launch-confirmed": self = .launchConfirmed
        case "different-version": self = .differentVersion
        case "not-installed": self = .notInstalled
        default: self = .unknown
        }
    }
}

struct DeviceBuildStatus: Decodable, Equatable {
    let origin: String?
    let id: String
    let createdAt: String
    let updatedAt: String
    let expiresAt: String
    let state: String
    let configuration: String?
    let liveReload: DeviceBuildLiveReload?
    let app: DeviceBuildApp
    let signing: DeviceBuildSigning
    let delivery: DeviceBuildDelivery?
    let preserveData: Bool
    let installation: DeviceBuildInstallation?
    let links: DeviceBuildLinks?

    var isReady: Bool {
        state == "ready"
    }

    var isPreparingManagedLink: Bool {
        isReady && delivery?.mode == "managed-tunnel" && expiryDate == nil
    }

    var expiryDate: Date? {
        SwiftSimISO8601.date(from: expiresAt)
    }

    func markingInstallRequested() -> DeviceBuildStatus {
        DeviceBuildStatus(
            id: id,
            createdAt: createdAt,
            updatedAt: updatedAt,
            expiresAt: expiresAt,
            state: state,
            configuration: configuration,
            liveReload: liveReload,
            app: app,
            signing: signing,
            delivery: delivery,
            preserveData: preserveData,
            installation: DeviceBuildInstallation(
                state: ["verified", "launch-confirmed"].contains(installation?.state ?? "") ? installation!.state : "requested",
                requestedAt: SwiftSimISO8601.string(from: Date()),
                verifiedAt: installation?.verifiedAt ?? "",
                devices: installation?.devices ?? [],
                source: installation?.source,
                updatedAt: installation?.updatedAt,
                launchConfirmedAt: installation?.launchConfirmedAt,
                lastSeenAt: installation?.lastSeenAt
            ),
            links: links,
            origin: origin
        )
    }

    init(cached build: ManagedBuild) {
        id = build.id
        createdAt = SwiftSimISO8601.string(from: build.createdAt)
        updatedAt = createdAt
        expiresAt = build.expiresAt.map(SwiftSimISO8601.string(from:)) ?? ""
        state = build.state
        configuration = build.configuration
        liveReload = nil
        app = DeviceBuildApp(
            identity: build.appID,
            name: build.displayName,
            bundleIdentifier: build.bundleIdentifier,
            version: build.version,
            build: build.buildNumber,
            teamID: build.teamID,
            iconDigest: build.iconDigest
        )
        origin = build.origin
        signing = DeviceBuildSigning(method: "development", deviceInstallable: build.origin != "xcode", updateSafe: "same-bundle-update", warnings: [])
        delivery = nil
        preserveData = true
        installation = DeviceBuildInstallation(
            state: build.installationState,
            requestedAt: build.installRequestedAt.map(SwiftSimISO8601.string(from:)) ?? "",
            verifiedAt: build.verifiedAt.map(SwiftSimISO8601.string(from:)) ?? "",
            devices: build.verifiedDevices,
            source: build.installationSource,
            updatedAt: build.installationUpdatedAt.map(SwiftSimISO8601.string(from:)),
            launchConfirmedAt: build.launchConfirmedAt.map(SwiftSimISO8601.string(from:)),
            lastSeenAt: build.lastSeenAt.map(SwiftSimISO8601.string(from:))
        )
        links = nil
    }

    private init(
        id: String,
        createdAt: String,
        updatedAt: String,
        expiresAt: String,
        state: String,
        configuration: String?,
        liveReload: DeviceBuildLiveReload?,
        app: DeviceBuildApp,
        signing: DeviceBuildSigning,
        delivery: DeviceBuildDelivery?,
        preserveData: Bool,
        installation: DeviceBuildInstallation?,
        links: DeviceBuildLinks?,
        origin: String? = nil
    ) {
        self.id = id
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.expiresAt = expiresAt
        self.state = state
        self.configuration = configuration
        self.liveReload = liveReload
        self.origin = origin
        self.app = app
        self.signing = signing
        self.delivery = delivery
        self.preserveData = preserveData
        self.installation = installation
        self.links = links
    }
}

struct DeviceBuildLiveReload: Decodable, Equatable {
    let eligible: Bool
    let mode: String
    let engineReady: Bool?
    let compilerReady: Bool?
    let capturedCompilations: Int?
    let error: String?
}

struct DeviceBuildApp: Decodable, Equatable {
    let identity: String?
    let name: String
    let bundleIdentifier: String
    let version: String
    let build: String
    let teamID: String
    let iconDigest: String?
}

struct DeviceBuildSigning: Decodable, Equatable {
    let method: String
    let deviceInstallable: Bool
    let updateSafe: String
    let warnings: [String]
}

struct DeviceBuildDelivery: Decodable, Equatable {
    let mode: String
    let provider: String
    let expiresAt: String
}

struct DeviceBuildInstallation: Decodable, Equatable {
    let state: String
    let requestedAt: String
    let verifiedAt: String
    let devices: [VerifiedDevice]
    let source: String?
    let updatedAt: String?
    let launchConfirmedAt: String?
    let lastSeenAt: String?

    init(state: String, requestedAt: String, verifiedAt: String, devices: [VerifiedDevice], source: String? = nil, updatedAt: String? = nil, launchConfirmedAt: String? = nil, lastSeenAt: String? = nil) {
        self.state = state
        self.requestedAt = requestedAt
        self.verifiedAt = verifiedAt
        self.devices = devices
        self.source = source
        self.updatedAt = updatedAt
        self.launchConfirmedAt = launchConfirmedAt
        self.lastSeenAt = lastSeenAt
    }
}

struct VerifiedDevice: Codable, Equatable {
    let name: String
    let state: String
    let version: String
    let build: String
}

struct DeviceBuildLinks: Decodable, Equatable {
    let universalLink: String
    let customScheme: String
    let installURL: String
}

private struct ServerError: Decodable {
    let error: String
}

private enum SessionStoreRequestError: Error {
    case noReachableSource
    case unexpectedResponse
}

private struct DeviceBuildLogs: Decodable {
    let logs: [String]
}

struct SimulatorMultiTouchEvent: Encodable {
    let type: String
    let x1: Double
    let y1: Double
    let x2: Double
    let y2: Double

    func ending() -> Self {
        Self(type: "end", x1: x1, y1: y1, x2: x2, y2: y2)
    }
}

struct RecentSession: Identifiable, Codable, Equatable {
    let id: String
    let token: String
    let baseURLString: String
    let displayName: String
    let lastOpened: Date
    let recentProjectID: String?

    var session: SimulatorSession {
        SimulatorSession(id: id, token: token, baseURL: URL(string: baseURLString)!)
    }

    var hostDisplayName: String {
        URL(string: baseURLString)?.host ?? baseURLString
    }

    var initials: String {
        let pieces = displayName.split(separator: " ")
        let letters = pieces.prefix(2).compactMap { $0.first }
        let result = String(letters).uppercased()
        return result.isEmpty ? "SS" : result
    }

    init(session: SimulatorSession, displayName: String?, recentProjectID: String? = nil) {
        self.id = session.id
        self.token = session.token
        self.baseURLString = session.baseURL.absoluteString
        self.displayName = displayName ?? "Session \(session.id.prefix(6))"
        self.lastOpened = Date()
        self.recentProjectID = recentProjectID
    }

    private init(id: String, token: String, baseURLString: String, displayName: String, lastOpened: Date, recentProjectID: String?) {
        self.id = id
        self.token = token
        self.baseURLString = baseURLString
        self.displayName = displayName
        self.lastOpened = lastOpened
        self.recentProjectID = recentProjectID
    }

    func touch() -> RecentSession {
        RecentSession(
            id: id,
            token: token,
            baseURLString: baseURLString,
            displayName: displayName,
            lastOpened: Date(),
            recentProjectID: recentProjectID
        )
    }
}

struct SessionTransport: Decodable, Equatable {
    let state: String
    let transport: String
    let quality: String
    let limitations: [String]

    var isFallback: Bool {
        transport == "serve-sim" || quality == "fallback"
    }

    var displayName: String {
        switch transport {
        case "native-companion":
            "Native stream"
        case "serve-sim":
            "Fallback stream"
        default:
            transport
        }
    }
}

private struct SessionStatus: Decodable {
    let scheme: String
    let stream: SessionTransport
    let recentProjectID: String?
}

private struct SessionLogs: Decodable {
    let logs: [String]
}

private struct PairingStatus: Decodable {
    let macName: String
}

struct PairingInvite: Equatable {
    let invite: String
    let baseURL: URL
    let displayName: String
    let installationID: String
    let expiresAt: String?

    var claimURL: URL {
        baseURL.appending(path: "api/pairing/claim")
    }

    init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let invite = components.queryItems?.first(where: { $0.name == "invite" })?.value,
              !invite.isEmpty else { return nil }

        let baseURL: URL?
        let displayName = components.queryItems?.first(where: { $0.name == "name" })?.value ?? "Paired Mac"
        let installationID = components.queryItems?.first(where: { $0.name == "macID" })?.value ?? ""
        let expiresAt = components.queryItems?.first(where: { $0.name == "expiresAt" })?.value

        if url.scheme == "swift-sim", url.host == "pair" {
            baseURL = URL(string: components.queryItems?.first(where: { $0.name == "base" })?.value ?? "")
        } else if (url.scheme == "https" || url.scheme == "http"), url.path == "/pair" {
            var base = URLComponents()
            base.scheme = url.scheme
            base.host = url.host
            base.port = url.port
            baseURL = base.url
        } else {
            baseURL = nil
        }

        guard let baseURL, baseURL.scheme == "https", baseURL.host != nil else { return nil }
        self.invite = invite
        self.baseURL = baseURL
        self.displayName = displayName
        self.installationID = installationID
        self.expiresAt = expiresAt
    }
}

private struct PairingClaimRequest: Encodable {
    let clientNonce: String
}

private struct PairingClaim: Decodable {
    let token: String
    let installationID: String
    let macName: String
    let expiresAt: String
}

private enum PairingFlowError: LocalizedError {
    case invalidLink
    case expired
    case consumed
    case unreachable
    case rejected

    var errorDescription: String? {
        switch self {
        case .invalidLink: return "That is not a valid Swift Sim pairing link."
        case .expired: return "This pairing invitation expired. Ask your agent for a fresh QR code."
        case .consumed: return "This pairing invitation was already used. Ask your agent for a fresh QR code."
        case .unreachable: return "The Mac rejected this pairing invitation. Check Tailscale and try a fresh QR code."
        case .rejected: return "The Mac could not accept this pairing invitation. Ask your agent to generate a fresh one."
        }
    }
}

private struct RemoteAppList: Decodable {
    let apps: [RemoteManagedApp]
}

struct DetectedDebugBuild: Codable, Equatable {
    let kind: String
    let version: String
    let build: String
    let observedAt: String
}

struct InstalledAppObservation: Codable, Equatable {
    let state: String
    let version: String?
    let build: String?
    let observedAt: String

    func isFresh(at now: Date) -> Bool {
        guard let observed = SwiftSimISO8601.date(from: observedAt) else { return false }
        return (0...60).contains(now.timeIntervalSince(observed))
    }

    var versionLabel: String? {
        guard state == "installed", let version, let build else { return nil }
        return "Version \(version) · Build \(build)"
    }

    func installationStatus(version: String, build: String, saved: InstallationState) -> InstallationState {
        if state == "installed", let actualVersion = self.version, let actualBuild = self.build {
            if actualVersion == version && actualBuild == build { return saved == .launchConfirmed ? saved : .verified }
            return saved == .requested ? saved : .differentVersion
        }
        if state == "not-installed" { return saved == .requested ? saved : .notInstalled }
        return saved
    }
}

private struct RemoteManagedApp: Decodable {
    let id: String
    let name: String
    let bundleIdentifier: String
    let archivedAt: String
    let builds: [DeviceBuildStatus]
    let detectedBuild: DetectedDebugBuild?
    let installedApp: InstalledAppObservation?
}

private extension URL {
    func appending(path: String) -> URL {
        var url = self
        for component in path.split(separator: "/") {
            url.append(path: String(component))
        }
        return url
    }

    func appending(queryItems: [URLQueryItem]) -> URL {
        var components = URLComponents(url: self, resolvingAgainstBaseURL: false)
        let existing = components?.queryItems ?? []
        components?.queryItems = existing + queryItems
        return components?.url ?? self
    }
}

enum SwiftSimISO8601 {
    private static let fractionalStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let standardStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: false)

    static func date(from value: String?) -> Date? {
        guard let value, !value.isEmpty else { return nil }
        if value.contains(".") {
            return (try? fractionalStyle.parse(value)) ?? (try? standardStyle.parse(value))
        }
        return (try? standardStyle.parse(value)) ?? (try? fractionalStyle.parse(value))
    }

    static func string(from date: Date) -> String {
        standardStyle.format(date)
    }
}
