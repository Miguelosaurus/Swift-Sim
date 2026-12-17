import SwiftUI
import UIKit
import AVFoundation
import CoreMedia

struct SimulatorStreamView: UIViewRepresentable {
    let url: URL
    let maskURL: URL
    let tap: (Double, Double) -> Void
    let gesture: (SimulatorGestureEvent) -> Void
    let multiTouch: (SimulatorMultiTouchEvent) -> Void
    let frameUpdate: (CGSize) -> Void
    let streamState: (StreamRenderState) -> Void

    func makeUIView(context: Context) -> MaskedSimulatorImageView {
        let imageView = MaskedSimulatorImageView()
        imageView.backgroundColor = .clear
        imageView.contentMode = .scaleAspectFit
        imageView.clipsToBounds = true
        imageView.isUserInteractionEnabled = true
        let tapRecognizer = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        let panRecognizer = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
        let pinchRecognizer = UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePinch(_:)))
        panRecognizer.maximumNumberOfTouches = 1
        panRecognizer.delegate = context.coordinator
        pinchRecognizer.delegate = context.coordinator
        imageView.addGestureRecognizer(tapRecognizer)
        imageView.addGestureRecognizer(panRecognizer)
        imageView.addGestureRecognizer(pinchRecognizer)
        context.coordinator.onTap = tap
        context.coordinator.onGesture = gesture
        context.coordinator.onMultiTouch = multiTouch
        context.coordinator.onFrame = frameUpdate
        context.coordinator.onState = streamState
        context.coordinator.start(url: url, maskURL: maskURL, imageView: imageView)
        return imageView
    }

    func updateUIView(_ imageView: MaskedSimulatorImageView, context: Context) {
        context.coordinator.onTap = tap
        context.coordinator.onGesture = gesture
        context.coordinator.onMultiTouch = multiTouch
        context.coordinator.onFrame = frameUpdate
        context.coordinator.onState = streamState
        context.coordinator.start(url: url, maskURL: maskURL, imageView: imageView)
    }

    func dismantleUIView(_ imageView: MaskedSimulatorImageView, coordinator: Coordinator) {
        coordinator.stop()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    final class Coordinator: NSObject, URLSessionDataDelegate, UIGestureRecognizerDelegate {
        private weak var imageView: MaskedSimulatorImageView?
        private var session: URLSession?
        private var task: URLSessionDataTask?
        private var currentURL: URL?
        private var currentMaskURL: URL?
        private var maskTask: URLSessionDataTask?
        private var buffer = Data()
        private var bufferOffset = 0
        private var lastReportedFrameSize: CGSize?
        private var didReportStreaming = false
        private static let jpegSOI = Data([0xff, 0xd8])
        private static let jpegEOI = Data([0xff, 0xd9])
        var onTap: ((Double, Double) -> Void)?
        var onGesture: ((SimulatorGestureEvent) -> Void)?
        var onMultiTouch: ((SimulatorMultiTouchEvent) -> Void)?
        var onFrame: ((CGSize) -> Void)?
        var onState: ((StreamRenderState) -> Void)?
        private var lastMultiTouch: SimulatorMultiTouchEvent?

        func start(url: URL, maskURL: URL, imageView: MaskedSimulatorImageView) {
            self.imageView = imageView
            guard currentURL != url else {
                loadMask(from: maskURL)
                return
            }
            stop()
            currentURL = url
            loadMask(from: maskURL)
            onState?(.connecting)
            lastReportedFrameSize = nil
            didReportStreaming = false
            buffer.removeAll(keepingCapacity: true)
            bufferOffset = 0
            let configuration = URLSessionConfiguration.default
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.timeoutIntervalForRequest = 7 * 24 * 60 * 60
            configuration.timeoutIntervalForResource = 7 * 24 * 60 * 60
            session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            var request = URLRequest(url: url)
            request.timeoutInterval = 7 * 24 * 60 * 60
            task = session?.dataTask(with: request)
            task?.resume()
        }

        func stop() {
            task?.cancel()
            maskTask?.cancel()
            session?.invalidateAndCancel()
            task = nil
            session = nil
            currentURL = nil
            currentMaskURL = nil
        }

        private func loadMask(from url: URL) {
            guard currentMaskURL != url else { return }
            currentMaskURL = url
            maskTask?.cancel()
            maskTask = SimulatorFrameMaskLoader.load(from: url) { [weak self] image in
                self?.imageView?.setFrameMask(image)
            }
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            buffer.append(data)
            var latestImageData: Data?
            while let imageData = nextJPEGFrame() {
                latestImageData = imageData
            }
            if let latestImageData, let rawImage = UIImage(data: latestImageData) {
                let decoded = rawImage.preparingForDisplay() ?? rawImage
                let size = decoded.size
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.imageView?.image = decoded
                    if self.lastReportedFrameSize != size {
                        self.lastReportedFrameSize = size
                        self.onFrame?(size)
                    }
                    if !self.didReportStreaming {
                        self.didReportStreaming = true
                        self.onState?(.streaming)
                    }
                }
            }
            compactBufferIfNeeded(maxUnreadBytes: 2_000_000)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard let error else { return }
            guard (error as NSError).code != NSURLErrorCancelled else { return }
            DispatchQueue.main.async { [weak self] in
                self?.onState?(.failed(error.localizedDescription))
            }
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard let (x, y) = normalizedPoint(for: recognizer.location(in: imageView), in: imageView) else { return }
            onTap?(min(max(x, 0), 1), min(max(y, 0), 1))
        }

        @objc func handlePan(_ recognizer: UIPanGestureRecognizer) {
            guard let (x, y) = normalizedPoint(for: recognizer.location(in: imageView), in: imageView) else { return }
            let type: String
            switch recognizer.state {
            case .began:
                type = "begin"
            case .changed:
                type = "move"
            case .ended, .cancelled, .failed:
                type = "end"
            default:
                return
            }
            onGesture?(SimulatorGestureEvent(type: type, x: x, y: y))
        }

        @objc func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
            let type = gesturePhase(for: recognizer.state)
            guard let type else { return }
            if recognizer.numberOfTouches >= 2,
               let first = normalizedPoint(for: recognizer.location(ofTouch: 0, in: imageView), in: imageView),
               let second = normalizedPoint(for: recognizer.location(ofTouch: 1, in: imageView), in: imageView) {
                let event = SimulatorMultiTouchEvent(type: type, x1: first.0, y1: first.1, x2: second.0, y2: second.1)
                lastMultiTouch = event
                onMultiTouch?(event)
            } else if type == "end", let lastMultiTouch {
                onMultiTouch?(lastMultiTouch.ending())
            }
            if type == "end" { lastMultiTouch = nil }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }

        private func normalizedPoint(for point: CGPoint, in imageView: UIImageView?) -> (Double, Double)? {
            guard let imageView, let image = imageView.image else { return nil }
            let rect = imageRect(for: image, in: imageView.bounds)
            guard rect.contains(point) else { return nil }
            let x = (point.x - rect.minX) / max(rect.width, 1)
            let y = (point.y - rect.minY) / max(rect.height, 1)
            return (Double(min(max(x, 0), 1)), Double(min(max(y, 0), 1)))
        }

        private func nextJPEGFrame() -> Data? {
            guard bufferOffset < buffer.count else { return nil }
            let searchStart = buffer.index(buffer.startIndex, offsetBy: bufferOffset)
            guard let start = buffer[searchStart...].firstRange(of: Self.jpegSOI)?.lowerBound,
                  let endRange = buffer[start...].firstRange(of: Self.jpegEOI) else {
                return nil
            }
            let end = endRange.upperBound
            let imageData = Data(buffer[start..<end])
            bufferOffset = buffer.distance(from: buffer.startIndex, to: end)
            return imageData
        }

        private func compactBufferIfNeeded(maxUnreadBytes: Int) {
            let unread = buffer.count - bufferOffset
            if unread <= 0 || unread > maxUnreadBytes {
                buffer.removeAll(keepingCapacity: true)
                bufferOffset = 0
            } else if bufferOffset >= 65_536 {
                let dropEnd = buffer.index(buffer.startIndex, offsetBy: bufferOffset)
                buffer.removeSubrange(buffer.startIndex..<dropEnd)
                bufferOffset = 0
            }
        }

        private func imageRect(for image: UIImage, in bounds: CGRect) -> CGRect {
            let imageSize = image.size
            guard imageSize.width > 0, imageSize.height > 0, bounds.width > 0, bounds.height > 0 else {
                return bounds
            }
            let scale = min(bounds.width / imageSize.width, bounds.height / imageSize.height)
            let width = imageSize.width * scale
            let height = imageSize.height * scale
            return CGRect(
                x: bounds.midX - width / 2,
                y: bounds.midY - height / 2,
                width: width,
                height: height
            )
        }
    }
}

