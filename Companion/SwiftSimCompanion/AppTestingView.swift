import SwiftUI
import UIKit

/// Created only when the developer explicitly opens optional app testing.
struct AppTestingView: View {
    var appName: String? = nil
    var appBundleID: String? = nil
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var sessionStore: SessionStore
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var presentationWindow: UIWindow?
    @State private var pending: AppTestingHandoff?
    @State private var runnerState: ActivityCenter.TestingRunnerState?
    @State private var leftForRunner = false
    @State private var manualReturnTask: Task<Void, Never>?
    @State private var launching = false
    @State private var approvalStage: ActivityCenter.TestingApprovalStage?
    @State private var approvalTask: Task<Void, Never>?
    @State private var message: String?
    @State private var problem: SupportIssue?
    @State private var returned = false
    @State private var request: AppTestingRequest?
    @State private var busy: AppTestingBusy?
    @State private var nextRequest: AppTestingRequest?
    @State private var requestMacID: String?
    @State private var approvalToRetry: AppTestingRequest?
    @State private var approved = false
    @State private var checkingRequest = true
    @State private var requestLoadFailed = false
    @State private var requestEnded = false
    @State private var requestReload = 0
    @AppStorage("appTesting.durationMinutes") private var selectedMinutes = 10

    private var sessionMinutes: Int { approved ? (request?.minutes ?? 10) : selectedMinutes }
    private var canInteract: Bool {
        scenePhase == .active && UIApplication.shared.applicationState == .active
            && presentationWindow?.windowScene?.activationState == .foregroundActive
            && presentationWindow?.isKeyWindow == true
    }

    private var actionTitle: String {
        if checkingRequest { return "Checking…" }
        switch approvalStage {
        case .checking: return "Checking testing app…"
        case .authenticating: return "Confirm on this iPhone…"
        case .sending: return "Sending approval…"
        case nil: break
        }
        if launching { return approved ? "Stopping…" : "Opening testing app…" }
        if approved { return "Stop testing" }
        if requestLoadFailed || approvalToRetry != nil { return "Retry" }
        if requestEnded { return "Test ended" }
        if busy != nil || request?.state == "waiting" { return "Waiting for the active test" }
        if let request { return request.canAllow ? "Allow testing" : "Test ended" }
        return "Open testing app"
    }

    private var runnerCheckKey: String? {
        guard !checkingRequest, !approved, !launching, !requestEnded, busy == nil,
              let request, request.canAllow, pending == nil else { return nil }
        return "\(request.id):\(selectedMinutes)"
    }

    private func formatDuration(_ minutes: Int) -> String {
        minutes == 60 ? "1 hour" : "\(minutes) minutes"
    }

    private func mismatchNotice(actualMinutes: Int?) -> String {
        let requested = formatDuration(selectedMinutes)
        if let actualMinutes {
            return "The testing app is already running with a \(formatDuration(actualMinutes)) limit (not \(requested)). Tap Stop Server in its notification, then tap Allow testing."
        }
        return "The testing app is running with a different time limit than \(requested). Tap Stop Server in its notification, then tap Allow testing."
    }

