package com.peerlink.backend;

import com.peerlink.backend.controller.HealthController;
import com.peerlink.backend.controller.MetricsController;
import com.peerlink.backend.handler.RoomRegistry;
import com.peerlink.backend.turn.CloudflareTurnService;
import com.peerlink.backend.turn.TurnQuota;
import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.handler.SignalingProtocol;
import com.peerlink.backend.ops.*;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.http.HttpHeaders;
import org.springframework.web.socket.*;
import java.net.InetSocketAddress;

import static com.peerlink.backend.ops.OpsMetrics.Event.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class OperationsTest {
    private WebSocketSession socket(String id, String ip, String... forwarded) {
        var socket = mock(WebSocketSession.class);
        var headers = new HttpHeaders();
        for (String value : forwarded) headers.add("X-Forwarded-For", value);
        when(socket.getId()).thenReturn(id);
        when(socket.isOpen()).thenReturn(true);
        when(socket.getRemoteAddress()).thenReturn(new InetSocketAddress(ip, 12345));
        when(socket.getHandshakeHeaders()).thenReturn(headers);
        return socket;
    }

    @Test void directClientsCannotSpoofTheirIp() {
        var resolver = new ClientIpResolver("10.12.1.0/24");
        var result = resolver.resolve(socket("s", "198.51.100.5", "203.0.113.5"));
        assertEquals("198.51.100.5", result.address());
        assertTrue(result.ignoredForwarding());
    }

    @Test void trustedChainStopsAtNearestUntrustedHopAndIgnoresSpoofedPrefix() {
        var resolver = new ClientIpResolver("10.12.1.0/24,192.0.2.0/24");
        var result = resolver.resolve(socket("s", "10.12.1.7", "203.0.113.9, 198.51.100.5, 192.0.2.4"));
        assertEquals("198.51.100.5", result.address());
        assertFalse(result.ignoredForwarding());
    }

    @Test void malformedOrDuplicateHeadersAndMissingConfigFailSafe() {
        var resolver = new ClientIpResolver("10.12.1.0/24");
        assertEquals("10.12.1.7", resolver.resolve(socket("s", "10.12.1.7", "not-a-host")).address());
        assertEquals("10.12.1.7", resolver.resolve(socket("s", "10.12.1.7", "203.0.113.1", "203.0.113.2")).address());
        assertEquals("10.12.1.7", new ClientIpResolver("").resolve(socket("s", "10.12.1.7", "203.0.113.1")).address());
        assertThrows(IllegalArgumentException.class, () -> new ClientIpResolver("0.0.0.0/0"));
        assertThrows(IllegalArgumentException.class, () -> new ClientIpResolver("example.org/24"));
        assertThrows(IllegalArgumentException.class, () -> new ClientIpResolver("::/0"));
    }

    @Test void ipv6TrustedProxyResolvesNumericClient() {
        var resolver = new ClientIpResolver("2001:db8:1::/48");
        var result = resolver.resolve(socket("s", "2001:db8:1::7", "2001:db8:2::5"));
        assertFalse(result.ignoredForwarding());
        assertEquals("2001:db8:2:0:0:0:0:5", result.address());
    }

    private static class Fixture implements AutoCloseable {
        final RoomRegistry rooms = mock(RoomRegistry.class);
        final StringRedisTemplate redis = mock(StringRedisTemplate.class);
        final RedisAbuseGuard guard = mock(RedisAbuseGuard.class);
        final OpsMetrics metrics = new OpsMetrics();
        final ReadinessState readiness = mock(ReadinessState.class);
        final SignalingHandler handler = new SignalingHandler(rooms, redis, guard, new ClientIpResolver(""), metrics, readiness, mock(CloudflareTurnService.class),mock(TurnQuota.class));
        Fixture() {
            when(readiness.ready()).thenReturn(true);
            when(guard.admit(anyString(), anyString())).thenReturn(true);
            when(guard.charge(anyString(), anyString())).thenReturn(RedisAbuseGuard.Decision.ALLOWED);
            when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
            when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
            when(rooms.claimSender(anyString(), anyString())).thenReturn(true);
            when(rooms.refresh(anyString(), anyString(), anyString())).thenReturn(true);
        }
        void message(WebSocketSession socket, String type) throws Exception {
            handler.handleMessage(socket, new TextMessage("{\"type\":\""+type+"\",\"code\":\"aaaaaaaaaa\",\"role\":\"sender\"}"));
        }
        @Override public void close() { handler.shutdown(); }
    }

    @Test void distributedAdmissionDenialDoesNotCreateLocalSession() throws Exception {
        try (var f = new Fixture()) {
            when(f.guard.admit(anyString(), anyString())).thenReturn(false);
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            verify(s).close(new CloseStatus(1008, "Connection capacity exceeded."));
            assertEquals(0, f.metrics.connections());
            assertEquals(1, f.metrics.count(CONNECTION_REJECTED));
            f.message(s, "join");
            verifyNoInteractions(f.rooms);
        }
    }

    @Test void knownUnreadyServiceRejectsWithoutAdditionalRedisCommands() throws Exception {
        try (var f = new Fixture()) {
            when(f.readiness.ready()).thenReturn(false);
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            verify(s).close(new CloseStatus(1013, "Signaling temporarily unavailable."));
            verifyNoInteractions(f.guard, f.rooms);
        }
    }

    @Test void redisOutageFailsClosedAndAttemptsOwnerCleanup() throws Exception {
        try (var f = new Fixture()) {
            when(f.guard.admit(anyString(), anyString())).thenThrow(new RedisConnectionFailureException("secret"));
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            verify(s).close(new CloseStatus(1013, "Signaling temporarily unavailable."));
            verify(f.guard).release(anyString(), anyString());
            assertEquals(1, f.metrics.count(REDIS_ERROR));
            assertEquals(0, f.metrics.connections());
        }
    }

    @Test void sharedMessageLimitStopsBeforeParsingOrRelaying() throws Exception {
        try (var f = new Fixture()) {
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            when(f.guard.charge(anyString(), anyString())).thenReturn(RedisAbuseGuard.Decision.RATE_LIMITED);
            f.message(s, "join");
            verifyNoInteractions(f.rooms);
            verify(f.guard).release(anyString(), anyString());
            assertEquals(1, f.metrics.count(RATE_REJECTED));
        }
    }

    @Test void expiredDistributedLeaseRequestsReconnectInsteadOfPolicyRejection() throws Exception {
        try (var f = new Fixture()) {
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            when(f.guard.charge(anyString(), anyString())).thenReturn(RedisAbuseGuard.Decision.EXPIRED);
            f.message(s, "join");
            verify(s).close(new CloseStatus(1013, "Connection lease expired; reconnect."));
            verifyNoInteractions(f.rooms);
            assertEquals(1, f.metrics.count(CONNECTION_LEASE_EXPIRED));
            assertEquals(0, f.metrics.count(RATE_REJECTED));
        }
    }

    @Test void shutdownReleasesBothClaimsOnceEvenWithoutCloseCallback() throws Exception {
        try (var f = new Fixture()) {
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            f.message(s, "join");
            assertEquals(1, f.metrics.rooms());
            f.handler.shutdown();
            assertTrue(f.metrics.draining());
            assertEquals(0, f.metrics.rooms());
            assertEquals(0, f.metrics.connections());
            verify(f.rooms).release(eq("aaaaaaaaaa"), eq("sender"), anyString());
            verify(f.guard).release(anyString(), anyString());
            verify(s).close(new CloseStatus(1012, "Service restarting."));
            f.handler.afterConnectionClosed(s, CloseStatus.NORMAL);
            f.handler.shutdown();
            verify(f.rooms, times(1)).release(anyString(), anyString(), anyString());
            verify(f.guard, times(1)).release(anyString(), anyString());
            var next = socket("b", "127.0.0.1");
            f.handler.afterConnectionEstablished(next);
            verify(next).close(new CloseStatus(1012, "Service restarting."));
            verify(f.guard, times(1)).admit(anyString(), anyString());
        }
    }

    @Test void ambiguousRoomClaimStillAttemptsOwnerSafeRelease() throws Exception {
        try (var f = new Fixture()) {
            when(f.rooms.claimSender(anyString(), anyString())).thenThrow(new RedisConnectionFailureException("timeout"));
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s);
            f.message(s, "join");
            verify(f.rooms).release(eq("aaaaaaaaaa"), eq("sender"), anyString());
            verify(f.guard).release(anyString(), anyString());
            assertEquals(0, f.metrics.rooms());
        }
    }

    @Test void cleanupFailureDoesNotPreventSocketCloseOrOtherClaimRelease() throws Exception {
        try (var f = new Fixture()) {
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s); f.message(s, "join");
            doThrow(new RedisConnectionFailureException("timeout")).when(f.rooms).release(anyString(), anyString(), anyString());
            f.handler.shutdown();
            verify(f.guard).release(anyString(), anyString());
            verify(s).close(new CloseStatus(1012, "Service restarting."));
            assertEquals(1, f.metrics.count(CLEANUP_FAILURE));
        }
    }

    @Test void negotiationReportRequiresMembershipAndIsNeverRelayed() throws Exception {
        try (var f = new Fixture()) {
            var s = socket("a", "127.0.0.1");
            f.handler.afterConnectionEstablished(s); f.message(s, "join"); f.message(s, "negotiation_failed");
            assertEquals(1, f.metrics.count(NEGOTIATION_FAILURE));
            verify(f.redis, never()).convertAndSend(anyString(), any());
            var stranger = socket("b", "127.0.0.1");
            f.handler.afterConnectionEstablished(stranger);
            f.message(stranger, "negotiation_failed");
            assertEquals(1, f.metrics.count(NEGOTIATION_FAILURE));
            assertEquals(1, f.metrics.count(UNAUTHORIZED_MESSAGE));
            assertThrows(IllegalArgumentException.class, () -> SignalingProtocol.parse(SignalingProtocol.JSON.readTree(
                    "{\"type\":\"negotiation_failed\",\"role\":\"sender\",\"code\":\"aaaaaaaaaa\",\"payload\":\"secret.mov\"}")));
        }
    }

    @Test void publicReadinessDoesNotProbeRedisAndDrainIsNotReady() {
        var redis = mock(StringRedisTemplate.class);
        var subscriber = mock(RedisMessageListenerContainer.class);
        var metrics = new OpsMetrics();
        var state = new ReadinessState(redis, subscriber, metrics);
        try {
            var controller = new HealthController(state);
            assertEquals(503, controller.readiness().getStatusCode().value());
            verifyNoInteractions(redis);
            when(redis.execute(any(RedisCallback.class))).thenReturn("PONG");
            when(subscriber.isListening()).thenReturn(true);
            state.probe();
            for (int n=0; n<10; n++) assertEquals(200, controller.readiness().getStatusCode().value());
            verify(redis, times(1)).execute(any(RedisCallback.class));
            metrics.beginDrain();
            assertEquals(503, controller.readiness().getStatusCode().value());
            assertEquals(200, controller.liveness().getStatusCode().value());
        } finally { state.stop(); }
    }

    @Test void metricsEndpointIsOptInAuthenticatedAndDoesNotRevealSecrets() {
        var metrics = new OpsMetrics();
        var state = mock(ReadinessState.class);
        String secret = "a".repeat(64);
        var controller = new MetricsController(metrics, state, secret);
        assertEquals(404, new MetricsController(metrics, state, "").metrics(null).getStatusCode().value());
        assertEquals(401, controller.metrics(null).getStatusCode().value());
        assertEquals(401, controller.metrics("Bearer bad").getStatusCode().value());
        metrics.record(ROOM_NOT_FOUND);
        var result = controller.metrics("Bearer " + secret);
        assertEquals(200, result.getStatusCode().value());
        assertTrue(result.getBody().contains("peerlink_room_not_found_total 1"));
        assertTrue(result.getBody().contains("peerlink_jvm_heap_used_bytes"));
        assertFalse(result.getBody().contains(secret));
        assertThrows(IllegalArgumentException.class, () -> new MetricsController(metrics, state, "short"));
    }
}