enum StreamRenderState: Equatable {
    case connecting
    case streaming
    case failed(String)
}

struct NativeH264StreamView: UIViewRepresentable {
    let url: URL
    let maskURL: URL
    let tap: (Double, Double) -> Void
    let gesture: (SimulatorGestureEvent) -> Void
    let multiTouch: (SimulatorMultiTouchEvent) -> Void
    let frameUpdate: (CGSize) -> Void
    let streamState: (StreamRenderState) -> Void

    func makeUIView(context: Context) -> NativeVideoSurfaceView {
        let view = NativeVideoSurfaceView()
        let tapRecognizer = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        let panRecognizer = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePan(_:)))
        let pinchRecognizer = UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handlePinch(_:)))
        panRecognizer.maximumNumberOfTouches = 1
        panRecognizer.delegate = context.coordinator
        pinchRecognizer.delegate = context.coordinator
        view.addGestureRecognizer(tapRecognizer)
        view.addGestureRecognizer(panRecognizer)
        view.addGestureRecognizer(pinchRecognizer)
        context.coordinator.configure(
            view: view,
            tap: tap,
            gesture: gesture,
            multiTouch: multiTouch,
            frameUpdate: frameUpdate,
            streamState: streamState
        )
        context.coordinator.start(url: url, maskURL: maskURL)
        return view
    }

    func updateUIView(_ view: NativeVideoSurfaceView, context: Context) {
        context.coordinator.configure(
            view: view,
            tap: tap,
            gesture: gesture,
            multiTouch: multiTouch,
            frameUpdate: frameUpdate,
            streamState: streamState
        )
        context.coordinator.start(url: url, maskURL: maskURL)
    }

    func dismantleUIView(_ view: NativeVideoSurfaceView, coordinator: Coordinator) {
        coordinator.stop()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    final class Coordinator: NSObject, URLSessionDataDelegate, UIGestureRecognizerDelegate {
        private weak var view: NativeVideoSurfaceView?
        private var session: URLSession?
        private var task: URLSessionDataTask?
        private var currentURL: URL?
        private var currentMaskURL: URL?
        private var maskTask: URLSessionDataTask?
        private var buffer = Data()
        private var bufferOffset = 0
        private var formatDescription: CMVideoFormatDescription?
        private var frameIndex: Int64 = 0
        private var videoSize: CGSize?
        private var didRenderVideo = false
        private struct QueuedSample {
            let buffer: CMSampleBuffer
            let receivedAt: Date
        }

        private var pendingSamples: [QueuedSample] = []
        private var pendingSampleHead = 0
        private var drainScheduled = false
        private var reconnectScheduled = false
        private var reconnectAttempts = 0
        private var lastPacketAt = Date.distantPast
        private var lastPacketDispatchTime: CFAbsoluteTime = 0
        private var watchdog: Timer?
        private let maximumPendingSampleCount = 45
        private let maximumDecoderLatency: TimeInterval = 0.75
        private var onTap: ((Double, Double) -> Void)?
        private var onGesture: ((SimulatorGestureEvent) -> Void)?
        private var onMultiTouch: ((SimulatorMultiTouchEvent) -> Void)?
        private var onFrame: ((CGSize) -> Void)?
        private var onState: ((StreamRenderState) -> Void)?
        private var lastMultiTouch: SimulatorMultiTouchEvent?

        func configure(
            view: NativeVideoSurfaceView,
            tap: @escaping (Double, Double) -> Void,
            gesture: @escaping (SimulatorGestureEvent) -> Void,
            multiTouch: @escaping (SimulatorMultiTouchEvent) -> Void,
            frameUpdate: @escaping (CGSize) -> Void,
            streamState: @escaping (StreamRenderState) -> Void
        ) {
            self.view = view
            self.onTap = tap
            self.onGesture = gesture
            self.onMultiTouch = multiTouch
            self.onFrame = frameUpdate
            self.onState = streamState
        }

        func start(url: URL, maskURL: URL) {
            guard currentURL != url else {
                loadMask(from: maskURL)
                return
            }
            stop()
            currentURL = url
            loadMask(from: maskURL)
            beginConnection(to: url, reportConnecting: true)
        }

        private func beginConnection(to url: URL, reportConnecting: Bool) {
            buffer.removeAll(keepingCapacity: true)
            bufferOffset = 0
            formatDescription = nil
            frameIndex = 0
            didRenderVideo = false
            pendingSamples.removeAll(keepingCapacity: true)
            pendingSampleHead = 0
            drainScheduled = false
            lastPacketAt = Date()
            lastPacketDispatchTime = 0
            if reportConnecting { onState?(.connecting) }

            let configuration = URLSessionConfiguration.ephemeral
            configuration.urlCache = nil
            configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            configuration.timeoutIntervalForRequest = 7 * 24 * 60 * 60
            configuration.timeoutIntervalForResource = 7 * 24 * 60 * 60
            configuration.httpMaximumConnectionsPerHost = 1
            let queue = OperationQueue()
            queue.maxConcurrentOperationCount = 1
            session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
            var request = URLRequest(url: url)
            request.timeoutInterval = 7 * 24 * 60 * 60
            request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            request.networkServiceType = .responsiveData
            request.setValue("no-cache, no-transform", forHTTPHeaderField: "Cache-Control")
            task = session?.dataTask(with: request)
            task?.resume()
            startWatchdog()
        }

        func stop() {
            watchdog?.invalidate()
            watchdog = nil
            task?.cancel()
            maskTask?.cancel()
            session?.invalidateAndCancel()
            task = nil
            session = nil
            currentURL = nil
            currentMaskURL = nil
            pendingSamples.removeAll()
            pendingSampleHead = 0
            buffer.removeAll(keepingCapacity: false)
            bufferOffset = 0
            drainScheduled = false
            reconnectScheduled = false
            reconnectAttempts = 0
            DispatchQueue.main.async { [weak self] in
                self?.view?.reset()
            }
        }

        private func loadMask(from url: URL) {
            guard currentMaskURL != url else { return }
            currentMaskURL = url
            maskTask?.cancel()
            maskTask = SimulatorFrameMaskLoader.load(from: url) { [weak self] image in
                self?.view?.setFrameMask(image)
            }
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard session === self.session else { return }
            buffer.append(data)
            let now = CFAbsoluteTimeGetCurrent()
            if now - lastPacketDispatchTime >= 0.25 {
                lastPacketDispatchTime = now
                DispatchQueue.main.async { [weak self] in self?.lastPacketAt = Date() }
            }
            while let packet = nextPacket() {
                handle(packet)
            }
            let unread = buffer.count - bufferOffset
            if unread <= 0 || unread > 16_000_000 {
                buffer.removeAll(keepingCapacity: true)
                bufferOffset = 0
            } else if bufferOffset >= 65_536 {
                let dropEnd = buffer.index(buffer.startIndex, offsetBy: bufferOffset)
                buffer.removeSubrange(buffer.startIndex..<dropEnd)
                bufferOffset = 0
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard session === self.session else { return }
            if let error, (error as NSError).code == NSURLErrorCancelled { return }
            DispatchQueue.main.async { [weak self] in
                self?.scheduleReconnect(reason: error?.localizedDescription ?? "Stream ended")
            }
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard let point = normalizedPoint(recognizer.location(in: view)) else { return }
            onTap?(point.x, point.y)
        }

        @objc func handlePan(_ recognizer: UIPanGestureRecognizer) {
            guard let point = normalizedPoint(recognizer.location(in: view)) else { return }
            let type: String
            switch recognizer.state {
            case .began: type = "begin"
            case .changed: type = "move"
            case .ended, .cancelled, .failed: type = "end"
            default: return
            }
            onGesture?(SimulatorGestureEvent(type: type, x: point.x, y: point.y))
        }

        @objc func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
            let type = gesturePhase(for: recognizer.state)
            guard let type else { return }
            if recognizer.numberOfTouches >= 2,
               let first = normalizedPoint(recognizer.location(ofTouch: 0, in: view)),
               let second = normalizedPoint(recognizer.location(ofTouch: 1, in: view)) {
                let event = SimulatorMultiTouchEvent(type: type, x1: first.x, y1: first.y, x2: second.x, y2: second.y)
                lastMultiTouch = event
                onMultiTouch?(event)
            } else if type == "end", let lastMultiTouch {
                onMultiTouch?(lastMultiTouch.ending())
            }
            if type == "end" { lastMultiTouch = nil }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }

        private func handle(_ packet: AVCCPacket) {
            switch packet.tag {
            case 0x01:
                guard let configuration = AVCConfiguration(data: packet.payload) else { return }
                formatDescription = configuration.makeFormatDescription()
                videoSize = formatDescription.map {
                    let dimensions = CMVideoFormatDescriptionGetDimensions($0)
                    return CGSize(width: Int(dimensions.width), height: Int(dimensions.height))
                }
                if let videoSize {
                    DispatchQueue.main.async { [weak self] in self?.onFrame?(videoSize) }
                }
            case 0x02, 0x03:
                guard let formatDescription,
                      let sampleBuffer = makeSampleBuffer(packet.payload, formatDescription: formatDescription) else { return }
                DispatchQueue.main.async { [weak self] in
                    self?.enqueue(sampleBuffer)
                }
            case 0x04:
                guard let rawImage = UIImage(data: packet.payload) else { return }
                let image = rawImage.preparingForDisplay() ?? rawImage
                DispatchQueue.main.async { [weak self] in
                    self?.view?.showSeed(image)
                    self?.onFrame?(image.size)
                    self?.onState?(.streaming)
                }
            default:
                break
            }
        }

        private func enqueue(_ sampleBuffer: CMSampleBuffer) {
            guard currentURL != nil else { return }
            pendingSamples.append(QueuedSample(buffer: sampleBuffer, receivedAt: Date()))
            drainSamples()
        }

        private func drainSamples() {
            guard let view, currentURL != nil else { return }
            if view.displayLayer.status == .failed {
                scheduleReconnect(reason: view.displayLayer.error?.localizedDescription ?? "Decoder failed")
                return
            }

            if decoderBacklogIsStale {
                scheduleReconnect(reason: "Decoder latency exceeded budget")
                return
            }

            while view.displayLayer.isReadyForMoreMediaData, pendingSampleHead < pendingSamples.count {
                view.displayLayer.enqueue(pendingSamples[pendingSampleHead].buffer)
                pendingSampleHead += 1
                reconnectAttempts = 0
                if !didRenderVideo {
                    didRenderVideo = true
                    view.showVideo()
                    onState?(.streaming)
                }
            }
            if pendingSampleHead >= pendingSamples.count {
                pendingSamples.removeAll(keepingCapacity: true)
                pendingSampleHead = 0
            } else if pendingSampleHead >= 32 {
                pendingSamples.removeFirst(pendingSampleHead)
                pendingSampleHead = 0
            }

            guard pendingSampleHead < pendingSamples.count, !drainScheduled else { return }
            drainScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.008) { [weak self] in
                guard let self else { return }
                drainScheduled = false
                drainSamples()
            }
        }

        private var decoderBacklogIsStale: Bool {
            let pendingCount = pendingSamples.count - pendingSampleHead
            guard pendingCount > 0 else { return false }
            let oldest = pendingSamples[pendingSampleHead]
            return pendingCount > maximumPendingSampleCount
                || Date().timeIntervalSince(oldest.receivedAt) > maximumDecoderLatency
        }

        private func startWatchdog() {
            watchdog?.invalidate()
            watchdog = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                guard let self, currentURL != nil else { return }
                if Date().timeIntervalSince(lastPacketAt) > 4 {
                    scheduleReconnect(reason: "Stream stalled")
                } else if view?.displayLayer.status == .failed {
                    scheduleReconnect(reason: view?.displayLayer.error?.localizedDescription ?? "Decoder failed")
                }
            }
        }

        private func scheduleReconnect(reason: String) {
            guard !reconnectScheduled, let url = currentURL else { return }
            reconnectScheduled = true
            reconnectAttempts += 1
            if reconnectAttempts > 6 {
                reconnectScheduled = false
                onState?(.failed(reason))
                return
            }

            watchdog?.invalidate()
            task?.cancel()
            session?.invalidateAndCancel()
            task = nil
            session = nil
            pendingSamples.removeAll(keepingCapacity: true)
            pendingSampleHead = 0
            drainScheduled = false
            view?.prepareForReconnect()

            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self, currentURL == url else { return }
                reconnectScheduled = false
                beginConnection(to: url, reportConnecting: false)
            }
        }

        private func makeSampleBuffer(_ data: Data, formatDescription: CMVideoFormatDescription) -> CMSampleBuffer? {
            var blockBuffer: CMBlockBuffer?
            guard CMBlockBufferCreateWithMemoryBlock(
                allocator: kCFAllocatorDefault,
                memoryBlock: nil,
                blockLength: data.count,
                blockAllocator: kCFAllocatorDefault,
                customBlockSource: nil,
                offsetToData: 0,
                dataLength: data.count,
                flags: 0,
                blockBufferOut: &blockBuffer
            ) == kCMBlockBufferNoErr,
            let blockBuffer else { return nil }

            let replaceStatus = data.withUnsafeBytes { bytes in
                CMBlockBufferReplaceDataBytes(
                    with: bytes.baseAddress!,
                    blockBuffer: blockBuffer,
                    offsetIntoDestination: 0,
                    dataLength: data.count
                )
            }
            guard replaceStatus == kCMBlockBufferNoErr else { return nil }

            var timing = CMSampleTimingInfo(
                duration: CMTime(value: 1, timescale: 60),
                presentationTimeStamp: CMTime(value: frameIndex, timescale: 60),
                decodeTimeStamp: .invalid
            )
            var sampleSize = data.count
            var sampleBuffer: CMSampleBuffer?
            let status = CMSampleBufferCreateReady(
                allocator: kCFAllocatorDefault,
                dataBuffer: blockBuffer,
                formatDescription: formatDescription,
                sampleCount: 1,
                sampleTimingEntryCount: 1,
                sampleTimingArray: &timing,
                sampleSizeEntryCount: 1,
                sampleSizeArray: &sampleSize,
                sampleBufferOut: &sampleBuffer
            )
            guard status == noErr, let sampleBuffer else { return nil }
            frameIndex += 1

            if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true),
               CFArrayGetCount(attachments) > 0 {
                let dictionary = unsafeBitCast(
                    CFArrayGetValueAtIndex(attachments, 0),
                    to: CFMutableDictionary.self
                )
                CFDictionarySetValue(
                    dictionary,
                    Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                    Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
                )
            }
            return sampleBuffer
        }

        private func nextPacket() -> AVCCPacket? {
            let unread = buffer.count - bufferOffset
            guard unread >= 5 else { return nil }
            let length = Int(buffer.readUInt32(at: bufferOffset))
            guard length >= 1 else {
                bufferOffset += 4
                return nil
            }
            guard unread >= 4 + length else { return nil }
            let tagIndex = buffer.index(buffer.startIndex, offsetBy: bufferOffset + 4)
            let payloadStart = buffer.index(after: tagIndex)
            let packetEnd = buffer.index(buffer.startIndex, offsetBy: bufferOffset + 4 + length)
            let tag = buffer[tagIndex]
            let payload = Data(buffer[payloadStart..<packetEnd])
            bufferOffset += 4 + length
            return AVCCPacket(tag: tag, payload: payload)
        }

        private func normalizedPoint(_ point: CGPoint) -> (x: Double, y: Double)? {
            guard let view else { return nil }
            let size = videoSize ?? view.seedImageView.image?.size ?? .zero
            guard size.width > 0, size.height > 0 else { return nil }
            let scale = min(view.bounds.width / size.width, view.bounds.height / size.height)
            let rect = CGRect(
                x: view.bounds.midX - size.width * scale / 2,
                y: view.bounds.midY - size.height * scale / 2,
                width: size.width * scale,
                height: size.height * scale
            )
            guard rect.contains(point) else { return nil }
            return (
                Double(min(max((point.x - rect.minX) / rect.width, 0), 1)),
                Double(min(max((point.y - rect.minY) / rect.height, 0), 1))
            )
        }
    }
}

