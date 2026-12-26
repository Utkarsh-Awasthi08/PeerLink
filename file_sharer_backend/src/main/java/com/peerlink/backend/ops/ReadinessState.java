package com.peerlink.backend.ops;

import jakarta.annotation.PreDestroy;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.data.redis.connection.RedisConnection;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.stereotype.Component;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/** One bounded background probe; public health requests never trigger Redis commands. */
@Component
public class ReadinessState {
    private final StringRedisTemplate redis;
    private final RedisMessageListenerContainer subscriber;
    private final OpsMetrics metrics;
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private record Sample(boolean up, long at) {}
    private volatile Sample sample;
    private long lastLog;

    public ReadinessState(StringRedisTemplate redis, RedisMessageListenerContainer subscriber, OpsMetrics metrics) {
        this.redis = redis;
        this.subscriber = subscriber;
        this.metrics = metrics;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void start() { scheduler.scheduleWithFixedDelay(this::probe, 0, 15, TimeUnit.SECONDS); }

    public void probe() {
        boolean up;
        try { up = "PONG".equalsIgnoreCase(redis.execute((RedisCallback<String>) RedisConnection::ping)); }
        catch (RuntimeException e) { up = false; }
        if (!up) metrics.record(OpsMetrics.Event.REDIS_ERROR);
        long now = System.nanoTime();
        sample = new Sample(up, now);
        if (lastLog == 0 || now - lastLog >= TimeUnit.MINUTES.toNanos(1)) {
            lastLog = now;
            metrics.logSnapshot(redisUp(), subscribed());
        }
    }

    public boolean redisUp() {
        Sample s = sample;
        return s != null && s.up() && System.nanoTime() - s.at() < TimeUnit.SECONDS.toNanos(35);
    }
    public boolean subscribed() { return subscriber.isListening(); }
    public boolean ready() { return redisUp() && subscribed() && !metrics.draining(); }

    @PreDestroy
    public void stop() { scheduler.shutdownNow(); }
}
