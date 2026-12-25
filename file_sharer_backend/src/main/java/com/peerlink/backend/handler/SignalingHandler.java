package com.peerlink.backend.handler;

import com.fasterxml.jackson.databind.JsonNode;
import com.peerlink.backend.config.RedisConfig;
import com.peerlink.backend.model.SignalingMessage;
import io.github.bucket4j.Bandwidth;
import io.github.bucket4j.Bucket;
import io.github.bucket4j.Refill;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import static com.peerlink.backend.handler.SignalingProtocol.JSON;

@Component
public class SignalingHandler extends TextWebSocketHandler {
    private static final Logger log = LoggerFactory.getLogger(SignalingHandler.class);
    private static final int MAX_TOTAL_CONNECTIONS = 300;
    private static final int MAX_CONNECTIONS_PER_IP = 20;
    private static final long MAX_SESSION_MILLIS = Duration.ofMinutes(3).toMillis();

    private record Binding(String code, String role) {}
    // Redis messages carry an exact server-issued connection ID, never a client-selected recipient.
    public record Relay(String target, SignalingMessage message) {}

    private static final class Connection {
        final String owner = UUID.randomUUID().toString();
        final WebSocketSession socket;
        final String ip;
        volatile long lastSeen = System.currentTimeMillis();
        final Bucket bucket = bucket(100);
        volatile Binding binding;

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
    private final Bucket globalBucket = bucket(3000);
    private final RoomRegistry rooms;
    private final StringRedisTemplate redis;
    private final boolean trustForwardedFor;

    public SignalingHandler(RoomRegistry rooms, StringRedisTemplate redis,
                            @Value("${peerlink.trust-forwarded-for:false}") boolean trustForwardedFor) {
        this.rooms = rooms;
        this.redis = redis;
        this.trustForwardedFor = trustForwardedFor;
        scheduler.scheduleAtFixedRate(() -> {
            long now = System.currentTimeMillis();
            sessions.values().forEach(connection -> {
                if (now - connection.lastSeen >= MAX_SESSION_MILLIS) {
                    close(connection.socket, new CloseStatus(1000, "Signaling heartbeat expired."));
                }
            });
        }, 15, 15, TimeUnit.SECONDS);
    }

    private static Bucket bucket(int capacity) {
        return Bucket.builder().addLimit(Bandwidth.classic(capacity,
                Refill.greedy(capacity, Duration.ofMinutes(1)))).build();
    }

    private String clientIp(WebSocketSession session) {
        if (trustForwardedFor) {
            // Enable only when a trusted, non-bypassable ingress sets the first forwarded IP (Render).
            String header = session.getHandshakeHeaders().getFirst("X-Forwarded-For");
            if (header != null) {
                String first = header.split(",", 2)[0].trim();
                if (first.length() <= 45 && first.matches("[0-9a-fA-F:.]+")
                        && (first.contains(":") || first.matches("\\d{1,3}(\\.\\d{1,3}){3}"))) {
                    try {
                        return InetAddress.getByName(first).getHostAddress();
                    } catch (Exception ignored) { /* use socket address */ }
                }
            }
        }
        InetSocketAddress addr = session.getRemoteAddress();
        return addr != null && addr.getAddress() != null ? addr.getAddress().getHostAddress() : "unknown";
    }

    private static String hashIp(String ip) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(ip.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        session.setTextMessageSizeLimit(SignalingProtocol.MAX_MESSAGE_BYTES);
        String ip = hashIp(clientIp(session));
        synchronized (admissionLock) {
            int count = ipCounts.getOrDefault(ip, 0);
            if (sessions.size() < MAX_TOTAL_CONNECTIONS && count < MAX_CONNECTIONS_PER_IP) {
                Connection connection = new Connection(session, ip);
                sessions.put(session.getId(), connection);
                owners.put(connection.owner, connection);
                ipCounts.put(ip, count + 1);
                return;
            }
        }
        close(session, new CloseStatus(1008, "Connection capacity exceeded."));
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        Connection connection = sessions.get(session.getId());
        if (connection == null) {
            close(session, CloseStatus.POLICY_VIOLATION);
            return;
        }
        synchronized (connection) {
            if (sessions.get(session.getId()) != connection || !session.isOpen()) return;
            if (!globalBucket.tryConsume(1) || !connection.bucket.tryConsume(1)) {
                close(connection.socket, new CloseStatus(1008, "Signaling rate limit exceeded."));
                return;
            }
            if (message.getPayloadLength() > SignalingProtocol.MAX_MESSAGE_BYTES
                    || message.getPayload().getBytes(StandardCharsets.UTF_8).length > SignalingProtocol.MAX_MESSAGE_BYTES) {
                close(connection.socket, CloseStatus.TOO_BIG_TO_PROCESS);
                return;
            }

            try {
                JsonNode root = JSON.readTree(message.getPayload());
                // Charge invalid join codes as well, before checking code/role syntax.
                if (root != null && "join".equals(root.path("type").asText())
                        && !rooms.allowJoinFromIp(connection.ip)) {
                    close(connection.socket, new CloseStatus(1008, "Join rate limit exceeded."));
                    return;
                }
                SignalingMessage incoming = SignalingProtocol.parse(root);
                if ("join".equals(incoming.type())) {
                    join(connection, incoming);
                    return;
                }
                Binding binding = connection.binding;
                if (binding == null || !binding.code().equals(incoming.code())
                        || !binding.role().equals(incoming.role())) {
                    close(connection.socket, new CloseStatus(1008, "Unauthorized signaling message."));
                    return;
                }

                connection.lastSeen = System.currentTimeMillis();
                if ("heartbeat".equals(incoming.type())) {
                    if (!rooms.refresh(binding.code(), binding.role(), connection.owner)) {
                        close(connection.socket, new CloseStatus(1008, "Room membership expired."));
                    }
                    return;
                }

                boolean kick = "kick_receiver".equals(incoming.type());
                String target = rooms.target(binding.code(), binding.role(), connection.owner, kick);
                if ("not_owner".equals(target)) {
                    close(connection.socket, new CloseStatus(1008, "Room membership expired or revoked."));
                    return;
                }
                if (target != null) {
                    SignalingMessage outgoing = kick
                            ? SignalingMessage.control("kicked", binding.code(), binding.role())
                            : new SignalingMessage(incoming.type(), binding.code(), binding.role(), incoming.payload());
                    publish(target, outgoing);
                }
            } catch (DataAccessException e) {
                log.warn("Redis unavailable during signaling");
                close(connection.socket, new CloseStatus(1013, "Signaling temporarily unavailable."));
            } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException e) {
                close(connection.socket, new CloseStatus(1008, "Invalid signaling message."));
            } catch (IOException e) {
                close(connection.socket, CloseStatus.SERVER_ERROR);
            }
        }
    }

