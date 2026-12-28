package com.peerlink.backend.handler;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.peerlink.backend.model.SignalingMessage;

import java.util.Set;
import java.util.regex.Pattern;

public final class SignalingProtocol {
    public static final int MAX_MESSAGE_BYTES = 64 * 1024;
    private static final int MAX_SDP_LENGTH = 48 * 1024;
    private static final int MAX_CANDIDATE_LENGTH = 4096;
    private static final Pattern ROOM_CODE = Pattern.compile("[0123456789abcdefghjkmnpqrstvwxyz]{10}");
    private static final Set<String> TYPES = Set.of("join", "offer", "answer", "ice-candidate", "kick_receiver", "heartbeat", "negotiation_failed", "turn_request");
    private static final Set<String> MESSAGE_FIELDS = Set.of("type", "code", "role", "payload");
    private static final Set<String> JOIN_FIELDS = Set.of("reconnectToken", "attempt", "resume");
    private static final Set<String> SDP_FIELDS = Set.of("type", "sdp");
    private static final Set<String> ICE_FIELDS = Set.of("candidate", "sdpMid", "sdpMLineIndex", "usernameFragment");

    public static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .streamReadConstraints(StreamReadConstraints.builder()
                    .maxNestingDepth(8).maxStringLength(MAX_MESSAGE_BYTES).maxNumberLength(16).build())
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .build()).enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private SignalingProtocol() {}

    public static boolean validCode(String code) {
        return code != null && ROOM_CODE.matcher(code).matches();
    }

    public static SignalingMessage parse(JsonNode root) {
        require(fieldsOnly(root, MESSAGE_FIELDS));
        String type = requiredText(root.get("type"));
        String code = requiredText(root.get("code"));
        String role = requiredText(root.get("role"));
        require(TYPES.contains(type) && validCode(code));
        require("sender".equals(role) || "receiver".equals(role));

        JsonNode payload = root.get("payload");
        switch (type) {
            case "heartbeat", "negotiation_failed" -> require(payload == null || payload.isNull());
            case "join" -> {
                // Older clients may still join without reconnect support.
                if (payload != null && !payload.isNull()) {
                    require(fieldsOnly(payload, JOIN_FIELDS)
                            && requiredText(payload.get("reconnectToken")).matches("[0-9a-f]{32}")
                            && payload.path("attempt").isIntegralNumber() && payload.path("attempt").canConvertToInt()
                            && payload.path("attempt").intValue() > 0 && payload.path("resume").isBoolean());
                }
            }
            case "turn_request" -> require(payload != null && payload.isIntegralNumber()
                    && payload.canConvertToInt() && payload.intValue() > 0);
            case "kick_receiver" -> require("sender".equals(role) && (payload == null || payload.isNull()));
            case "offer", "answer" -> {
                require("offer".equals(type) ? "sender".equals(role) : "receiver".equals(role));
                require(fieldsOnly(payload, SDP_FIELDS));
                require(type.equals(requiredText(payload.get("type"))));
                String sdp = requiredText(payload.get("sdp"));
                require(sdp.length() <= MAX_SDP_LENGTH
                        && (sdp.startsWith("v=0\r\n") || sdp.startsWith("v=0\n"))
                        && sdp.contains("\no=") && sdp.contains("\ns=") && sdp.contains("\nt=")
                        && sdp.contains("\nm=application ") && sdp.contains("\na=fingerprint:")
                        && sdp.chars().noneMatch(c -> (c < 32 && c != '\r' && c != '\n' && c != '\t') || c == 127));
            }
            case "ice-candidate" -> {
                require(fieldsOnly(payload, ICE_FIELDS));
                String candidate = requiredText(payload.get("candidate"));
                require(candidate.length() <= MAX_CANDIDATE_LENGTH
                        && validCandidate(candidate)
                        && candidate.chars().noneMatch(c -> c < 32 || c == 127));
                JsonNode mid = payload.get("sdpMid");
                JsonNode index = payload.get("sdpMLineIndex");
                require(optionalText(mid, 256) && optionalText(payload.get("usernameFragment"), 256));
                require(index == null || index.isNull() || (index.isIntegralNumber()
                        && index.canConvertToInt() && index.intValue() >= 0 && index.intValue() <= 65535));
                require((mid != null && mid.isTextual()) || (index != null && index.isIntegralNumber()));
            }
            default -> throw new IllegalArgumentException("Unknown signaling message");
        }
        return new SignalingMessage(type, code, role, payload == null || payload.isNull() ? null : payload);
    }

    // Check the core ICE grammar without trying to replace the browser's SDP/ICE parser.
    private static boolean validCandidate(String candidate) {
        if (candidate.isEmpty()) return true; // end-of-candidates indication
        String[] parts = candidate.trim().split(" +");
        if (parts.length < 8 || !parts[0].startsWith("candidate:") || parts[0].length() == 10
                || !"typ".equals(parts[6])
                || !Set.of("host", "srflx", "prflx", "relay").contains(parts[7])) return false;
        try {
            int component = Integer.parseInt(parts[1]);
            long priority = Long.parseLong(parts[3]);
            int port = Integer.parseInt(parts[5]);
            return component >= 1 && component <= 256 && priority >= 0 && priority <= 0xffffffffL
                    && port >= 0 && port <= 65535
                    && ("udp".equalsIgnoreCase(parts[2]) || "tcp".equalsIgnoreCase(parts[2]))
                    && !parts[4].isEmpty();
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static boolean fieldsOnly(JsonNode node, Set<String> allowed) {
        if (node == null || !node.isObject()) return false;
        var names = node.fieldNames();
        while (names.hasNext()) if (!allowed.contains(names.next())) return false;
        return true;
    }

    private static String requiredText(JsonNode value) {
        require(value != null && value.isTextual());
        return value.textValue();
    }

    private static boolean optionalText(JsonNode value, int maxLength) {
        return value == null || value.isNull() || (value.isTextual() && value.textValue().length() <= maxLength
                && value.textValue().chars().noneMatch(c -> c < 32 || c == 127));
    }

    private static void require(boolean valid) {
        if (!valid) throw new IllegalArgumentException("Invalid signaling message");
    }
}
