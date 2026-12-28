package com.peerlink.backend.turn;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.peerlink.backend.handler.SignalingProtocol;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/** The Cloudflare key secret never leaves this server. Only validated, expiring ICE credentials do. */
@Component
public class CloudflareTurnService {
    private static final Duration TIMEOUT = Duration.ofSeconds(4);
    private static final String BASE_URL = "https://rtc.live.cloudflare.com/v1/turn/keys/";
    private final HttpClient client;
    private final HttpRequest request;
    private final Semaphore inFlight = new Semaphore(8);

    @Autowired
    public CloudflareTurnService(@Value("${peerlink.turn.enabled}") boolean enabled,
                                 @Value("${peerlink.turn.key-id}") String keyId,
                                 @Value("${peerlink.turn.api-token}") String apiToken,
                                 @Value("${peerlink.turn.ttl-seconds}") int ttl) {
        this(enabled, keyId, apiToken, ttl, HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .followRedirects(HttpClient.Redirect.NEVER)
                .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER))
                .build());
    }

    // Injectable transport for tests; the production URL cannot be overridden.
    CloudflareTurnService(boolean enabled, String keyId, String apiToken, int ttl, HttpClient client) {
        this.client = client;
        if (ttl < 60 || ttl > 21600) throw new IllegalArgumentException("TURN TTL must be 60–21600 seconds");
        if (!enabled || keyId.isBlank() || apiToken.isBlank()) {
            request = null;
            if (enabled && (!keyId.isBlank() || !apiToken.isBlank()))
                LoggerFactory.getLogger(getClass()).warn("TURN disabled: incomplete server credentials");
        } else {
            if (!keyId.matches("[A-Za-z0-9_-]{1,128}"))
                throw new IllegalArgumentException("Invalid TURN key ID");
            if (!apiToken.matches("[!-~]{1,2048}"))
                throw new IllegalArgumentException("Invalid TURN key secret format");
            request = HttpRequest.newBuilder(URI.create(BASE_URL + keyId + "/credentials/generate-ice-servers"))
                    .timeout(TIMEOUT)
                    .header("Authorization", "Bearer " + apiToken)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString("{\"ttl\":" + ttl + "}"))
                    .build();
            LoggerFactory.getLogger(getClass()).atInfo()
                    .addKeyValue("event", "turn_configured").addKeyValue("ttl_seconds", ttl)
                    .log("Cloudflare TURN credential issuance configured");
        }
    }

    public boolean enabled() { return request != null; }

    /** No retries here: the browser can still try direct ICE, and fresh negotiation requests are rate limited. */
    public ArrayNode generate() {
        if (!enabled() || !inFlight.tryAcquire()) return null;
        java.util.concurrent.CompletableFuture<HttpResponse<String>> pending = null;
        try {
            pending = client.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            var response = pending.get(TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
            if (response.statusCode() != 201 || response.body() == null || response.body().length() > 16384) return null;
            return validate(SignalingProtocol.JSON.readTree(response.body()));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        } catch (Exception e) {
            // Never log the provider response, request headers or exception text.
            return null;
        } finally {
            if (pending != null && !pending.isDone()) pending.cancel(true);
            inFlight.release();
        }
    }

    /** Accept only Cloudflare's documented server addresses; do not pass arbitrary JSON to browsers. */
    static ArrayNode validate(JsonNode root) {
        JsonNode servers = root == null ? null : root.get("iceServers");
        if (servers == null || !servers.isArray() || servers.isEmpty() || servers.size() > 4) return null;
        ArrayNode result = SignalingProtocol.JSON.createArrayNode();
        boolean hasTurn = false;
        for (JsonNode server : servers) {
            if (!server.isObject()) return null;
            JsonNode urls = server.get("urls");
            if (urls == null || !urls.isArray() || urls.isEmpty() || urls.size() > 12) return null;
            boolean relay = false, stun = false;
            for (JsonNode url : urls) {
                if (!url.isTextual()) return null;
                String value = url.textValue();
                if (value.matches("stun:stun\\.cloudflare\\.com:(3478|443)")) stun = true;
                else if (value.matches("turn:turn\\.cloudflare\\.com:(3478|443|80)\\?transport=(udp|tcp)")
                        || value.matches("turns:turn\\.cloudflare\\.com:(5349|443)\\?transport=tcp")) relay = true;
                else return null;
            }
            if (relay == stun) return null;
            var entry = result.addObject();
            entry.set("urls", urls);
            if (relay) {
                if (!boundedText(server.get("username"), 256) || !boundedText(server.get("credential"), 512)) return null;
                entry.put("username", server.get("username").textValue());
                entry.put("credential", server.get("credential").textValue());
                hasTurn = true;
            }
        }
        return hasTurn ? result : null;
    }

    private static boolean boundedText(JsonNode value, int max) {
        return value != null && value.isTextual() && !value.textValue().isBlank()
                && value.textValue().length() <= max && value.textValue().chars().noneMatch(c -> c < 32 || c == 127);
    }
}
