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
    @State private var pending: AppTestingHandoff?
    @State private var authenticatedLaunch: AppTestingHandoff?
    @State private var launching = false
    @State private var approvalStage: ActivityCenter.TestingApprovalStage?
    @State private var approvalTask: Task<Void, Never>?
    @State private var message: String?
    @State private var problem: SupportIssue?
    @State private var returned = false
    @State private var request: AppTestingRequest?
    @State private var requestMacID: String?
    @State private var approvalToRetry: AppTestingHandoff?
    @State private var restoredApproval: AppTestingHandoff?
    @State private var approved = false
    @State private var checkingRequest = true
    @State private var requestLoadFailed = false
    @State private var requestEnded = false
    @State private var requestReload = 0
    @AppStorage("appTesting.durationMinutes") private var selectedMinutes = 10

    private var sessionMinutes: Int { approved ? (request?.minutes ?? 10) : selectedMinutes }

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
                    approved = request?.isApproved == true
                } catch {
                    requestLoadFailed = true
                    showProblem("Couldn't load this test", message: sessionStore.pairedMac == nil ? "Connect your Mac before starting a test." : "Check your Mac connection, then try again.", diagnostic: error.localizedDescription)
                    return
                }
                checkingRequest = false
                requestEnded = target != nil && request == nil
                if let saved, saved.matches(app: appBundleID, macID: requestMacID),
                   request?.id == saved.approval?.id, !approved {
                    if saved.runnerReturnedAt != nil {
                        approvalToRetry = saved
                        restoredApproval = saved
                        resumeApprovalWhenActive()
                        return
                    }
                    pending = saved
                    launching = true
                    message = "Follow any prompts in the testing app to continue."
                }
                if consumeReturn() { return }
                autoStart()
                if requestEnded { showProblem("This test has ended", message: "Ask your agent for a new request.") }
            }
            .task(id: pending?.attempt) {
                guard let handoff = pending else { return }
                try? await Task.sleep(for: .seconds(handoff.secondsRemaining))
                guard !Task.isCancelled, pending?.attempt == handoff.attempt else { return }
                clearHandoff()
                showProblem("Testing hasn't opened", message: "Check the iPhone approval prompts before trying again.")
            }
            .task(id: approved && scenePhase == .active ? request?.id : nil) {
                await monitorApprovedRequest()
            }
            .onChange(of: sessionStore.appTestingReturnURL) { _, _ in consumeReturn() }
            .onChange(of: sessionStore.appTestingAutoAllowRequestID) { _, _ in autoStart() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    launchWhenActive()
                    if !resumeApprovalWhenActive(), !consumeReturn() { autoStart() }
                }
            }
            .onDisappear { approvalTask?.cancel() }
        }
    }

    private func monitorApprovedRequest() async {
        guard approved, scenePhase == .active, let item = request, let macID = requestMacID else { return }
        while !Task.isCancelled {
            if !launching, let result = try? await sessionStore.activity.testingRequest(id: item.id, app: item.app, expectedMacID: macID) {
                guard !Task.isCancelled, !launching, request?.id == item.id else { return }
                request = result.request
                if result.request?.isApproved != true {
                    approved = false
                    requestEnded = true
                    problem = nil
                    message = "Test ended."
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
            .disabled(checkingRequest || launching || requestEnded ||
                      (request != nil && !approved && !requestLoadFailed && approvalToRetry == nil && request?.canAllow != true))
            if let problem { SupportIssueView(issue: problem) }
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
        guard scenePhase == .active, !checkingRequest, !launching, !approved, !requestLoadFailed,
              let request, request.canAllow, sessionStore.appTestingAutoAllowRequestID == request.id else { return }
        sessionStore.appTestingAutoAllowRequestID = nil
        start()
    }

    private func start() {
        guard !checkingRequest, !launching, !requestEnded else { return }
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
                    message = "Test ended."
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
        approvalTask = Task {
            defer {
                approvalTask = nil
                approvalStage = nil
                if !Task.isCancelled { consumeReturn() }
            }
            do {
                try await sessionStore.activity.authorizeTestingHandoff(launch) {
                    authenticatedLaunch = launch
                    launchWhenActive()
                }
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {
                launching = false
                showProblem("Testing approval requires device authentication", message: "Confirm in Swift Sim before the testing app opens.")
            } catch ActivityCenter.TestingApprovalError.expired {
                launching = false
                requestEnded = true
                showProblem("This test has ended", message: "Ask your agent for a new request.")
            } catch {
                launching = false
                if !Task.isCancelled {
                    showProblem("Approval isn't confirmed", message: "Check your Mac connection, then try again.", diagnostic: error.localizedDescription)
                }
            }
        }
    }

    private func launchWhenActive() {
        guard scenePhase == .active, let handoff = authenticatedLaunch else { return }
        authenticatedLaunch = nil
        guard request?.id == handoff.approval?.id,
              sessionStore.activity.canLaunchTestingHandoff(handoff) else {
            launching = false
            showProblem("Approval isn't confirmed", message: "Check the pending request and try again.")
            return
        }
        openRunner(handoff)
    }

    @discardableResult
    private func resumeApprovalWhenActive() -> Bool {
        guard scenePhase == .active, let handoff = restoredApproval, !launching, approvalTask == nil else { return false }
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
        guard scenePhase == .active, !checkingRequest, !requestLoadFailed, !approved, approvalTask == nil,
              let url = sessionStore.appTestingReturnURL else { return false }
        sessionStore.appTestingReturnURL = nil
        guard var handoff = pending, let receipt = handoff.acceptReturn(from: url) else { return false }
        returned = receipt == .returned
        if returned, let approval = handoff.approval {
            guard request?.id == approval.id, request?.canAllow == true else { return false }
            pending = nil
            saveHandoff(handoff)
            request = approval
            sendApproval(handoff)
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
            }
            do {
                let result = try await sessionStore.activity.approveTesting(item, macID: handoff.macID, retry: retry, handoff: handoff) {
                    approvalStage = $0
                }
                approved = true
                approvalToRetry = nil
                request = result
                clearHandoff()
                message = "Approved testing for \(result.name) for \(result.minutes ?? 10) minutes."
            } catch ActivityCenter.TestingApprovalError.authenticationFailed {
                showProblem("Testing approval requires device authentication", message: "Tap Retry and confirm with Face ID, Touch ID or your device passcode.")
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
