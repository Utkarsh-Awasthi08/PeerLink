package com.peerlink.backend.ops;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketSession;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.List;

/** Only trust forwarding metadata received from explicitly verified proxy networks. */
@Component
public class ClientIpResolver {
    private record Network(byte[] address, int bits) {
        boolean contains(InetAddress candidate) {
            byte[] bytes = candidate.getAddress();
            if (bytes.length != address.length) return false;
            for (int bit = 0; bit < bits; bit++) {
                int mask = 0x80 >>> (bit % 8);
                if ((bytes[bit / 8] & mask) != (address[bit / 8] & mask)) return false;
            }
            return true;
        }
    }

    private final List<Network> trusted = new ArrayList<>();

    public ClientIpResolver(@Value("${peerlink.trusted-proxy-cidrs:}") String networks) {
        if (networks.isBlank()) return;
        for (String raw : networks.split(",", -1)) {
            String[] parts = raw.trim().split("/", -1);
            InetAddress addr = literal(parts[0]);
            if (addr == null || parts.length != 2 || !parts[1].matches("[0-9]{1,3}"))
                throw new IllegalArgumentException("Invalid trusted proxy CIDR");
            int bits = Integer.parseInt(parts[1]);
            if (bits < 1 || bits > addr.getAddress().length * 8)
                throw new IllegalArgumentException("Trusted proxy CIDR must not trust all addresses");
            trusted.add(new Network(addr.getAddress(), bits));
        }
    }

    private boolean trusted(InetAddress addr) {
        return trusted.stream().anyMatch(network -> network.contains(addr));
    }

    // Numeric literals only: never resolve a user-controlled hostname or zone identifier.
    private static InetAddress literal(String value) {
        if (value == null || value.length() > 45) return null;
        if (value.contains(":")) {
            if (!value.matches("[0-9a-fA-F:.]+")) return null;
        } else {
            String[] octets = value.split("\\.", -1);
            if (octets.length != 4) return null;
            for (String octet : octets)
                if (!octet.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(octet) > 255) return null;
        }
        try { return InetAddress.getByName(value); }
        catch (UnknownHostException e) { return null; }
    }

    public record Resolution(String address, boolean ignoredForwarding) {}

    public Resolution resolve(WebSocketSession session) {
        var remote = session.getRemoteAddress();
        InetAddress peer = remote == null ? null : remote.getAddress();
        String fallback = peer == null ? "unknown" : peer.getHostAddress();
        var headers = session.getHandshakeHeaders().get("X-Forwarded-For");
        if (headers == null) return new Resolution(fallback, peer != null && trusted(peer));
        if (peer == null || !trusted(peer) || headers.size() != 1 || headers.get(0).length() > 1024)
            return new Resolution(fallback, true);

        String[] hops = headers.get(0).split(",", -1);
        if (hops.length > 16) return new Resolution(fallback, true);
        // Walk from the socket toward the client. Never accept a spoofable left-hand prefix.
        for (int i = hops.length - 1; i >= 0; i--) {
            InetAddress hop = literal(hops[i].trim());
            if (hop == null) return new Resolution(fallback, true);
            if (!trusted(hop)) return new Resolution(hop.getHostAddress(), false);
        }
        return new Resolution(fallback, true);
    }
}
