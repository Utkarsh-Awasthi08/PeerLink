package com.peerlink.backend.config;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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
    private static final Logger log = LoggerFactory.getLogger(RedisSubscriptionLifecycle.class);
    private final RedisMessageListenerContainer subscriber;
    private final ScheduledExecutorService recovery = Executors.newSingleThreadScheduledExecutor();

    public RedisSubscriptionLifecycle(RedisMessageListenerContainer subscriber) {
        this.subscriber = subscriber;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void start() {
        recovery.scheduleWithFixedDelay(() -> {
            if (!subscriber.isRunning()) {
                try {
                    subscriber.start();
                } catch (Exception e) {
                    log.warn("Redis signaling subscription unavailable; retrying in 10 seconds");
                }
            }
        }, 0, 10, TimeUnit.SECONDS);
    }

    @PreDestroy
    public void stop() {
        recovery.shutdownNow();
    }
}
