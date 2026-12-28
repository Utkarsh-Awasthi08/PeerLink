package com.peerlink.backend.handler;

import com.fasterxml.jackson.databind.JsonNode;
import com.peerlink.backend.config.RedisConfig;
import com.peerlink.backend.model.SignalingMessage;
import com.peerlink.backend.ops.ClientIpResolver;
import com.peerlink.backend.ops.OpsMetrics;
import com.peerlink.backend.ops.RedisAbuseGuard;
import com.peerlink.backend.ops.ReadinessState;
import com.peerlink.backend.turn.CloudflareTurnService;
import com.peerlink.backend.turn.TurnQuota;
import io.github.bucket4j.Bandwidth;
import io.github.bucket4j.Bucket;
import io.github.bucket4j.Refill;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.*;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.*;

import static com.peerlink.backend.handler.SignalingProtocol.JSON;
import static com.peerlink.backend.ops.OpsMetrics.Event.*;

@Component
public class SignalingHandler extends TextWebSocketHandler {
    private static final Logger log = LoggerFactory.getLogger(SignalingHandler.class);
    private static final long MAX_SESSION_MILLIS = Duration.ofMinutes(3).toMillis();
    private static final CloseStatus UNAVAILABLE = new CloseStatus(1013, "Signaling temporarily unavailable.");
    private static final CloseStatus RESTARTING = new CloseStatus(1012, "Service restarting.");

    private record Binding(String code, String role) {}
    public record Relay(String target, SignalingMessage message) {}

    private static final class Connection {
        final String owner = UUID.randomUUID().toString();
        final WebSocketSession socket;
        final String ip;
        volatile long lastSeen = System.currentTimeMillis();
        final Bucket bucket = bucket(100);
        Binding binding;
        Binding pendingClaim;
        boolean leaseAttempted;
        boolean admitted;

        Connection(WebSocketSession socket, String ip) {
            this.socket = new ConcurrentWebSocketSessionDecorator(socket, 5000, 256 * 1024);
            this.ip = ip;
        }
    }

    private final ConcurrentHashMap<String, Connection> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Connection> owners = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Integer> ipCounts = new ConcurrentHashMap<>();
    private final Object admissionLock = new Object();
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final Bucket localBucket = bucket(3000);
    private final Bucket localOpenBucket = bucket(600);
    private final RoomRegistry rooms;
    private final StringRedisTemplate redis;
    private final RedisAbuseGuard guard;
    private final ClientIpResolver ips;
    private final OpsMetrics metrics;
    private final ReadinessState readiness;
    private final CloudflareTurnService turn;
    private final TurnQuota turnQuota;

    public SignalingHandler(RoomRegistry rooms, StringRedisTemplate redis, RedisAbuseGuard guard,
                            ClientIpResolver ips, OpsMetrics metrics, ReadinessState readiness,
                            CloudflareTurnService turn, TurnQuota turnQuota) {
        this.rooms = rooms;
        this.redis = redis;
        this.guard = guard;
        this.ips = ips;
        this.metrics = metrics;
        this.readiness = readiness;
        this.turn = turn;
        this.turnQuota = turnQuota;
        scheduler.scheduleWithFixedDelay(() -> {
            long now = System.currentTimeMillis();
            sessions.values().forEach(connection -> {
                if (now - connection.lastSeen >= MAX_SESSION_MILLIS) {
                    synchronized (connection) {
                        if (now - connection.lastSeen >= MAX_SESSION_MILLIS && current(connection)) {
                            metrics.record(HEARTBEAT_EXPIRED);
                            terminate(connection, new CloseStatus(1000, "Signaling heartbeat expired."));
                        }
                    }
                }
            });
        }, 15, 15, TimeUnit.SECONDS);
    }

    private static Bucket bucket(int capacity) {
        return Bucket.builder().addLimit(Bandwidth.classic(capacity,
                Refill.greedy(capacity, Duration.ofMinutes(1)))).build();
    }

