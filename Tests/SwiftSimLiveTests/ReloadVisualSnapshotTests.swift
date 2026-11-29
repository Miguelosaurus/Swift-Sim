#if DEBUG && canImport(MetalKit)
import CryptoKit
import Foundation
import MetalKit
import Testing
@testable import SwiftSimLive

// Synthetic phone screen and fixed ticks of the fast-receipt path from v0.6.13.
private enum OriginalReloadFrames {
    static let times: [Double] = [0.25, 0.75, 1.1, 1.5, 2.0, 2.75]
    static let size = CGSize(width: 402, height: 874)
    static let rows = 192
    static let columns = 88

    enum Failure: Error { case unavailable }

    // The v0.6.13 fast-receipt path: proof at time zero, one-second sweep,
    // then a 2.1-second wave using the pre-edit capture. Keep these inputs
    // independent of the production timeline and uniform setup.
    static func referenceUniforms(at time: Double) -> [SIMD4<Float>] {
        let elapsed = Float(time)
        let waveTime = time >= 1 ? Float(time - 1) : -1
        let aura = waveTime >= 0 ? Float(1) : min(1, Float(time / 0.2))
        var values: [SIMD4<Float>] = [
            SIMD4(402, 874, 55, elapsed),
            SIMD4(aura, waveTime, 2.1, 0),
            SIMD4(38, 18, 3.2, 2),
            SIMD4(min(1, elapsed), 56, 0, 0)
        ]
        let burst = exp(-elapsed * 1.6)
        for index in 0..<11 {
            let anchor = Float(index)
            let phase = anchor * 2.39996
            let drift = elapsed * (0.24 + 0.018 * anchor) + burst * sin(elapsed * 4) * 0.2
            values.append(SIMD4(402 * (0.5 + 0.46 * sin(drift + phase)),
                874 * (0.5 + 0.46 * cos(drift * 0.83 + phase * 1.37)), 0, 0))
        }
        return values
    }

    static func render(device: MTLDevice, frames: (MTLTexture, MTLTexture) -> [([SIMD4<Float>], MTLTexture)]) throws -> Data {
        let library = try device.makeLibrary(source: SwiftSimReloadShader.source, options: nil)
        let pipeline = MTLRenderPipelineDescriptor()
        pipeline.vertexFunction = library.makeFunction(name: "reloadVertex")
        pipeline.fragmentFunction = library.makeFunction(name: "reloadFragment")
        pipeline.colorAttachments[0].pixelFormat = .bgra8Unorm
        let state = try device.makeRenderPipelineState(descriptor: pipeline)
        let target = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm,
            width: columns, height: rows, mipmapped: false)
        target.storageMode = .shared
        target.usage = .renderTarget
        let picture = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm,
            width: columns, height: rows, mipmapped: false)
        picture.storageMode = .shared
        picture.usage = .shaderRead
        guard let output = device.makeTexture(descriptor: target), let image = device.makeTexture(descriptor: picture),
              let empty = device.makeTexture(descriptor: picture),
              let queue = device.makeCommandQueue() else { throw Failure.unavailable }
        let rectangle = MTLRegionMake2D(0, 0, columns, rows)
        let byteCount = columns * rows * 4
        var pattern = [UInt8]()
        pattern.reserveCapacity(byteCount)
        for y in 0..<rows {
            for x in 0..<columns {
                let ink = (x / 5 + y / 7) % 2 == 0
                pattern.append(contentsOf: [ink ? 20 : 230, UInt8(35 + x * 2), UInt8(20 + y), 255])
            }
        }
        image.replace(region: rectangle, mipmapLevel: 0, withBytes: pattern, bytesPerRow: columns * 4)
        empty.replace(region: rectangle, mipmapLevel: 0, withBytes: [UInt8](repeating: 0, count: byteCount),
            bytesPerRow: columns * 4)
        var result = Data()
        for (frame, texture) in frames(image, empty) {
            let pass = MTLRenderPassDescriptor()
            pass.colorAttachments[0].texture = output
            pass.colorAttachments[0].loadAction = .clear
            pass.colorAttachments[0].storeAction = .store
            guard let command = queue.makeCommandBuffer(),
                  let encoder = command.makeRenderCommandEncoder(descriptor: pass) else { throw Failure.unavailable }
            encoder.setRenderPipelineState(state)
            frame.withUnsafeBytes { encoder.setFragmentBytes($0.baseAddress!, length: $0.count, index: 0) }
            encoder.setFragmentTexture(texture, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
            command.commit()
            command.waitUntilCompleted()
            guard command.status == .completed else { throw Failure.unavailable }
            var pixels = [UInt8](repeating: 0, count: byteCount)
            output.getBytes(&pixels, bytesPerRow: columns * 4, from: rectangle, mipmapLevel: 0)
            result.append(contentsOf: pixels)
        }
        return result
    }
}

