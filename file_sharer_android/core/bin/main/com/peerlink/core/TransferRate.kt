package com.peerlink.core

import kotlin.math.exp

/** Website/macOS equivalent: recent 3-second payload rate and 5-second ETA smoothing. */
class TransferRate {
    data class Sample(val speed: Double, val eta: Double?)
    private data class Point(val time: Long, val bytes: Long)
    private val points = ArrayDeque<Point>()
    private var average: Double? = null
    fun reset() { points.clear(); average = null }
    fun sample(time: Long, bytes: Long, total: Long): Sample? {
        val previous = points.lastOrNull()
        val point = Point(time, bytes)
        if (previous == null || bytes < previous.bytes || time < previous.time || time - previous.time > 5000) {
            reset(); points.add(point); return Sample(0.0, null)
        }
        val elapsed = time - previous.time
        if (elapsed < 500) return null
        points.add(point)
        val cutoff = time - 3000
        while (points.size > 2 && points[1].time <= cutoff) points.removeFirst()
        val first = points[0]; val second = points[1]
        val start = maxOf(first.time, cutoff)
        val startBytes = first.bytes + (second.bytes - first.bytes).toDouble() * (start - first.time) / (second.time - first.time)
        val speed = maxOf(0.0, (bytes - startBytes) * 1000 / (time - start))
        val intervalRate = (bytes - previous.bytes).toDouble() * 1000 / elapsed
        val weight = 1 - exp(-elapsed / 5000.0)
        val smooth = average?.let { it + weight * (intervalRate - it) } ?: intervalRate
        average = smooth
        return Sample(speed, if (speed > 0 && smooth > 0) maxOf(0, total - bytes) / smooth else null)
    }
}
