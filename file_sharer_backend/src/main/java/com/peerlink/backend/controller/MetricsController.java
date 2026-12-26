package com.peerlink.backend.controller;

import com.peerlink.backend.ops.OpsMetrics;
import com.peerlink.backend.ops.ReadinessState;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

@RestController
public class MetricsController {
    private final OpsMetrics metrics;
    private final ReadinessState state;
    private final byte[] expected;

    public MetricsController(OpsMetrics metrics, ReadinessState state,
                             @Value("${peerlink.metrics-token:}") String token) {
        this.metrics = metrics;
        this.state = state;
        if (!token.isEmpty() && !token.matches("[A-Za-z0-9_-]{32,256}"))
            throw new IllegalArgumentException("Metrics token must be 32-256 URL-safe characters");
        expected = token.isEmpty() ? null : digest("Bearer " + token);
    }

    private static byte[] digest(String value) {
        try { return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)); }
        catch (java.security.NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    @GetMapping(value = "/metrics", produces = "text/plain;version=0.0.4;charset=utf-8")
    public ResponseEntity<String> metrics(@RequestHeader(value = "Authorization", required = false) String auth) {
        if (expected == null) return ResponseEntity.notFound().build();
        if (auth == null || auth.length() > 263 || !MessageDigest.isEqual(expected, digest(auth)))
            return ResponseEntity.status(401).build();
        return ResponseEntity.ok().header("Cache-Control", "no-store")
                .body(metrics.prometheus(state.redisUp(), state.subscribed()));
    }
}
