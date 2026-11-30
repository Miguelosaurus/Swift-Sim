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
    @State private var launchAwaitingAuthentication: AppTestingHandoff?
    @State private var authenticatedLaunch: AppTestingHandoff?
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
    @State private var approvalToRetry: AppTestingHandoff?
    @State private var restoredApproval: AppTestingHandoff?
    @State private var restoredLaunchAttempt: UUID?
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
        case .checking: return "Checking approval…"
        case .authenticating: return "Confirm on this iPhone…"
        case .sending: return "Sending approval…"
        case nil: break
        }
        if launching { return approved ? "Stopping…" : "Waiting for testing app…" }
        if approved { return "Stop testing" }
        if requestLoadFailed || approvalToRetry != nil { return "Retry" }
        if requestEnded { return "Test ended" }
        if busy != nil || request?.state == "waiting" { return "Waiting for the active test" }
        if let request { return request.canAllow ? "Allow testing" : "Test ended" }
        return "Open testing app"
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
                    if saved.runnerReturnedAt != nil {
                        approvalToRetry = saved
                        restoredApproval = saved
                        advanceApproval()
                        return
                    }
                    pending = saved
                    restoredLaunchAttempt = saved.attempt
                    launching = true
                    message = "Follow any prompts in the testing app to continue."
                }
                advanceApproval()
                if requestEnded { showProblem("This test has ended", message: "Ask your agent for a new request.") }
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
            .onChange(of: scenePhase) { _, _ in advanceApproval() }
            .onChange(of: presentationWindow) { _, _ in advanceApproval() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in advanceApproval() }
            .onReceive(NotificationCenter.default.publisher(for: UIWindow.didBecomeKeyNotification)) { _ in advanceApproval() }
            .onDisappear { approvalTask?.cancel() }
        }
    }

    private func advanceApproval() {
        guard canInteract else { return }
        if launchAwaitingAuthentication != nil { authenticateWhenActive(); return }
        if authenticatedLaunch != nil { launchWhenActive(); return }
        if !resumeApprovalWhenActive(), !consumeReturn() { autoStart() }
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
            if let message {
                Label(message, systemImage: returned ? "checkmark.circle" : "info.circle")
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
        if let handoff = approvalToRetry { sendApproval(handoff, retry: true); return }
        if request != nil, requestMacID != sessionStore.activity.testingMacID {
            showProblem("The paired Mac changed", message: "Reopen Test with agent to load the current request.")
            return
        }
        if let request, !request.canAllow { showProblem("This test has ended", message: "Ask your agent for a new request."); return }
        guard UIApplication.shared.canOpenURL(URL(string: "ictrl://start")!) else {
            showProblem("Testing app not found", message: "Ask your agent to install the optional testing app.")
            returned = false
            return
        }
        var intent = request
        intent?.minutes = selectedMinutes
        let launch = AppTestingHandoff(approval: intent, minutes: selectedMinutes, macID: requestMacID)
        guard intent != nil else { openRunner(launch); return }
        launching = true
        approvalStage = .authenticating
        launchAwaitingAuthentication = launch
        authenticateWhenActive()
    }

    private func authenticateWhenActive() {
        guard canInteract, approvalTask == nil, let launch = launchAwaitingAuthentication else { return }
        approvalTask = Task {
            defer {
                approvalTask = nil
                if launchAwaitingAuthentication == nil { approvalStage = nil }
                if !Task.isCancelled { advanceApproval() }
            }
            do {
                try await sessionStore.activity.authorizeTestingHandoff(launch, isPresented: { canInteract }) {
                    launchAwaitingAuthentication = nil
                    authenticatedLaunch = launch
                }
            } catch ActivityCenter.TestingApprovalError.presentationInactive {
                // Keep the original tap while UIKit finishes activating the window.
                return
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {
                launchAwaitingAuthentication = nil
                launching = false
                showProblem("Testing approval requires device authentication", message: "Confirm in Swift Sim before the testing app opens.")
            } catch ActivityCenter.TestingApprovalError.expired {
                launchAwaitingAuthentication = nil
                launching = false
                requestEnded = true
                showProblem("This test has ended", message: "Ask your agent for a new request.")
            } catch {
                launchAwaitingAuthentication = nil
                launching = false
                if !Task.isCancelled {
                    showProblem("Approval isn't confirmed", message: "Check your Mac connection, then try again.", diagnostic: error.localizedDescription)
                }
            }
        }
    }

    private func launchWhenActive() {
        guard canInteract, let handoff = authenticatedLaunch else { return }
        authenticatedLaunch = nil
        guard request?.id == handoff.approval?.id,
              sessionStore.activity.claimTestingHandoff(handoff) else {
            launching = false
            showProblem("Approval isn't confirmed", message: "Check the pending request and try again.")
            return
        }
        openRunner(handoff)
    }

    @discardableResult
    private func resumeApprovalWhenActive() -> Bool {
        guard canInteract, let handoff = restoredApproval, !launching, approvalTask == nil else { return false }
        restoredApproval = nil
        sendApproval(handoff, retry: true)
        return true
    }

    private func openRunner(_ launch: AppTestingHandoff) {
        pending = launch
        saveHandoff(launch)
        launching = true
        returned = false
        message = "Follow any prompts in the testing app. Swift Sim will confirm your approval when you return."
        UIApplication.shared.open(launch.launchURL, options: [:]) { opened in
            guard !opened, pending?.attempt == launch.attempt else { return }
            clearHandoff()
            showProblem("Couldn't open testing", message: "Ask your agent to check the testing app.")
        }
    }

    private func clearHandoff() {
        pending = nil
        restoredLaunchAttempt = nil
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
        if returned, let approval = handoff.approval {
            guard request?.id == approval.id, request?.canAllow == true else { return false }
            pending = nil
            saveHandoff(handoff)
            request = approval
            sendApproval(handoff, retry: restoredLaunchAttempt == handoff.attempt)
            return true
        }
        clearHandoff()
        if returned {
            problem = nil
            message = "Testing opened. Your agent will check the connection before using the phone."
        } else {
            showProblem("Testing couldn't start", message: "Ask your agent to reconnect the testing app.")
        }
        return true
    }

    private func showProblem(_ title: String, message: String, diagnostic: String = "") {
        self.message = nil
        problem = SupportIssue(title: title, message: message, screen: "Test with agent",
                               context: ["App": appName ?? request?.name ?? "not selected", "App ID": appBundleID ?? "not selected",
                                         "Request ID": request?.id ?? "none", "Approval confirmed": String(approved)], diagnostic: diagnostic)
    }

    private func sendApproval(_ handoff: AppTestingHandoff, retry: Bool = false) {
        guard let item = handoff.approval, approvalTask == nil else { return }
        launching = true
        approvalStage = retry ? .checking : .sending
        problem = nil
        message = nil
        approvalToRetry = handoff
        approvalTask = Task {
            defer {
                approvalStage = nil
                launching = false
                approvalTask = nil
                if !Task.isCancelled, restoredApproval != nil { advanceApproval() }
            }
            do {
                let result = try await sessionStore.activity.approveTesting(item, macID: handoff.macID, retry: retry,
                    handoff: handoff, isPresented: { canInteract }) {
                    approvalStage = $0
                }
                approved = true
                approvalToRetry = nil
                request = result
                clearHandoff()
                message = "Approved testing for \(result.name) for \(result.minutes ?? 10) minutes."
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {
                showProblem("Testing approval requires device authentication", message: "Tap Retry and confirm with Face ID, Touch ID or your device passcode.")
            } catch ActivityCenter.TestingApprovalError.handoffAuthorizationLost {
                showProblem("Testing approval was interrupted", message: "Tap Retry to authenticate in Swift Sim and finish this request.")
            } catch ActivityCenter.TestingApprovalError.presentationInactive {
                restoredApproval = handoff
            } catch ActivityCenter.TestingApprovalError.expired {
                approvalToRetry = nil
                requestEnded = true
                clearHandoff()
                showProblem("This test has ended", message: "Ask your agent for a new request.")
            } catch {
                showProblem("Approval isn't confirmed", message: "Reconnect your Mac, then tap Retry to check. Testing may already have started.", diagnostic: error.localizedDescription)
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
