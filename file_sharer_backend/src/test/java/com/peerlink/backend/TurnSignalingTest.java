package com.peerlink.backend;

import com.peerlink.backend.handler.RoomRegistry;
import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.handler.SignalingProtocol;
import com.peerlink.backend.ops.*;
import com.peerlink.backend.turn.CloudflareTurnService;
import com.peerlink.backend.turn.TurnQuota;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpHeaders;
import org.springframework.web.socket.*;
import java.net.InetSocketAddress;

import static com.peerlink.backend.ops.OpsMetrics.Event.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;

class TurnSignalingTest {
    static final String CODE = "aaaaaaaaaa";

    private static class Fixture implements AutoCloseable {
        final RoomRegistry rooms = mock(RoomRegistry.class);
        final StringRedisTemplate redis = mock(StringRedisTemplate.class);
        final RedisAbuseGuard guard = mock(RedisAbuseGuard.class);
        final ReadinessState readiness = mock(ReadinessState.class);
        final OpsMetrics metrics = new OpsMetrics();
        final CloudflareTurnService turn = mock(CloudflareTurnService.class);
        final TurnQuota quota = mock(TurnQuota.class);
        final SignalingHandler handler = new SignalingHandler(rooms, redis, guard,
                new ClientIpResolver(""), metrics, readiness, turn, quota);
        final WebSocketSession socket = mock(WebSocketSession.class);
        Fixture() throws Exception {
            when(readiness.ready()).thenReturn(true);
            when(guard.admit(anyString(), anyString())).thenReturn(true);
            when(guard.charge(anyString(), anyString())).thenReturn(RedisAbuseGuard.Decision.ALLOWED);
            when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
            when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
            when(rooms.claimSender(anyString(), anyString())).thenReturn(true);
            when(rooms.target(eq(CODE), eq("sender"), anyString(), eq(false))).thenReturn("receiver-owner");
            when(turn.enabled()).thenReturn(true);
            when(quota.allow(anyString(), eq(CODE))).thenReturn(true);
            when(turn.generate()).thenReturn(SignalingProtocol.JSON.createArrayNode().add(
                    SignalingProtocol.JSON.createObjectNode().put("credential", "temporary")));
            when(socket.getId()).thenReturn("sender");
            when(socket.getRemoteAddress()).thenReturn(new InetSocketAddress("127.0.0.1", 12345));
            when(socket.getHandshakeHeaders()).thenReturn(new HttpHeaders());
            when(socket.isOpen()).thenReturn(true);
            handler.afterConnectionEstablished(socket);
        }
        void send(String type, String code, String role, String payload) throws Exception {
            handler.handleMessage(socket, new TextMessage("{\"type\":\""+type+"\",\"code\":\""+code
                    +"\",\"role\":\""+role+"\""+(payload != null ? ",\"payload\":"+payload : "")+"}"));
        }
        void join() throws Exception { send("join", CODE, "sender", null); }
        void request() throws Exception { send("turn_request", CODE, "sender", "1"); }
        com.fasterxml.jackson.databind.JsonNode lastMessage() throws Exception {
            var capture = ArgumentCaptor.forClass(TextMessage.class);
            verify(socket, atLeastOnce()).sendMessage(capture.capture());
            return SignalingProtocol.JSON.readTree(capture.getValue().getPayload());
        }
        @Override public void close() { handler.shutdown(); }
    }

    @Test void joinedParticipantGetsPrivateResponseAndCapability() throws Exception {
        try (var f = new Fixture()) {
            f.join();
            assertTrue(f.lastMessage().path("payload").path("turnEnabled").asBoolean());
            f.request();
            var result = f.lastMessage();
            assertEquals("turn_response", result.path("type").asText());
            assertEquals(1, result.path("payload").path("requestId").asInt());
            assertEquals("temporary", result.path("payload").path("iceServers").get(0).path("credential").asText());
            assertEquals(1, f.metrics.count(TURN_ISSUED));
            verify(f.redis, never()).convertAndSend(anyString(), any());
            verify(f.quota).allow(anyString(), eq(CODE));
        }
    }

