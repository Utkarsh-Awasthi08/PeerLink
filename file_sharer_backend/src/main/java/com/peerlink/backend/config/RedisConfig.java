package com.peerlink.backend.config;

import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.ops.OpsMetrics;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Lazy;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.data.redis.listener.adapter.MessageListenerAdapter;
import org.springframework.data.redis.serializer.StringRedisSerializer;

@Configuration
public class RedisConfig {
    // Versioned topic prevents old and new protocol instances from mixing during deployment.
    public static final String SIGNALING_TOPIC = "peerlink:v2:signaling";

    @Bean
    public StringRedisTemplate stringRedisTemplate(RedisConnectionFactory connectionFactory) {
        return new StringRedisTemplate(connectionFactory);
    }

    @Bean
    public ChannelTopic topic() {
        return new ChannelTopic(SIGNALING_TOPIC);
    }

    @Bean
    public MessageListenerAdapter listenerAdapter(@Lazy SignalingHandler signalingHandler) {
        MessageListenerAdapter adapter = new MessageListenerAdapter(signalingHandler, "handleRedisMessage");
        adapter.setSerializer(new StringRedisSerializer());
        return adapter;
    }

    @Bean
    public RedisMessageListenerContainer redisContainer(
            RedisConnectionFactory connectionFactory, MessageListenerAdapter listenerAdapter, ChannelTopic topic, OpsMetrics metrics) {
        RedisMessageListenerContainer container = new RedisMessageListenerContainer() {
            @Override public boolean isAutoStartup() { return false; }
        };
        container.setConnectionFactory(connectionFactory);
        container.setErrorHandler(error -> metrics.record(OpsMetrics.Event.RELAY_ERROR));
        container.addMessageListener(listenerAdapter, topic);
        return container;
    }
}