private func gesturePhase(for state: UIGestureRecognizer.State) -> String? {
    switch state {
    case .began: "begin"
    case .changed: "move"
    case .ended, .cancelled, .failed: "end"
    default: nil
    }
}

private struct FrameMaskApplier {
    private let maskLayer = CALayer()
    private var frameMask: UIImage?
    private var cachedOrientedMask: UIImage?
    private var cachedMaskIsLandscape: Bool?

    mutating func set(_ image: UIImage?, on layer: CALayer, bounds: CGRect) {
        frameMask = image
        cachedOrientedMask = nil
        cachedMaskIsLandscape = nil
        apply(to: layer, bounds: bounds)
    }

    mutating func apply(to layer: CALayer, bounds: CGRect) {
        guard let frameMask else { layer.mask = nil; return }
        let isLandscape = bounds.width > bounds.height
        let image: UIImage
        if let cached = cachedOrientedMask, cachedMaskIsLandscape == isLandscape, bounds.width > 0, bounds.height > 0 {
            image = cached
        } else {
            image = frameMask.orientedFor(bounds: bounds)
            if bounds.width > 0, bounds.height > 0 {
                cachedOrientedMask = image
                cachedMaskIsLandscape = isLandscape
            }
        }
        maskLayer.frame = bounds
        if maskLayer.contents as AnyObject? !== image.cgImage { maskLayer.contents = image.cgImage }
        maskLayer.contentsGravity = .resizeAspectFill
        if layer.mask !== maskLayer { layer.mask = maskLayer }
    }
}

