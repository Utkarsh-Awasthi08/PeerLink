package com.peerlink.backend.model;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;

/** Browser-facing signaling protocol. Session ownership is kept separately on the server. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record SignalingMessage(String type, String code, String role, JsonNode payload) {
    public static SignalingMessage control(String type, String code, String role) {
        return new SignalingMessage(type, code, role, null);
    }
}
