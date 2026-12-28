package com.peerlink.backend.ops;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.lang.management.ManagementFactory;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.EnumMap;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.LongAdder;

/** Bounded-cardinality counters only. No invite, filename, IP, SDP, ICE or exception text. */
@Component
public class OpsMetrics {
    private static final Logger log = LoggerFactory.getLogger(OpsMetrics.class);
    public enum Event {
        CONNECTION_OPENED, CONNECTION_CLOSED, CONNECTION_REJECTED, CONNECTION_LEASE_EXPIRED, RATE_REJECTED,
        PROXY_HEADER_IGNORED, INVALID_MESSAGE, UNAUTHORIZED_MESSAGE, JOIN_REJECTED,
        ROOM_NOT_FOUND, ROOM_FULL, ROOM_CREATED, RECEIVER_JOINED, ROOM_RELEASED,
        RECEIVER_KICKED, REDIS_ERROR, RELAY_ERROR, NEGOTIATION_FAILURE, TRANSPORT_ERROR,
        HEARTBEAT_EXPIRED, CLEANUP_FAILURE, TURN_ISSUED, TURN_DENIED, TURN_ERROR
    }

    private final EnumMap<Event, LongAdder> counts = new EnumMap<>(Event.class);
    private final AtomicInteger connections = new AtomicInteger();
    private final AtomicInteger rooms = new AtomicInteger();
    private final AtomicBoolean draining = new AtomicBoolean();
    public OpsMetrics() {
        for (Event event : Event.values()) counts.put(event, new LongAdder());
    }
    public void record(Event event) { counts.get(event).increment(); }
    public long count(Event event) { return counts.get(event).sum(); }
    public void opened() { connections.incrementAndGet(); record(Event.CONNECTION_OPENED); }
    public void closed() { connections.decrementAndGet(); record(Event.CONNECTION_CLOSED); }
    public void roomCreated() { rooms.incrementAndGet(); record(Event.ROOM_CREATED); }
    public void roomReleased() { rooms.decrementAndGet(); record(Event.ROOM_RELEASED); }
    public int connections() { return connections.get(); }
    public int rooms() { return rooms.get(); }
    public boolean draining() { return draining.get(); }
    public boolean beginDrain() { return draining.compareAndSet(false, true); }

    private static String name(Event event) { return "peerlink_" + event.name().toLowerCase(Locale.ROOT) + "_total"; }
    private static double cpu() {
        var os = ManagementFactory.getOperatingSystemMXBean();
        if (os instanceof com.sun.management.OperatingSystemMXBean extended) {
            double load = extended.getProcessCpuLoad();
            if (load >= 0) return load;
        }
        return Double.NaN;
    }

    private static double cgroupValue(String v2, String v1) {
        for (String file : new String[]{v2, v1}) {
            try {
                long bytes = Long.parseLong(Files.readString(Path.of(file)).trim());
                // cgroup v1 represents "unlimited" with an extremely large sentinel.
                if (bytes >= 0 && bytes < (1L << 60)) return bytes;
            } catch (Exception ignored) { /* unsupported host or no memory limit */ }
        }
        return Double.NaN;
    }

    private static double containerUsed() {
        return cgroupValue("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes");
    }

    private static double containerLimit() {
        return cgroupValue("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes");
    }

    public String prometheus(boolean redisUp, boolean subscribed) {
        StringBuilder out = new StringBuilder();
        counts.forEach((event, count) -> out.append("# TYPE ").append(name(event)).append(" counter\n")
                .append(name(event)).append(' ').append(count.sum()).append('\n'));
        var heap = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage();
        gauge(out, "peerlink_connections", connections());
        gauge(out, "peerlink_sender_rooms", rooms());
        gauge(out, "peerlink_redis_up", redisUp ? 1 : 0);
        gauge(out, "peerlink_subscriber_up", subscribed ? 1 : 0);
        gauge(out, "peerlink_ready", redisUp && subscribed && !draining() ? 1 : 0);
        gauge(out, "peerlink_jvm_heap_used_bytes", heap.getUsed());
        gauge(out, "peerlink_jvm_heap_max_bytes", heap.getMax());
        gauge(out, "peerlink_process_cpu_ratio", cpu());
        gauge(out, "peerlink_container_memory_used_bytes", containerUsed());
        gauge(out, "peerlink_container_memory_limit_bytes", containerLimit());
        return out.toString();
    }

    private static void gauge(StringBuilder out, String name, double value) {
        out.append("# TYPE ").append(name).append(" gauge\n").append(name).append(' ')
                .append(Double.isNaN(value) ? "NaN" : Double.toString(value)).append('\n');
    }

    public void logSnapshot(boolean redisUp, boolean subscribed) {
        var heap = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage();
        var event = log.atInfo().addKeyValue("event", "operations_snapshot")
                .addKeyValue("connections", connections()).addKeyValue("sender_rooms", rooms())
                .addKeyValue("redis_up", redisUp).addKeyValue("subscriber_up", subscribed)
                .addKeyValue("draining", draining()).addKeyValue("heap_used_bytes", heap.getUsed())
                .addKeyValue("heap_max_bytes", heap.getMax()).addKeyValue("process_cpu_ratio", cpu())
                .addKeyValue("container_memory_used_bytes", containerUsed())
                .addKeyValue("container_memory_limit_bytes", containerLimit());
        counts.forEach((key, count) -> event.addKeyValue(name(key), count.sum()));
        event.log("PeerLink operations");
    }
}