    private static String hashSecret(String secret) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(secret.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        session.setTextMessageSizeLimit(SignalingProtocol.MAX_MESSAGE_BYTES);
        // A known outage must not turn every incoming upgrade into another slow Redis probe.
        if (!readiness.ready()) {
            metrics.record(CONNECTION_REJECTED);
            close(session, metrics.draining() ? RESTARTING : UNAVAILABLE);
            return;
        }
        // Reserve local capacity while the distributed admission request is in flight.
        Connection connection = null;
        synchronized (admissionLock) {
            if (!metrics.draining() && sessions.size() < RedisAbuseGuard.CONNECTION_LIMIT
                    && localOpenBucket.tryConsume(1)) {
                var resolution = ips.resolve(session);
                if (resolution.ignoredForwarding()) metrics.record(PROXY_HEADER_IGNORED);
                String ip = hashSecret(resolution.address());
                int count = ipCounts.getOrDefault(ip, 0);
                if (count < RedisAbuseGuard.IP_CONNECTION_LIMIT) {
                    connection = new Connection(session, ip);
                    sessions.put(session.getId(), connection);
                    owners.put(connection.owner, connection);
                    ipCounts.put(ip, count + 1);
                    metrics.opened();
                }
            }
        }
        if (connection == null) {
            metrics.record(CONNECTION_REJECTED);
            close(session, metrics.draining() ? RESTARTING : new CloseStatus(1008, "Connection capacity exceeded."));
            return;
        }
        synchronized (connection) {
            if (!current(connection)) return;
            if (metrics.draining()) { terminate(connection, RESTARTING); return; }
            try {
                connection.leaseAttempted = true; // even a timed-out Redis command may have executed
                if (!guard.admit(connection.ip, connection.owner)) {
                    connection.leaseAttempted = false; // definitive denial created no lease
                    reject(connection, CONNECTION_REJECTED, new CloseStatus(1008, "Connection capacity exceeded."));
                    return;
                }
                connection.admitted = true;
                if (metrics.draining() || !session.isOpen()) terminate(connection, RESTARTING);
            } catch (DataAccessException e) { redisUnavailable(connection); }
        }
    }

