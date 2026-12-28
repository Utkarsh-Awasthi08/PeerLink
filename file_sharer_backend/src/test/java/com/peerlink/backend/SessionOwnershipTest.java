package com.peerlink.backend;

import com.peerlink.backend.handler.RoomRegistry;
import com.peerlink.backend.turn.CloudflareTurnService;
import com.peerlink.backend.turn.TurnQuota;
import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.handler.SignalingProtocol;
import com.peerlink.backend.ops.RedisAbuseGuard;
import com.peerlink.backend.ops.ClientIpResolver;
import com.peerlink.backend.ops.OpsMetrics;
import com.peerlink.backend.ops.ReadinessState;
import org.springframework.http.HttpHeaders;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.web.socket.*;
import java.net.InetSocketAddress;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.mockito.ArgumentMatchers.*;

class SessionOwnershipTest {
    private WebSocketSession socket() {
        var s=mock(WebSocketSession.class);
        when(s.getId()).thenReturn("test-socket");
        when(s.isOpen()).thenReturn(true);
        when(s.getHandshakeHeaders()).thenReturn(new HttpHeaders());
        when(s.getRemoteAddress()).thenReturn(new InetSocketAddress("127.0.0.1",12345));
        return s;
    }
    private void message(SignalingHandler handler,WebSocketSession s,String type) throws Exception {
        handler.handleMessage(s,new TextMessage("{\"type\":\""+type+"\",\"code\":\"aaaaaaaaaa\",\"role\":\"sender\"}"));
    }
    private SignalingHandler handler(RoomRegistry rooms,StringRedisTemplate redis) {
        var guard=mock(RedisAbuseGuard.class);
        when(guard.admit(anyString(),anyString())).thenReturn(true);
        when(guard.charge(anyString(),anyString())).thenReturn(RedisAbuseGuard.Decision.ALLOWED);
        var readiness=mock(ReadinessState.class);when(readiness.ready()).thenReturn(true);
        return new SignalingHandler(rooms,redis,guard,new ClientIpResolver(""),new OpsMetrics(),readiness,mock(CloudflareTurnService.class),mock(TurnQuota.class));
    }
    @Test void staleOwnerCannotRenewRoomAndIsClosed() throws Exception {
        var rooms=mock(RoomRegistry.class);var redis=mock(StringRedisTemplate.class);
        when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
        when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
        when(rooms.claimSender(anyString(),anyString())).thenReturn(true);
        when(rooms.refresh(anyString(),anyString(),anyString())).thenReturn(false);
        var handler=handler(rooms,redis);
        var s=socket();
        try {
            handler.afterConnectionEstablished(s); message(handler,s,"join");message(handler,s,"heartbeat");
            verify(s).close(new CloseStatus(1008,"Room membership expired."));
            handler.afterConnectionClosed(s,CloseStatus.NORMAL);
            verify(rooms).release(eq("aaaaaaaaaa"),eq("sender"),anyString());
            verify(redis,never()).convertAndSend(anyString(),any());
        } finally {handler.shutdown();}
    }
    @Test void heartbeatKeepsActiveOwnerAndDoesNotPublish() throws Exception {
        var rooms=mock(RoomRegistry.class);var redis=mock(StringRedisTemplate.class);
        when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
        when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
        when(rooms.claimSender(anyString(),anyString())).thenReturn(true);
        when(rooms.refresh(anyString(),anyString(),anyString())).thenReturn(true);
        var handler=handler(rooms,redis);var s=socket();
        try {
            handler.afterConnectionEstablished(s);message(handler,s,"join");message(handler,s,"heartbeat");
            verify(rooms).refresh(eq("aaaaaaaaaa"),eq("sender"),anyString());
            verify(s,never()).close(any());
            verify(redis,never()).convertAndSend(anyString(),any());
        } finally {handler.shutdown();}
    }

    private static final String TOKEN = "0123456789abcdef0123456789abcdef";

    private String reconnect(String role, String payload) {
        return "{\"type\":\"join\",\"code\":\"aaaaaaaaaa\",\"role\":\""+role+"\",\"payload\":"+payload+"}";
    }

