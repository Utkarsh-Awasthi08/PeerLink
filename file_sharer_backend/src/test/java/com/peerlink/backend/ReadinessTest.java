package com.peerlink.backend;

import com.peerlink.backend.controller.HealthController;
import com.peerlink.backend.handler.SignalingProtocol;
import com.peerlink.backend.ops.ReadinessState;
import com.peerlink.backend.ops.OpsMetrics;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

class ReadinessTest {
    @Test void redisFailureDoesNotMakeLivenessFail() {
        var redis=mock(StringRedisTemplate.class);
        var subscriber=mock(RedisMessageListenerContainer.class);
        when(redis.execute(any(RedisCallback.class))).thenThrow(new IllegalStateException("secret endpoint"));
        var state=new ReadinessState(redis,subscriber,new OpsMetrics());
        state.probe();
        var controller=new HealthController(state);
        assertEquals(200,controller.liveness().getStatusCode().value());
        var result=controller.readiness();
        assertEquals(503,result.getStatusCode().value());
        assertFalse(result.getBody().toString().contains("secret"));
    }
    @Test void redisPingAloneIsNotEnoughWithoutSubscriber() {
        var redis=mock(StringRedisTemplate.class);
        var subscriber=mock(RedisMessageListenerContainer.class);
        when(redis.execute(any(RedisCallback.class))).thenReturn("PONG");
        var state=new ReadinessState(redis,subscriber,new OpsMetrics());
        state.probe();
        var controller=new HealthController(state);
        assertEquals(503,controller.readiness().getStatusCode().value());
        when(subscriber.isListening()).thenReturn(true);
        assertEquals(200,controller.readiness().getStatusCode().value());
    }
    @Test void inviteCodesUseTenBase32Characters() {
        assertTrue(SignalingProtocol.validCode("0a2b3c4d5z"));
        assertFalse(SignalingProtocol.validCode("a".repeat(32)));
        assertFalse(SignalingProtocol.validCode("abcdefghij")); // i is excluded
        assertFalse(SignalingProtocol.validCode("123456789"));
    }
    @Test void heartbeatRequiresValidRoomAndRoleAndNoPayload() throws Exception {
        var valid=SignalingProtocol.JSON.readTree("""
                {"type":"heartbeat","role":"sender","code":"aaaaaaaaaa"}
                """);
        assertEquals("heartbeat",SignalingProtocol.parse(valid).type());
        assertThrows(IllegalArgumentException.class,()->SignalingProtocol.parse(
                SignalingProtocol.JSON.readTree("""
                {"type":"heartbeat","role":"sender","code":"12345"}
                """)));
    }
}