    private boolean current(Connection connection) {
        return sessions.get(connection.socket.getId()) == connection;
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        Connection connection = sessions.get(session.getId());
        if (connection == null) { close(session, CloseStatus.POLICY_VIOLATION); return; }
        synchronized (connection) {
            if (!current(connection) || !session.isOpen()) return;
            if (metrics.draining()) { terminate(connection, RESTARTING); return; }
            if (!connection.admitted) { terminate(connection, UNAVAILABLE); return; }
            if (!localBucket.tryConsume(1) || !connection.bucket.tryConsume(1)) {
                reject(connection, RATE_REJECTED, new CloseStatus(1008, "Signaling rate limit exceeded."));
                return;
            }

            try {
                // Charge even malformed/oversized traffic, across all backend instances.
                var decision = guard.charge(connection.ip, connection.owner);
                if (decision == RedisAbuseGuard.Decision.EXPIRED) {
                    reject(connection, CONNECTION_LEASE_EXPIRED, new CloseStatus(1013, "Connection lease expired; reconnect."));
                    return;
                }
                if (decision != RedisAbuseGuard.Decision.ALLOWED) {
                    reject(connection, RATE_REJECTED, new CloseStatus(1008, "Signaling rate limit exceeded."));
                    return;
                }
                if (message.getPayloadLength() > SignalingProtocol.MAX_MESSAGE_BYTES
                        || message.getPayload().getBytes(StandardCharsets.UTF_8).length > SignalingProtocol.MAX_MESSAGE_BYTES) {
                    reject(connection, INVALID_MESSAGE, CloseStatus.TOO_BIG_TO_PROCESS);
                    return;
                }
                JsonNode root = JSON.readTree(message.getPayload());
                if (root != null && "join".equals(root.path("type").asText())
                        && !rooms.allowJoinFromIp(connection.ip)) {
                    reject(connection, JOIN_REJECTED, new CloseStatus(1008, "Join rate limit exceeded."));
                    return;
                }
                if (root != null && "join".equals(root.path("type").asText())
                        && !SignalingProtocol.validCode(root.path("code").asText())) metrics.record(JOIN_REJECTED);
                SignalingMessage incoming = SignalingProtocol.parse(root);
                if ("join".equals(incoming.type())) {
                    join(connection, incoming);
                    return;
                }
                Binding binding = connection.binding;
                if (binding == null || !binding.code().equals(incoming.code())
                        || !binding.role().equals(incoming.role())) {
                    reject(connection, UNAUTHORIZED_MESSAGE, new CloseStatus(1008, "Unauthorized signaling message."));
                    return;
                }

                connection.lastSeen = System.currentTimeMillis();
                if ("heartbeat".equals(incoming.type()) || "negotiation_failed".equals(incoming.type())) {
                    if (!rooms.refresh(binding.code(), binding.role(), connection.owner)) {
                        reject(connection, UNAUTHORIZED_MESSAGE, new CloseStatus(1008, "Room membership expired."));
                    } else if ("negotiation_failed".equals(incoming.type())) {
                        // A bounded, authenticated client report; never relay arbitrary telemetry.
                        metrics.record(NEGOTIATION_FAILURE);
                    }
                    return;
                }

                if ("turn_request".equals(incoming.type())) {
                    issueTurn(connection, binding, incoming.payload().intValue());
                    return;
                }

                boolean kick = "kick_receiver".equals(incoming.type());
                String target = rooms.target(binding.code(), binding.role(), connection.owner, kick);
                if ("not_owner".equals(target)) {
                    reject(connection, UNAUTHORIZED_MESSAGE, new CloseStatus(1008, "Room membership expired or revoked."));
                    return;
                }
                if (target != null) {
                    SignalingMessage outgoing = kick
                            ? SignalingMessage.control("kicked", binding.code(), binding.role())
                            : new SignalingMessage(incoming.type(), binding.code(), binding.role(), incoming.payload());
                    if (kick) metrics.record(RECEIVER_KICKED);
                    publish(target, outgoing);
                } else if ("offer".equals(incoming.type()) || "answer".equals(incoming.type())) {
                    metrics.record(RELAY_ERROR);
                }
            } catch (DataAccessException e) {
                redisUnavailable(connection);
            } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException e) {
                reject(connection, INVALID_MESSAGE, new CloseStatus(1008, "Invalid signaling message."));
            } catch (IOException e) {
                reject(connection, TRANSPORT_ERROR, CloseStatus.SERVER_ERROR);
            }
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) {
        Connection connection = sessions.get(session.getId());
        if (connection != null) reject(connection, INVALID_MESSAGE, CloseStatus.NOT_ACCEPTABLE);
        else close(session, CloseStatus.NOT_ACCEPTABLE);
    }

    private void join(Connection connection, SignalingMessage message) throws IOException {
        if (connection.binding != null) {
            reject(connection, JOIN_REJECTED, new CloseStatus(1008, "Connection already joined."));
            return;
        }
        String code = message.code();
        String role = message.role();
        if (!rooms.allowJoinForRoom(code)) {
            reject(connection, JOIN_REJECTED, new CloseStatus(1008, "Room join rate limit exceeded."));
            return;
        }

        connection.pendingClaim = new Binding(code, role);
        JsonNode payload = message.payload();
        String tokenHash = payload == null ? "" : hashSecret(payload.get("reconnectToken").textValue());
        int attempt = payload == null ? 0 : payload.get("attempt").intValue();
        boolean resume = payload != null && payload.get("resume").booleanValue();
        if ("sender".equals(role)) {
            String result = payload == null
                    ? (rooms.claimSender(code, connection.owner) ? "claimed" : "code_taken")
                    : rooms.claimSender(code, connection.owner, tokenHash, attempt, resume);
            if (result == null) { redisUnavailable(connection); return; }
            if (!"claimed".equals(result)) {
                connection.pendingClaim = null;
                metrics.record(JOIN_REJECTED);
                send(connection, SignalingMessage.control(result, code, role));
                return;
            }
            connection.binding = connection.pendingClaim;
            connection.pendingClaim = null;
            connection.lastSeen = System.currentTimeMillis();
            metrics.roomCreated();
            send(connection, joinedMessage("room_created", code, role));
        } else {
            String result = payload == null ? rooms.claimReceiver(code, connection.owner)
                    : rooms.claimReceiver(code, connection.owner, tokenHash, attempt, resume);
            if ("room_not_found".equals(result) || "room_full".equals(result) || "resume_rejected".equals(result)) {
                connection.pendingClaim = null;
                metrics.record("room_not_found".equals(result) ? ROOM_NOT_FOUND : "room_full".equals(result) ? ROOM_FULL : JOIN_REJECTED);
                send(connection, SignalingMessage.control(result, code, role));
                return;
            }
            if (result == null) { redisUnavailable(connection); return; }
            connection.binding = connection.pendingClaim;
            connection.pendingClaim = null;
            connection.lastSeen = System.currentTimeMillis();
            metrics.record(RECEIVER_JOINED);
            send(connection, joinedMessage("room_joined", code, role));
            publish(result, SignalingMessage.control("join", code, role));
        }
    }

