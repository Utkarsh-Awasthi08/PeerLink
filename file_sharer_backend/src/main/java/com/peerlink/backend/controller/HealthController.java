package com.peerlink.backend.controller;

import org.springframework.data.redis.connection.RedisConnection;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
public class HealthController {
    private final StringRedisTemplate redisTemplate;
    private final RedisMessageListenerContainer subscriber;

    public HealthController(StringRedisTemplate redisTemplate, RedisMessageListenerContainer subscriber) {
        this.redisTemplate = redisTemplate;
        this.subscriber = subscriber;
    }

    @GetMapping({"/", "/live"})
    public ResponseEntity<Map<String, Object>> liveness() {
        return ResponseEntity.ok(Map.of("status", "UP", "service", "peerlink-backend"));
    }

    @GetMapping({"/health", "/ready"})
    public ResponseEntity<Map<String, Object>> readiness() {
        boolean redisUp;
        try {
            redisUp = "PONG".equalsIgnoreCase(
                    redisTemplate.execute((RedisCallback<String>) RedisConnection::ping));
        } catch (Exception e) {
            redisUp = false;
        }
        boolean subscribed = subscriber.isListening();
        boolean ready = redisUp && subscribed;
        return ResponseEntity.status(ready ? 200 : 503).body(Map.of(
                "status", ready ? "UP" : "DOWN",
                "redis", redisUp ? "UP" : "DOWN",
                "signalingSubscriber", subscribed ? "UP" : "DOWN",
                "service", "peerlink-backend",
                "timestamp", System.currentTimeMillis()
        ));
    }
}