final class NativeVideoSurfaceView: UIView {
    let displayLayer = AVSampleBufferDisplayLayer()
    let seedImageView = UIImageView()
    private var maskApplier = FrameMaskApplier()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        clipsToBounds = true
        isUserInteractionEnabled = true
        seedImageView.contentMode = .scaleAspectFit
        seedImageView.clipsToBounds = true
        addSubview(seedImageView)
        displayLayer.videoGravity = .resizeAspect
        layer.addSublayer(displayLayer)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        seedImageView.frame = bounds
        displayLayer.frame = bounds
        maskApplier.apply(to: layer, bounds: bounds)
    }

    func showSeed(_ image: UIImage) {
        seedImageView.image = image
        seedImageView.isHidden = false
    }

    func showVideo() {
        seedImageView.isHidden = true
    }

    func reset() {
        seedImageView.image = nil
        seedImageView.isHidden = false
        displayLayer.flushAndRemoveImage()
    }

    func prepareForReconnect() {
        displayLayer.flushAndRemoveImage()
        seedImageView.isHidden = seedImageView.image == nil
    }

    func setFrameMask(_ image: UIImage?) {
        maskApplier.set(image, on: layer, bounds: bounds)
    }
}

final class MaskedSimulatorImageView: UIImageView {
    private var maskApplier = FrameMaskApplier()