    private SignalingMessage joinedMessage(String type, String code, String role) {
        // Advertise capability so new clients can also connect to an older or unconfigured backend.
        return new SignalingMessage(type, code, role, turn.enabled()
                ? JSON.createObjectNode().put("turnEnabled", true) : null);
    }

    private void issueTurn(Connection connection, Binding binding, int requestId) throws IOException {
        String target = rooms.target(binding.code(), binding.role(), connection.owner, false);
        if ("not_owner".equals(target)) {
            reject(connection, UNAUTHORIZED_MESSAGE, new CloseStatus(1008, "Room membership expired or revoked."));
            return;
        }
        var payload = JSON.createObjectNode().put("requestId", requestId);
        if (!turn.enabled() || target == null || !turnQuota.allow(connection.ip, binding.code())) {
            metrics.record(TURN_DENIED);
        } else {
            var servers = turn.generate();
            if (servers == null) {
                metrics.record(TURN_ERROR);
            } else {
                // A kick or room replacement can race the provider request, particularly across instances.
                String stillTarget = rooms.target(binding.code(), binding.role(), connection.owner, false);
                if ("not_owner".equals(stillTarget)) {
                    reject(connection, UNAUTHORIZED_MESSAGE, new CloseStatus(1008, "Room membership expired or revoked."));
                    return;
                }
                if (target.equals(stillTarget) && connection.socket.isOpen() && current(connection)) {
                    payload.set("iceServers", servers);
                    metrics.record(TURN_ISSUED);
                } else metrics.record(TURN_DENIED);
            }
        }
        // Private response to the requesting socket, never published through Redis.
        send(connection, new SignalingMessage("turn_response", binding.code(), binding.role(), payload));
    }

    private void send(Connection connection, SignalingMessage message) throws IOException {
        connection.socket.sendMessage(new TextMessage(JSON.writeValueAsString(message)));
    }

    private void publish(String target, SignalingMessage message) throws IOException {
        Long listeners = redis.convertAndSend(RedisConfig.SIGNALING_TOPIC,
                JSON.writeValueAsString(new Relay(target, message)));
        if (listeners == null || listeners == 0) {
            metrics.record(RELAY_ERROR);
            throw new org.springframework.data.redis.RedisConnectionFailureException("No signaling subscribers");
        }
    }