    @Test void reconnectClaimIsValidatedBeforeRedis() throws Exception {
        var json = SignalingProtocol.JSON;
        var valid = "{\"reconnectToken\":\""+TOKEN+"\",\"attempt\":2,\"resume\":true}";
        assertEquals(TOKEN, SignalingProtocol.parse(json.readTree(reconnect("receiver", valid))).payload().get("reconnectToken").textValue());
        for (String bad : new String[] {
                valid.replace(TOKEN,"guessable"), valid.replace("\"attempt\":2", "\"attempt\":0"),
                valid.replace("\"attempt\":2", "\"attempt\":-1"),
                valid.replace("\"resume\":true","\"resume\":1"),
                valid.replace(",\"resume\":true",""),
                valid.replace("\"resume\":true","\"resume\":true,\"other\":1")
        }) assertThrows(IllegalArgumentException.class, () -> SignalingProtocol.parse(json.readTree(reconnect("receiver", bad))));
    }

    @Test void receiverReconnectHashesTokenAndNeverPublishesIt() throws Exception {
        var rooms=mock(RoomRegistry.class);var redis=mock(StringRedisTemplate.class);
        when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
        when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
        String hash=java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                .digest(TOKEN.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        when(rooms.claimReceiver(eq("aaaaaaaaaa"),anyString(),eq(hash),eq(2),eq(true))).thenReturn("sender-owner");
        when(redis.convertAndSend(anyString(),any())).thenReturn(1L);
        var handler=handler(rooms,redis);var s=socket();
        try {
            handler.afterConnectionEstablished(s);
            handler.handleMessage(s,new TextMessage(reconnect("receiver","{\"reconnectToken\":\""+TOKEN+"\",\"attempt\":2,\"resume\":true}")));
            verify(rooms).claimReceiver(eq("aaaaaaaaaa"),anyString(),eq(hash),eq(2),eq(true));
            var captured=org.mockito.ArgumentCaptor.forClass(String.class);
            verify(redis).convertAndSend(anyString(),captured.capture());
            var relay=SignalingProtocol.JSON.readTree(captured.getValue());
            assertEquals("sender-owner",relay.path("target").textValue());
            assertEquals("join",relay.path("message").path("type").textValue());
            assertTrue(relay.path("message").path("payload").isMissingNode() || relay.path("message").path("payload").isNull());
            assertFalse(captured.getValue().contains(TOKEN));
            assertFalse(captured.getValue().contains(hash));
        } finally {handler.shutdown();}
    }

    @Test void revokedReconnectDoesNotRelayJoinOrBindSocket() throws Exception {
        var rooms=mock(RoomRegistry.class);var redis=mock(StringRedisTemplate.class);
        when(rooms.allowJoinFromIp(anyString())).thenReturn(true);
        when(rooms.allowJoinForRoom(anyString())).thenReturn(true);
        when(rooms.claimReceiver(eq("aaaaaaaaaa"),anyString(),anyString(),eq(2),eq(true))).thenReturn("resume_rejected");
        var handler=handler(rooms,redis);var s=socket();
        try {
            handler.afterConnectionEstablished(s);
            handler.handleMessage(s,new TextMessage(reconnect("receiver","{\"reconnectToken\":\""+TOKEN+"\",\"attempt\":2,\"resume\":true}")));
            var captured=org.mockito.ArgumentCaptor.forClass(TextMessage.class);
            verify(s).sendMessage(captured.capture());
            assertEquals("resume_rejected",SignalingProtocol.JSON.readTree(captured.getValue().getPayload()).path("type").textValue());
            verify(redis,never()).convertAndSend(anyString(),any());
            handler.handleMessage(s,new TextMessage("{\"type\":\"heartbeat\",\"code\":\"aaaaaaaaaa\",\"role\":\"receiver\"}"));
            verify(rooms,never()).refresh(anyString(),anyString(),anyString());
        } finally {handler.shutdown();}
    }
}
