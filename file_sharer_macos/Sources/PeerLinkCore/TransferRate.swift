import Foundation

/// Match the website's estimator: recent payload bytes per second over 3 seconds,
/// with a separate time-weighted 5-second ETA. Time is monotonic milliseconds.
public struct TransferRate {
    public struct Sample {
        public let speed: Double
        public let eta: Double?
    }
    private struct Point {
        let time: Double
        let bytes: Int
    }
    private var points: [Point] = []
    private var average: Double?
    public init() {}
    public mutating func reset() { points = []; average = nil }

    public mutating func sample(time: Double, bytes: Int, total: Int) -> Sample? {
        let point = Point(time: time, bytes: bytes)
        guard let previous = points.last, bytes >= previous.bytes, time >= previous.time,
              time - previous.time <= 5000 else {
            points = [point]; average = nil
            return Sample(speed: 0, eta: nil)
        }
        let elapsed = time - previous.time
        guard elapsed >= 500 else { return nil }
        points.append(point)
        let cutoff = time - 3000
        while points.count > 2 && points[1].time <= cutoff { points.removeFirst() }
        let first = points[0], second = points[1]
        let start = max(first.time, cutoff)
        let startBytes = Double(first.bytes) + Double(second.bytes - first.bytes) * (start - first.time) / (second.time - first.time)
        let speed = max(0, (Double(bytes) - startBytes) * 1000 / (time - start))
        let intervalRate = Double(bytes - previous.bytes) * 1000 / elapsed
        let weight = 1 - exp(-elapsed / 5000)
        let smoothed = average.map { $0 + weight * (intervalRate - $0) } ?? intervalRate
        average = smoothed
        return Sample(speed: speed, eta: speed > 0 && smoothed > 0 ? Double(max(0, total - bytes)) / smoothed : nil)
    }

    public static func formatSpeed(_ bps: Double) -> String {
        if bps >= 1_000_000 { return String(format: "%.1f MB/s", bps / 1_000_000) }
        if bps >= 1000 { return String(format: "%.0f KB/s", bps / 1000) }
        return String(format: "%.0f B/s", bps)
    }
}
