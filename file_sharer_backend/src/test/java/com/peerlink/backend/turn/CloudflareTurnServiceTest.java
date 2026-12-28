package com.peerlink.backend.turn;

import com.peerlink.backend.handler.SignalingProtocol;
import org.junit.jupiter.api.Test;

import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class CloudflareTurnServiceTest {
    static final String VALID = """
            {"iceServers":[
              {"urls":["stun:stun.cloudflare.com:3478","stun:stun.cloudflare.com:443"]},
              {"urls":["turn:turn.cloudflare.com:3478?transport=udp","turn:turn.cloudflare.com:3478?transport=tcp",
                       "turns:turn.cloudflare.com:5349?transport=tcp","turn:turn.cloudflare.com:443?transport=udp",
                       "turn:turn.cloudflare.com:80?transport=tcp","turns:turn.cloudflare.com:443?transport=tcp"],
               "username":"temporary-user","credential":"temporary-password","ignored":"never-returned"}
            ]}
            """;

    @Test void disabledOrMissingKeysDoNotCallProvider() {
        var client = mock(HttpClient.class);
        for (var service : new CloudflareTurnService[]{
                new CloudflareTurnService(false, "id", "secret", 21600, client),
                new CloudflareTurnService(true, "", "secret", 21600, client),
                new CloudflareTurnService(true, "id", "", 21600, client)}) {
            assertFalse(service.enabled());
            assertNull(service.generate());
        }
        verifyNoInteractions(client);
    }

    @Test void sendsKeyOnlyToCloudflareAndReturnsTemporaryCredentials() {
        var client = mock(HttpClient.class);
        var response = mock(HttpResponse.class);
        when(response.statusCode()).thenReturn(201);
        when(response.body()).thenReturn(VALID);
        when(client.sendAsync(any(HttpRequest.class), any(HttpResponse.BodyHandler.class)))
                .thenReturn(CompletableFuture.completedFuture(response));
        var service = new CloudflareTurnService(true, "key-id", "permanent-secret", 21600, client);
        var result = service.generate();
        assertNotNull(result);
        assertEquals("temporary-user", result.get(1).get("username").asText());
        assertEquals("temporary-password", result.get(1).get("credential").asText());
        assertFalse(result.toString().contains("permanent-secret"));
        assertFalse(result.toString().contains("never-returned"));
        var capture = org.mockito.ArgumentCaptor.forClass(HttpRequest.class);
        verify(client).sendAsync(capture.capture(), any(HttpResponse.BodyHandler.class));
        var request = capture.getValue();
        assertEquals("https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers", request.uri().toString());
        assertEquals("Bearer permanent-secret", request.headers().firstValue("Authorization").orElseThrow());
        assertEquals("POST", request.method());
        assertEquals(4, request.timeout().orElseThrow().toSeconds());
    }

    @Test void providerFailureOrMalformedResponseFallsBackWithoutLeaking() {
        var client = mock(HttpClient.class);
        var response = mock(HttpResponse.class);
        when(client.sendAsync(any(HttpRequest.class), any(HttpResponse.BodyHandler.class)))
                .thenReturn(CompletableFuture.completedFuture(response));
        var service = new CloudflareTurnService(true, "key-id", "permanent-secret", 21600, client);
        when(response.statusCode()).thenReturn(401);
        when(response.body()).thenReturn("secret");
        assertNull(service.generate());
        when(response.statusCode()).thenReturn(201);
        assertNull(service.generate());
        when(response.body()).thenReturn(VALID);
        assertNotNull(service.generate()); // failure does not poison the service
    }

    @Test void timeoutCancelsProviderRequest() throws Exception {
        var client = mock(HttpClient.class);
        var future = mock(CompletableFuture.class);
        when(future.get(4000, TimeUnit.MILLISECONDS)).thenThrow(new TimeoutException());
        when(client.sendAsync(any(HttpRequest.class), any(HttpResponse.BodyHandler.class))).thenReturn(future);
        var service = new CloudflareTurnService(true, "key-id", "permanent-secret", 21600, client);
        assertNull(service.generate());
        verify(future).cancel(true);
    }

    @Test void rejectInvalidUrlsCredentialsOrExcessiveLifetime() throws Exception {
        assertNull(CloudflareTurnService.validate(SignalingProtocol.JSON.readTree(VALID.replace("turn.cloudflare.com", "untrusted.test"))));
        assertNull(CloudflareTurnService.validate(SignalingProtocol.JSON.readTree(VALID.replace("temporary-password", ""))));
        assertNull(CloudflareTurnService.validate(SignalingProtocol.JSON.readTree("{\"iceServers\":[{\"urls\":[\"stun:stun.cloudflare.com:3478\"]}]}")));
        assertThrows(IllegalArgumentException.class, () -> new CloudflareTurnService(true, "id", "secret", 86400, mock(HttpClient.class)));
    }
}