    override func layoutSubviews() {
        super.layoutSubviews()
        maskApplier.apply(to: layer, bounds: bounds)
    }

    func setFrameMask(_ image: UIImage?) {
        maskApplier.set(image, on: layer, bounds: bounds)
    }
}

private enum SimulatorFrameMaskLoader {
    private static let cache = NSCache<NSURL, UIImage>()

    static func load(from url: URL, completion: @escaping (UIImage?) -> Void) -> URLSessionDataTask? {
        if let cached = cache.object(forKey: url as NSURL) {
            DispatchQueue.main.async { completion(cached) }
            return nil
        }
        let task = URLSession.shared.dataTask(with: url) { data, response, _ in
            guard let data,
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let image = renderPDF(data) else {
                DispatchQueue.main.async { completion(nil) }
                return
            }
            cache.setObject(image, forKey: url as NSURL)
            DispatchQueue.main.async { completion(image) }
        }
        task.resume()
        return task
    }

    private static func renderPDF(_ data: Data) -> UIImage? {
        guard let provider = CGDataProvider(data: data as CFData),
              let document = CGPDFDocument(provider),
              let page = document.page(at: 1) else { return nil }
        let mediaBox = page.getBoxRect(.mediaBox)
        guard mediaBox.width > 0, mediaBox.height > 0 else { return nil }
        let scale = min(1, 1600 / max(mediaBox.width, mediaBox.height))
        let size = CGSize(width: mediaBox.width * scale, height: mediaBox.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        return UIGraphicsImageRenderer(size: size, format: format).image { renderer in
            let context = renderer.cgContext
            context.clear(CGRect(origin: .zero, size: size))
            context.translateBy(x: 0, y: size.height)
            context.scaleBy(x: scale, y: -scale)
            context.drawPDFPage(page)
        }
    }
}

private extension UIImage {
    func orientedFor(bounds: CGRect) -> UIImage {
        let boundsIsLandscape = bounds.width > bounds.height
        let imageIsLandscape = size.width > size.height
        guard bounds.width > 0, bounds.height > 0, boundsIsLandscape != imageIsLandscape else { return self }
        guard let cgImage else { return self }
        let oriented = UIImage(cgImage: cgImage, scale: 1, orientation: .right)
        let outputSize = CGSize(width: size.height, height: size.width)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        return UIGraphicsImageRenderer(size: outputSize, format: format).image { _ in
            oriented.draw(in: CGRect(origin: .zero, size: outputSize))
        }
    }
}

private struct AVCCPacket {
    let tag: UInt8
    let payload: Data
}

private struct AVCConfiguration {
    let sps: Data
    let pps: Data
    let nalUnitHeaderLength: Int32

