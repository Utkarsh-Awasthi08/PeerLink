package com.peerlink.backend.config;

import jakarta.annotation.PreDestroy;
import com.peerlink.backend.ops.OpsMetrics;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.stereotype.Component;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/** Keep HTTP alive during Redis outages; readiness stays 503 until subscription recovers. */
@Component
public class RedisSubscriptionLifecycle {
    private final OpsMetrics metrics;
    private final RedisMessageListenerContainer subscriber;
    private final ScheduledExecutorService recovery = Executors.newSingleThreadScheduledExecutor();

    public RedisSubscriptionLifecycle(RedisMessageListenerContainer subscriber, OpsMetrics metrics) {
        this.subscriber = subscriber;
        this.metrics = metrics;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void start() {
        recovery.scheduleWithFixedDelay(() -> {
            if (!subscriber.isRunning()) {
                try {
                    subscriber.start();
                } catch (Exception e) {
                    metrics.record(OpsMetrics.Event.REDIS_ERROR);
                }
            }
        }, 0, 10, TimeUnit.SECONDS);
    }

    @PreDestroy
    public void stop() {
        recovery.shutdownNow();
    }
}