    public void handleRedisMessage(String raw) {
        Connection connection = null;
        try {
            Relay relay = JSON.readValue(raw, Relay.class);
            connection = owners.get(relay.target());
            if (connection == null) return;
            synchronized (connection) {
                Binding binding = connection.binding;
                SignalingMessage message = relay.message();
                if (!current(connection) || binding == null || message == null || !connection.socket.isOpen()
                        || !binding.code().equals(message.code()) || binding.role().equals(message.role())) return;
                send(connection, message);
                if ("kicked".equals(message.type())) {
                    terminate(connection, new CloseStatus(1000, "Disconnected by sender."));
                }
            }
        } catch (Exception e) {
            metrics.record(RELAY_ERROR);
            if (connection != null) terminate(connection, CloseStatus.SERVER_ERROR);
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        Connection connection = sessions.get(session.getId());
        if (connection == null) return;
        if (status.getCode() == 1006 || status.getCode() == 1011) metrics.record(TRANSPORT_ERROR);
        terminate(connection, null);
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        Connection connection = sessions.get(session.getId());
        if (connection != null) reject(connection, TRANSPORT_ERROR, CloseStatus.SERVER_ERROR);
        else close(session, CloseStatus.SERVER_ERROR);
    }

    private void reject(Connection connection, OpsMetrics.Event event, CloseStatus status) {
        metrics.record(event);
        terminate(connection, status);
    }

    private void redisUnavailable(Connection connection) {
        metrics.record(REDIS_ERROR);
        terminate(connection, UNAVAILABLE);
    }

    /** Idempotent teardown even if the container never invokes afterConnectionClosed. */
    private void terminate(Connection connection, CloseStatus status) {
        synchronized (connection) {
            synchronized (admissionLock) {
                if (!sessions.remove(connection.socket.getId(), connection)) return;
                owners.remove(connection.owner, connection);
                ipCounts.computeIfPresent(connection.ip, (key, count) -> count <= 1 ? null : count - 1);
                metrics.closed();
            }
            Binding binding = connection.binding != null ? connection.binding : connection.pendingClaim;
            boolean countedSender = connection.binding != null && "sender".equals(connection.binding.role());
            connection.binding = null;
            connection.pendingClaim = null;
            // During an outage, tell the browser promptly rather than waiting for failed cleanup commands.
            boolean retryable = status != null && status.getCode() == 1013;
            if (retryable) close(connection.socket, status);
            // Release ownership before notifying the browser so a replacement can claim promptly.
            if (binding != null) {
                if (countedSender) metrics.roomReleased();
                try { rooms.release(binding.code(), binding.role(), connection.owner); }
                catch (RuntimeException e) { metrics.record(REDIS_ERROR); metrics.record(CLEANUP_FAILURE); }
            }
            if (connection.leaseAttempted) {
                try { guard.release(connection.ip, connection.owner); }
                catch (RuntimeException e) { metrics.record(REDIS_ERROR); metrics.record(CLEANUP_FAILURE); }
            }
            if (status != null && !retryable) close(connection.socket, status);
        }
    }

    @EventListener(ContextClosedEvent.class)
    @PreDestroy
    public void shutdown() {
        if (!metrics.beginDrain()) return;
        scheduler.shutdownNow();
        List<Connection> remaining;
        synchronized (admissionLock) { remaining = List.copyOf(sessions.values()); }
        log.atInfo().addKeyValue("event", "shutdown_started").addKeyValue("connections", remaining.size()).log("Draining signaling");
        // Cleanup while Redis is still available, not after its Spring bean is destroyed.
        // Parallel, bounded work avoids 300 serial network round trips during a deployment.
        ExecutorService workers = Executors.newFixedThreadPool(16, task -> {
            Thread thread = new Thread(task, "signaling-drain");
            thread.setDaemon(true);
            return thread;
        });
        remaining.forEach(connection -> workers.submit(() -> terminate(connection, RESTARTING)));
        workers.shutdown();
        boolean finished = false;
        try { finished = workers.awaitTermination(25, TimeUnit.SECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        finally { if (!finished) { workers.shutdownNow(); metrics.record(CLEANUP_FAILURE); } }
        log.atInfo().addKeyValue("event", "shutdown_finished").addKeyValue("drain_complete", finished)
                .addKeyValue("cleanup_failures", metrics.count(CLEANUP_FAILURE)).log("Signaling drain result");
    }

    private static void close(WebSocketSession socket, CloseStatus status) {
        try { socket.close(status); }
        catch (IOException | RuntimeException ignored) { /* already closed */ }
    }
}
