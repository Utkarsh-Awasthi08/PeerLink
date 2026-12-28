package com.peerlink.backend;

import com.peerlink.backend.handler.RoomRegistry;
import com.peerlink.backend.turn.CloudflareTurnService;
import com.peerlink.backend.turn.TurnQuota;
import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.ops.RedisAbuseGuard;
import com.peerlink.backend.ops.ClientIpResolver;
import com.peerlink.backend.ops.OpsMetrics;
import com.peerlink.backend.ops.ReadinessState;
import org.springframework.http.HttpHeaders;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.web.socket.*;
import java.net.InetSocketAddress;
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
}