    init?(data: Data) {
        guard data.count >= 7, data[0] == 1 else { return nil }
        nalUnitHeaderLength = Int32((data[4] & 0x03) + 1)
        let spsCount = Int(data[5] & 0x1f)
        guard spsCount > 0 else { return nil }
        var offset = 6
        guard let sps = data.readLengthPrefixedUInt16(at: &offset) else { return nil }
        for _ in 1..<spsCount {
            guard data.readLengthPrefixedUInt16(at: &offset) != nil else { return nil }
        }
        guard offset < data.count else { return nil }
        let ppsCount = Int(data[offset])
        offset += 1
        guard ppsCount > 0,
              let pps = data.readLengthPrefixedUInt16(at: &offset) else { return nil }
        self.sps = sps
        self.pps = pps
    }

    func makeFormatDescription() -> CMVideoFormatDescription? {
        var description: CMFormatDescription?
        let status = sps.withUnsafeBytes { spsBytes in
            pps.withUnsafeBytes { ppsBytes in
                guard let spsBase = spsBytes.bindMemory(to: UInt8.self).baseAddress,
                      let ppsBase = ppsBytes.bindMemory(to: UInt8.self).baseAddress else {
                    return OSStatus(kCMFormatDescriptionError_InvalidParameter)
                }
                var pointers: [UnsafePointer<UInt8>] = [spsBase, ppsBase]
                var sizes = [sps.count, pps.count]
                return CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: kCFAllocatorDefault,
                    parameterSetCount: 2,
                    parameterSetPointers: &pointers,
                    parameterSetSizes: &sizes,
                    nalUnitHeaderLength: nalUnitHeaderLength,
                    formatDescriptionOut: &description
                )
            }
        }
        return status == noErr ? description : nil
    }
}

private extension Data {
    func readUInt32(at offset: Int) -> UInt32 {
        guard count >= offset + 4 else { return 0 }
        let i0 = index(startIndex, offsetBy: offset)
        let i1 = index(after: i0)
        let i2 = index(after: i1)
        let i3 = index(after: i2)
        return (UInt32(self[i0]) << 24)
            | (UInt32(self[i1]) << 16)
            | (UInt32(self[i2]) << 8)
            | UInt32(self[i3])
    }

    func readLengthPrefixedUInt16(at offset: inout Int) -> Data? {
        guard count >= offset + 2 else { return nil }
        let length = Int(self[offset]) << 8 | Int(self[offset + 1])
        offset += 2
        guard length > 0, count >= offset + length else { return nil }
        let result = Data(self[offset..<(offset + length)])
        offset += length
        return result
    }
}
