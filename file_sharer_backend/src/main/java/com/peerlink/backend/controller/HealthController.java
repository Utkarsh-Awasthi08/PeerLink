package com.peerlink.backend.controller;

import com.peerlink.backend.ops.ReadinessState;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
public class HealthController {
    private final ReadinessState state;
    public HealthController(ReadinessState state) { this.state = state; }

    @GetMapping({"/", "/live"})
    public ResponseEntity<Map<String, Object>> liveness() {
        return ResponseEntity.ok(Map.of("status", "UP", "service", "peerlink-backend"));
    }

    @GetMapping({"/health", "/ready"})
    public ResponseEntity<Map<String, Object>> readiness() {
        boolean ready = state.ready();
        return ResponseEntity.status(ready ? 200 : 503).body(Map.of(
                "status", ready ? "UP" : "DOWN",
                "redis", state.redisUp() ? "UP" : "DOWN",
                "signalingSubscriber", state.subscribed() ? "UP" : "DOWN",
                "service", "peerlink-backend"));
    }
}