    @Test void joinedReceiverGetsCredentialsOnlyOnItsOwnSocket() throws Exception {
        try (var f = new Fixture()) {
            when(f.rooms.claimReceiver(eq(CODE), anyString())).thenReturn("sender-owner");
            when(f.rooms.target(eq(CODE), eq("receiver"), anyString(), eq(false))).thenReturn("sender-owner");
            when(f.redis.convertAndSend(anyString(), any())).thenReturn(1L);
            f.send("join", CODE, "receiver", null);
            assertTrue(f.lastMessage().path("payload").path("turnEnabled").asBoolean());
            f.send("turn_request", CODE, "receiver", "7");
            assertEquals("turn_response", f.lastMessage().path("type").asText());
            assertEquals(7, f.lastMessage().path("payload").path("requestId").asInt());
            var published = ArgumentCaptor.forClass(String.class);
            verify(f.redis, times(1)).convertAndSend(anyString(), published.capture());
            assertFalse(published.getValue().contains("temporary"));
            assertEquals("join", SignalingProtocol.JSON.readTree(published.getValue()).path("message").path("type").asText());
        }
    }

    @Test void unjoinedAndForgedMembersCannotMint() throws Exception {
        try (var f = new Fixture()) {
            f.request();
            verify(f.turn, never()).generate();
            verifyNoInteractions(f.quota);
            assertEquals(1, f.metrics.count(UNAUTHORIZED_MESSAGE));
        }
        try (var f = new Fixture()) {
            f.join();
            f.send("turn_request", "bbbbbbbbbb", "sender", "1");
            verify(f.turn, never()).generate();
            verifyNoInteractions(f.quota);
            assertEquals(1, f.metrics.count(UNAUTHORIZED_MESSAGE));
        }
        try (var f = new Fixture()) {
            f.join();
            f.send("turn_request", CODE, "receiver", "1");
            verify(f.turn, never()).generate();
            verifyNoInteractions(f.quota);
            assertEquals(1, f.metrics.count(UNAUTHORIZED_MESSAGE));
        }
    }

    @Test void waitingRoomAndRateLimitDoNotMint() throws Exception {
        try (var f = new Fixture()) {
            f.join();
            when(f.rooms.target(eq(CODE), eq("sender"), anyString(), eq(false))).thenReturn(null);
            f.request();
            verifyNoInteractions(f.quota);
            assertFalse(f.lastMessage().path("payload").has("iceServers"));
            when(f.rooms.target(eq(CODE), eq("sender"), anyString(), eq(false))).thenReturn("receiver-owner");
            when(f.quota.allow(anyString(), eq(CODE))).thenReturn(false);
            f.request();
            verify(f.turn, never()).generate();
            assertFalse(f.lastMessage().path("payload").has("iceServers"));
            assertEquals(2, f.metrics.count(TURN_DENIED));
        }
    }

    @Test void staleRoomCannotReceiveCredentialsAfterProviderReturns() throws Exception {
        try (var f = new Fixture()) {
            f.join();
            when(f.rooms.target(eq(CODE), eq("sender"), anyString(), eq(false))).thenReturn("receiver-owner", "replacement");
            f.request();
            assertFalse(f.lastMessage().path("payload").has("iceServers"));
            assertEquals(0, f.metrics.count(TURN_ISSUED));
        }
    }

    @Test void providerFailureDoesNotCloseSocketOrPublishCredentials() throws Exception {
        try (var f = new Fixture()) {
            f.join();
            when(f.turn.generate()).thenReturn(null);
            f.request();
            assertFalse(f.lastMessage().path("payload").has("iceServers"));
            assertEquals(1, f.metrics.count(TURN_ERROR));
            verify(f.socket, never()).close(any());
            verify(f.redis, never()).convertAndSend(anyString(), any());
        }
    }

    @Test void disabledTurnDoesNotAdvertiseCapabilityAndInvalidRequestIsRejected() throws Exception {
        try (var f = new Fixture()) {
            when(f.turn.enabled()).thenReturn(false);
            f.join();
            assertFalse(f.lastMessage().has("payload"));
            f.send("turn_request", CODE, "sender", "{\"ttl\":86400}");
            assertEquals(1, f.metrics.count(INVALID_MESSAGE));
            verify(f.turn, never()).generate();
        }
    }
}
