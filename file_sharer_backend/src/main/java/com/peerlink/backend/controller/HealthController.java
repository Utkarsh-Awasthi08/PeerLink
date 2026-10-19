package com.peerlink.backend.controller;

import org.springframework.data.redis.connection.RedisConnection;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
public class HealthController {

    private final StringRedisTemplate redisTemplate;

    public HealthController(StringRedisTemplate redisTemplate) {
        this.redisTemplate = redisTemplate;
    }

    @GetMapping({"/", "/health"})
    public ResponseEntity<Map<String, Object>> healthCheck() {
        String redisStatus;
        try {
            // Actively send a lightweight PING to keep the Redis TCP connection warm and prevent Upstash/cloud idle drops
            String pong = redisTemplate.execute((RedisCallback<String>) RedisConnection::ping);
            redisStatus = "PONG".equalsIgnoreCase(pong) ? "UP" : "DEGRADED";
        } catch (Exception e) {
            redisStatus = "DOWN: " + e.getMessage();
        }

        return ResponseEntity.ok(Map.of(
            "status", "UP",
            "redis", redisStatus,
            "service", "peerlink-backend",
            "timestamp", System.currentTimeMillis()
        ));
    }
}