    private void join(Connection connection, SignalingMessage message) throws IOException {
        if (connection.binding != null) {
            // A socket cannot change rooms or roles. Rotating an invite opens a new socket.
            close(connection.socket, new CloseStatus(1008, "Connection already joined."));
            return;
        }
        String code = message.code();
        String role = message.role();
        if (!rooms.allowJoinForRoom(code)) {
            close(connection.socket, new CloseStatus(1008, "Room join rate limit exceeded."));
            return;
        }

        if ("sender".equals(role)) {
            if (!rooms.claimSender(code, connection.owner)) {
                send(connection, SignalingMessage.control("code_taken", code, role));
                return;
            }
            connection.binding = new Binding(code, role);
            send(connection, SignalingMessage.control("room_created", code, role));
        } else {
            String result = rooms.claimReceiver(code, connection.owner);
            if ("room_not_found".equals(result) || "room_full".equals(result)) {
                send(connection, SignalingMessage.control(result, code, role));
                return;
            }
            if (result == null) {
                close(connection.socket, new CloseStatus(1013, "Signaling temporarily unavailable."));
                return;
            }
            connection.binding = new Binding(code, role);
            send(connection, SignalingMessage.control("room_joined", code, role));
            publish(result, SignalingMessage.control("join", code, role));
        }
    }

    private void send(Connection connection, SignalingMessage message) throws IOException {
        connection.socket.sendMessage(new TextMessage(JSON.writeValueAsString(message)));
    }

    private void publish(String target, SignalingMessage message) throws IOException {
        Long listeners = redis.convertAndSend(RedisConfig.SIGNALING_TOPIC,
                JSON.writeValueAsString(new Relay(target, message)));
        if (listeners == null || listeners == 0) {
            throw new org.springframework.data.redis.RedisConnectionFailureException("No signaling subscribers");
        }
    }

    public void handleRedisMessage(String raw) {
        try {
            Relay relay = JSON.readValue(raw, Relay.class);
            Connection connection = owners.get(relay.target());
            if (connection == null) return;
            synchronized (connection) {
                Binding binding = connection.binding;
                SignalingMessage message = relay.message();
                if (binding == null || message == null || !connection.socket.isOpen()
                        || !binding.code().equals(message.code()) || binding.role().equals(message.role())) return;
                send(connection, message);
                if ("kicked".equals(message.type())) {
                    // Invalidate the old local socket, not any future receiver of this room.
                    connection.binding = null;
                    close(connection.socket, new CloseStatus(1000, "Disconnected by sender."));
                }
            }
        } catch (Exception e) {
            // Never include signaling content, invite codes or credentials in logs.
            log.warn("Could not deliver a signaling relay");
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        Connection connection;
        synchronized (admissionLock) {
            connection = sessions.remove(session.getId());
            if (connection == null) return;
            owners.remove(connection.owner, connection);
            ipCounts.computeIfPresent(connection.ip, (key, count) -> count <= 1 ? null : count - 1);
        }
        synchronized (connection) {
            Binding binding = connection.binding;
            connection.binding = null;
            if (binding != null) {
                try {
                    rooms.release(binding.code(), binding.role(), connection.owner);
                } catch (DataAccessException e) {
                    log.warn("Redis unavailable during room cleanup; room lease will expire");
                }
            }
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        close(session, CloseStatus.SERVER_ERROR);
    }

    @PreDestroy
    public void shutdown() {
        scheduler.shutdownNow();
        sessions.values().forEach(connection -> close(connection.socket, CloseStatus.GOING_AWAY));
    }

    private static void close(WebSocketSession socket, CloseStatus status) {
        try {
            socket.close(status);
        } catch (IOException | RuntimeException ignored) {
            // The socket may already have been closed by its remote endpoint.
        }
    }
}
