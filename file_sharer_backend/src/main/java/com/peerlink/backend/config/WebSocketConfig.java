package com.peerlink.backend.config;

import com.peerlink.backend.handler.SignalingHandler;
import com.peerlink.backend.handler.SignalingProtocol;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

import java.net.URI;
import java.util.Arrays;

@Configuration
@EnableWebSocket
public class WebSocketConfig implements WebSocketConfigurer {
    private final SignalingHandler signalingHandler;
    private final String[] allowedOrigins;

    public WebSocketConfig(SignalingHandler signalingHandler,
                           @Value("${peerlink.allowed-origins}") String origins) {
        this.signalingHandler = signalingHandler;
        this.allowedOrigins = Arrays.stream(origins.split(","))
                .map(String::trim).filter(origin -> !origin.isEmpty()).distinct().toArray(String[]::new);
        if (allowedOrigins.length == 0) throw new IllegalArgumentException("At least one WebSocket origin is required");
        for (String origin : allowedOrigins) {
            URI uri = URI.create(origin);
            if (uri.getHost() == null || uri.getUserInfo() != null || uri.getQuery() != null
                    || uri.getFragment() != null || !uri.getPath().isEmpty()
                    || !("https".equals(uri.getScheme()) || ("http".equals(uri.getScheme())
                        && ("localhost".equals(uri.getHost()) || "127.0.0.1".equals(uri.getHost())
                            || "[::1]".equals(uri.getHost()))))) {
                throw new IllegalArgumentException("WebSocket origins must be exact HTTP(S) origins");
            }
        }
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(signalingHandler, "/signaling").setAllowedOrigins(allowedOrigins);
    }

    @Bean
    public ServletServerContainerFactoryBean webSocketContainer() {
        ServletServerContainerFactoryBean container = new ServletServerContainerFactoryBean();
        container.setMaxTextMessageBufferSize(SignalingProtocol.MAX_MESSAGE_BYTES);
        container.setMaxBinaryMessageBufferSize(1024);
        return container;
    }
}