@Test
func approvedMetalShaderIsUnchanged() {
    let digest = SHA256.hash(data: Data(SwiftSimReloadShader.source.utf8))
        .map { String(format: "%02x", $0) }.joined()
    #expect(digest == "44f00bd31c7830d6895f92d4a125c1797c8c5894bcf5649885c8d1ca83e906b3")
}

@Test(.enabled(if: MTLCreateSystemDefaultDevice() != nil))
func progressAndRefractingRippleMatchOriginalPhoneFrames() throws {
    let device = try #require(MTLCreateSystemDefaultDevice())
    let state = SwiftSimDeliveryFeedbackState(requestID: UUID().uuidString,
        patchDigest: String(repeating: "a", count: 64), baselineRevision: 0,
        sequence: 4, phase: .refreshed, revision: 1)
    let input = SwiftSimReloadRenderInput(state: state, cornerRadius: 55, lightAppearance: false, active: true)
    // The archived shader is pinned by its hash above. Render the historical
    // and production frames with the same Metal backend so one GPU's pixel
    // encoding and shader math are not the expected output for every host.
    let rendered = try OriginalReloadFrames.render(device: device) { capture, fallback in
        var timeline = SwiftSimReloadVisualTimeline()
        var tick = 0
        return OriginalReloadFrames.times.flatMap { time in
            let target = Int((time * 60).rounded())
            var sample = timeline.sampled(at: Double(tick) / 60, ready: true, state: state)
            while tick < target {
                tick += 1
                sample = sample.timeline.sampled(at: Double(tick) / 60, ready: true, state: state)
            }
            timeline = sample.timeline
            var uniforms = [SIMD4<Float>](repeating: .zero, count: 15)
            let texture = SwiftSimReloadShader.fillPhoneFrame(&uniforms, size: OriginalReloadFrames.size,
                input: input, frame: sample.frame, elapsed: timeline.elapsed, capture: capture, fallback: fallback)
            return [(OriginalReloadFrames.referenceUniforms(at: time), capture), (uniforms, texture)]
        }
    }
    let bytesPerFrame = OriginalReloadFrames.columns * OriginalReloadFrames.rows * 4
    try #require(rendered.count == OriginalReloadFrames.times.count * 2 * bytesPerFrame)
    for (index, time) in OriginalReloadFrames.times.enumerated() {
        let start = index * 2 * bytesPerFrame
        let reference = rendered[start ..< start + bytesPerFrame]
        let actual = rendered[start + bytesPerFrame ..< start + 2 * bytesPerFrame]
        let differences = zip(actual, reference).map { abs(Int($0) - Int($1)) }
        // Permit small rounding differences between the two uniform calculations.
        #expect(differences.filter { $0 > 3 }.count <= bytesPerFrame / 200, "Visual snapshot at \(time) seconds")
        #expect(Double(differences.reduce(0, +)) / Double(bytesPerFrame) < 0.35, "Visual snapshot at \(time) seconds")
    }
}
#endif