    private var preparationNotice: String? {
        guard !approved, !launching, !requestEnded, busy == nil, request?.canAllow == true,
              message == nil, problem == nil else { return nil }
        switch runnerState {
        case .preparationRequired:
            return "Allowing will briefly open the testing app to start it. If iOS asks to enable UI Automation, enter your iPhone passcode; Swift Sim will reopen to finish approval."
        case .durationMismatch(_, let actualMinutes):
            return mismatchNotice(actualMinutes: actualMinutes)
        case .ready, nil:
            return nil
        }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                HomeCanvas()
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        intentCard
                        sessionActions
                        setupHelp
                    }.padding(20)
                }
            }
            .background(AppTestingPresentationProbe(window: $presentationWindow))
            .navigationTitle("Test with agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(approved ? "Close" : "Done") { dismiss() } } }
            .task(id: requestReload) {
                checkingRequest = true
                requestLoadFailed = false
                defer { checkingRequest = false }
                if ![5, 10, 30, 60].contains(selectedMinutes) { selectedMinutes = 10 }
                let target = sessionStore.appTestingTarget
                let saved = savedHandoff
                do {
                    let result = try await sessionStore.activity.testingRequest(
                        id: target?.requestID, app: appBundleID, expectedMacID: target?.macID, restoring: saved
                    )
                    guard !Task.isCancelled else { return }
                    request = result.request
                    requestMacID = result.macID
                    busy = result.busy
                    nextRequest = result.next
                    approved = request?.isApproved == true
                } catch {
                    requestLoadFailed = true
                    showProblem("Couldn't load this test", message: sessionStore.pairedMac == nil ? "Connect your Mac before starting a test." : "Check your Mac connection, then try again.", diagnostic: error.localizedDescription)
                    return
                }
                checkingRequest = false
                requestEnded = target != nil && request == nil
                if request?.finishedTesting == true {
                    if saved?.approval?.id == request?.id { clearHandoff() }
                    requestEnded = true
                    message = "Testing finished."
                    return
                }
                if let saved, saved.matches(app: appBundleID, macID: requestMacID),
                   request?.id == saved.approval?.id, !approved {
                    if saved.runnerReturnedAt != nil, var approval = request, approval.canAllow {
                        clearHandoff()
                        approval.minutes = saved.durationMinutes ?? selectedMinutes
                        sendApproval(approval, afterPreparation: true)
                        return
                    }
                    pending = saved
                    leftForRunner = sessionStore.appTestingReturnURL == nil
                    launching = true
                    message = "Follow any iPhone prompts in the testing app. Swift Sim will reopen to finish approval."
                }
                advanceApproval()
                if requestEnded { showProblem("This test has ended", message: "Ask your agent for a new request.") }
            }
            .task(id: runnerCheckKey) {
                guard runnerCheckKey != nil, var item = request, let macID = requestMacID else { return }
                item.minutes = selectedMinutes
                do {
                    let state = try await sessionStore.activity.testingRunnerState(item, macID: macID)
                    guard !Task.isCancelled, request?.id == item.id else { return }
                    if let expiresAt = state.expiresAt, expiresAt.isFinite, let current = request, expiresAt > current.expiresAt {
                        request?.expiresAt = expiresAt
                    }
                    runnerState = state
                } catch ActivityCenter.TestingApprovalError.helperUpdateRequired {
                    guard !Task.isCancelled else { return }
                    showProblem("Update Swift Sim on your Mac", message: "Run swift-sim update on the paired Mac. Then ask your agent for a new testing request.")
                } catch ActivityCenter.TestingApprovalError.expired {
                    guard !Task.isCancelled else { return }
                    requestEnded = true
                    clearHandoff()
                    showProblem("This test has ended", message: "Ask your agent for a new request.")
                } catch {}
            }
            .task(id: pending?.attempt) {
                guard let handoff = pending else { return }
                try? await Task.sleep(for: .seconds(handoff.secondsRemaining))
                guard !Task.isCancelled, pending?.attempt == handoff.attempt else { return }
                clearHandoff()
                showProblem("Testing hasn't opened", message: "Check the iPhone approval prompts before trying again.")
            }
            .task(id: monitoredRequest) {
                await monitorTesting()
            }
            .onChange(of: sessionStore.appTestingReturnURL) { _, _ in advanceApproval() }
            .onChange(of: sessionStore.appTestingAutoAllowRequestID) { _, _ in advanceApproval() }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active, pending != nil {
                    leftForRunner = true
                    manualReturnTask?.cancel()
                    manualReturnTask = nil
                }
                advanceApproval()
            }
            .onChange(of: presentationWindow) { _, _ in advanceApproval() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                if pending != nil {
                    leftForRunner = true
                    manualReturnTask?.cancel()
                    manualReturnTask = nil
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in advanceApproval() }
            .onReceive(NotificationCenter.default.publisher(for: UIWindow.didBecomeKeyNotification)) { _ in advanceApproval() }
            .onDisappear {
                approvalTask?.cancel()
                manualReturnTask?.cancel()
            }
        }
    }

    private func advanceApproval() {
        guard canInteract else { return }
        if consumeReturn() { return }
        if resumeAfterManualReturn() { return }
        autoStart()
    }

    private var monitoredRequest: String? {
        guard scenePhase == .active, approved || busy != nil || request?.state == "waiting" else { return nil }
        return request?.id ?? appBundleID ?? "testing"
    }

    private func monitorTesting() async {
        guard monitoredRequest != nil, let macID = requestMacID else { return }
        while !Task.isCancelled {
            let item = request
            if !launching, let result = try? await sessionStore.activity.testingRequest(
                id: item?.id, app: item?.app ?? appBundleID, expectedMacID: macID
            ) {
                guard !Task.isCancelled, !launching, request?.id == item?.id else { return }
                busy = result.busy
                nextRequest = result.next
                let finished = result.request?.finishedTesting == true
                if !approved || result.request != nil { request = result.request }
                if approved && result.request?.isApproved != true && (finished || busy == nil) {
                    approved = false
                    requestEnded = true
                    problem = nil
                    message = finished ? "Testing finished." : "Test ended."
                    return
                }
            }
            try? await Task.sleep(for: .seconds(5))
        }
    }

    private var intentCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                Text((request?.name ?? appName).map { "Test \($0)" } ?? "Test with agent")
                    .font(.title2.weight(.bold))
                Text("Your agent can see the screen and control this iPhone during an approved test.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            Divider()
            if !approved {
                let layout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                    : AnyLayout(HStackLayout())
                layout {
                    Text("Time limit").font(.subheadline)
                    if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                    Picker("Time limit", selection: $selectedMinutes) {
                        ForEach([5, 10, 30, 60], id: \.self) { minutes in
                            Text(minutes == 60 ? "1 hour" : "\(minutes) minutes").tag(minutes)
                        }
                    }
                    .pickerStyle(.menu).labelsHidden().fixedSize()
                    .frame(minHeight: 44)
                    .disabled(checkingRequest || launching || approvalToRetry != nil)
                }
            } else {
                LabeledContent("Time limit", value: sessionMinutes == 60 ? "1 hour" : "\(sessionMinutes) minutes")
            }
        }
        .padding(20)
        .cardSurface(cornerRadius: 24, tint: Color.white.opacity(0.22))
    }

    private var sessionActions: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: start) {
                HStack(spacing: 10) {
                    if launching { ProgressView() }
                    else { Image(systemName: approved ? "stop.circle.fill" : "arrow.up.forward.app") }
                    Text(actionTitle)
                }
                .font(.headline)
                .foregroundStyle(approved ? Color.red : Color.blue)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: 52)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .cardSurface(cornerRadius: 16, tint: (approved ? Color.red : Color.blue).opacity(0.16), interactive: !launching)
            .disabled(!canInteract || checkingRequest || launching || requestEnded ||
                      (!approved && busy != nil) ||
                      (request != nil && !approved && !requestLoadFailed && approvalToRetry == nil && request?.canAllow != true))
            if let problem { SupportIssueView(issue: problem) }
            if let nextRequest, let requestMacID {
                Button("Review test for \(nextRequest.name)") {
                    if let target = AppTestingPushTarget(userInfo: ["appTestingRequestId": nextRequest.id, "macID": requestMacID]) {
                        Task { await sessionStore.openTestingNotification(target) }
                    }
                }
                .buttonStyle(.bordered)
            }
            if !approved, let busy {
                Label(busy.title, systemImage: "clock")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            if let notice = message ?? preparationNotice {
                Label(notice, systemImage: returned ? "checkmark.circle" : "info.circle")
                    .font(.subheadline)
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .cardSurface(cornerRadius: 20, tint: Color.white.opacity(0.18))
            }
            Text(approved ? "Close hides this screen. Use Stop testing to end the test."
                 : request != nil ? "Allow only when your iPhone is available."
                 : "Your agent still needs approval before using the phone.")
                .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 4)
        }
    }

    private var setupHelp: some View {
        DisclosureGroup("Setup and help") {
            VStack(alignment: .leading, spacing: 12) {
                Text("Ask your agent to install the testing app on this iPhone.")
                Text("On first use, follow the iPhone prompts. If asked, tap Enable Remote Access in the testing app's notification.")
                Text("After a restart, ask your agent to reconnect testing. You may need to connect to your Mac's Wi-Fi.")
            }
            .font(.subheadline).foregroundStyle(.secondary).padding(.top, 14)
        }
        .font(.subheadline.weight(.medium)).padding(18)
        .cardSurface(cornerRadius: 24, tint: Color.white.opacity(0.18))
    }

    private func autoStart() {
        guard canInteract, !checkingRequest, !launching, !approved, !requestLoadFailed, busy == nil,
              let request, request.canAllow, sessionStore.appTestingAutoAllowRequestID == request.id else { return }
        sessionStore.appTestingAutoAllowRequestID = nil
        start()
    }

    private func start() {
        guard canInteract, !checkingRequest, !launching, !requestEnded, approved || busy == nil else { return }
        problem = nil
        message = nil
        if requestLoadFailed {
            checkingRequest = true
            requestReload += 1
            return
        }
        if approved, let request {
            launching = true
            Task {
                do {
                    try await sessionStore.activity.cancelTesting(request, macID: requestMacID)
                    approved = false
                    self.request = nil
                    busy = nil
                    message = "Testing finished."
                } catch {
                    showProblem("Stop isn't confirmed", message: "Testing may still be running. Tap Stop Server in the testing app's notification.", diagnostic: error.localizedDescription)
                }
                launching = false
            }
            return
        }
        if let item = approvalToRetry { sendApproval(item, retry: true); return }
        if request != nil, requestMacID != sessionStore.activity.testingMacID {
            showProblem("The paired Mac changed", message: "Reopen Test with agent to load the current request.")
            return
        }
        if let request, !request.canAllow { showProblem("This test has ended", message: "Ask your agent for a new request."); return }
        var intent = request
        intent?.minutes = selectedMinutes
        if let intent {
            sendApproval(intent)
            return
        }
        guard UIApplication.shared.canOpenURL(URL(string: "ictrl://start")!) else {
            showProblem("Testing app not found", message: "Ask your agent to install the optional testing app.")
            returned = false
            return
        }
        openRunner(AppTestingHandoff(approval: nil, minutes: selectedMinutes, macID: requestMacID))
    }

    private func openRunner(_ launch: AppTestingHandoff) {
        pending = launch
        leftForRunner = false
        manualReturnTask?.cancel()
        manualReturnTask = nil
        saveHandoff(launch)
        launching = true
        returned = false
        message = "Follow any iPhone prompts in the testing app. Swift Sim will reopen to finish approval."
        UIApplication.shared.open(launch.launchURL, options: [:]) { opened in
            guard !opened, pending?.attempt == launch.attempt else { return }
            clearHandoff()
            showProblem("Couldn't open testing", message: "Ask your agent to check the testing app.")
        }
    }

    private func clearHandoff() {
        pending = nil
        leftForRunner = false
        manualReturnTask?.cancel()
        manualReturnTask = nil
        launching = false
        UserDefaults.standard.removeObject(forKey: AppTestingHandoff.storageKey)
    }

    private func saveHandoff(_ handoff: AppTestingHandoff) {
        UserDefaults.standard.set(try? JSONEncoder().encode(handoff), forKey: AppTestingHandoff.storageKey)
    }

    private var savedHandoff: AppTestingHandoff? {
        UserDefaults.standard.data(forKey: AppTestingHandoff.storageKey)
            .flatMap { try? JSONDecoder().decode(AppTestingHandoff.self, from: $0) }
    }

    @discardableResult
    private func consumeReturn() -> Bool {
        guard canInteract, !checkingRequest, !requestLoadFailed, !approved, approvalTask == nil,
              let url = sessionStore.appTestingReturnURL, var handoff = pending else { return false }
        sessionStore.appTestingReturnURL = nil
        guard let receipt = handoff.acceptReturn(from: url) else { return false }
        returned = receipt == .returned
        clearHandoff()
        if returned {
            problem = nil
            if var approval = handoff.approval, request?.id == approval.id, request?.canAllow == true {
                approval.minutes = handoff.durationMinutes ?? selectedMinutes
                if let latest = request, latest.expiresAt > approval.expiresAt { approval.expiresAt = latest.expiresAt }
                sendApproval(approval, afterPreparation: true)
            } else {
                message = "Testing opened for up to \(formatDuration(handoff.durationMinutes ?? selectedMinutes)). If it was already running, its existing time limit remains active until stopped."
            }
        } else {
            showProblem("Testing couldn't start", message: "Ask your agent to reconnect the testing app.")
        }
        return true
    }

    @discardableResult
    private func resumeAfterManualReturn() -> Bool {
        guard canInteract, !checkingRequest, !requestLoadFailed, !approved, approvalTask == nil,
              pending != nil, leftForRunner, sessionStore.appTestingReturnURL == nil else { return false }
        guard manualReturnTask == nil else { return true }
        manualReturnTask = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled else { return }
            manualReturnTask = nil
            guard canInteract, let handoff = pending, sessionStore.appTestingReturnURL == nil else { return }
            clearHandoff()
            if var approval = handoff.approval, request?.id == approval.id, request?.canAllow == true {
                approval.minutes = handoff.durationMinutes ?? selectedMinutes
                if let latest = request, latest.expiresAt > approval.expiresAt { approval.expiresAt = latest.expiresAt }
                sendApproval(approval, afterPreparation: true)
            } else if handoff.approval == nil {
                message = "Testing opened for up to \(formatDuration(handoff.durationMinutes ?? selectedMinutes)). If it was already running, its existing time limit remains active until stopped."
            }
        }
        return true
    }

    private func showProblem(_ title: String, message: String, diagnostic: String = "") {
        self.message = nil
        problem = SupportIssue(title: title, message: message, screen: "Test with agent",
                               context: ["App": appName ?? request?.name ?? "not selected", "App ID": appBundleID ?? "not selected",
                                         "Request ID": request?.id ?? "none", "Approval confirmed": String(approved)], diagnostic: diagnostic)
    }

    private func sendApproval(_ item: AppTestingRequest, retry: Bool = false, afterPreparation: Bool = false) {
        guard approvalTask == nil else { return }
        launching = true
        approvalStage = .checking
        problem = nil
        message = nil
        approvalToRetry = item
        approvalTask = Task {
            var handoffToOpen: AppTestingHandoff?
            defer {
                approvalStage = nil
                launching = false
                approvalTask = nil
                if !Task.isCancelled, let handoffToOpen {
                    openRunner(handoffToOpen)
                }
            }
            do {
                let result = try await sessionStore.activity.approveTesting(item, macID: requestMacID, retry: retry,
                    afterPreparation: afterPreparation, isPresented: { canInteract },
                    onExpiry: { if let current = request, $0 > current.expiresAt { request?.expiresAt = $0 } }) {
                    approvalStage = $0
                }
                approved = true
                approvalToRetry = nil
                runnerState = .ready(expiresAt: result.expiresAt)
                request = result
                clearHandoff()
                message = "Approved testing for \(result.name) for \(formatDuration(result.minutes ?? selectedMinutes))."
            } catch ActivityCenter.TestingApprovalError.helperUpdateRequired {
                approvalToRetry = nil
                showProblem("Update Swift Sim on your Mac", message: "Run swift-sim update on the paired Mac. Then ask your agent for a new testing request.")
            } catch ActivityCenter.TestingApprovalError.runnerPreparationRequired {
                approvalToRetry = nil
                runnerState = .preparationRequired(expiresAt: request?.expiresAt)
                if !afterPreparation {
                    guard UIApplication.shared.canOpenURL(URL(string: "ictrl://start")!) else {
                        showProblem("Testing app not found", message: "Ask your agent to install the optional testing app.")
                        returned = false
                        return
                    }
                    var updated = item
                    if let latest = request, latest.expiresAt > updated.expiresAt { updated.expiresAt = latest.expiresAt }
                    handoffToOpen = AppTestingHandoff(approval: updated, minutes: updated.minutes ?? selectedMinutes, macID: requestMacID)
                } else {
                    message = "The testing app isn't ready yet. Tap Allow testing to finish any iOS prompts in the testing app."
                }
            } catch ActivityCenter.TestingApprovalError.runnerDurationMismatch(let actualMinutes) {
                approvalToRetry = nil
                runnerState = .durationMismatch(expiresAt: request?.expiresAt, actualMinutes: actualMinutes)
                message = mismatchNotice(actualMinutes: actualMinutes)
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {
                showProblem("Testing approval requires device authentication", message: "Tap Retry and confirm with Face ID, Touch ID or your device passcode.")
            } catch ActivityCenter.TestingApprovalError.presentationInactive {
                message = "Tap Retry when Swift Sim is active."
            } catch ActivityCenter.TestingApprovalError.expired {
                approvalToRetry = nil
                requestEnded = true
                clearHandoff()
                showProblem("This test has ended", message: "Ask your agent for a new request.")
            } catch {
                if !Task.isCancelled {
                    showProblem("Approval isn't confirmed", message: "Reconnect your Mac, then tap Retry to check. Testing may already have started.", diagnostic: error.localizedDescription)
                }
            }
        }
    }

}

private struct AppTestingPresentationProbe: UIViewControllerRepresentable {
    @Binding var window: UIWindow?

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        updateUIViewController(controller, context: context)
        return controller
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.onPresentationChange = { window = $0 }
    }

    final class Controller: UIViewController {
        var onPresentationChange: (UIWindow?) -> Void = { _ in }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            onPresentationChange(view.window)
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            onPresentationChange(nil)
        }
    }
}
