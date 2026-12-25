package com.peerlink.backend.handler;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.List;

/** Redis is the authority for ownership across backend instances. All mutations check ownership atomically. */
@Component
public class RoomRegistry {
    private static final String PREFIX = "peerlink:v2:";
    private static final String LEASE_SECONDS = "900";

    private static final DefaultRedisScript<Long> CLAIM_SENDER = new DefaultRedisScript<>("""
            if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
            redis.call('DEL', KEYS[2])
            redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
            return 1
            """, Long.class);

    private static final DefaultRedisScript<String> CLAIM_RECEIVER = new DefaultRedisScript<>("""
            local sender = redis.call('GET', KEYS[1])
            if not sender then return 'room_not_found' end
            if redis.call('EXISTS', KEYS[2]) == 1 then return 'room_full' end
            redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
            return sender
            """, String.class);

    private static final DefaultRedisScript<String> TARGET = new DefaultRedisScript<>("""
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'not_owner' end
            local target = redis.call('GET', KEYS[2])
            if target and ARGV[2] == 'kick' then redis.call('DEL', KEYS[2]) end
            return target
            """, String.class);

    private static final DefaultRedisScript<Long> RELEASE = new DefaultRedisScript<>("""
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('DEL', KEYS[1])
            if ARGV[2] == 'sender' then redis.call('DEL', KEYS[2]) end
            return 1
            """, Long.class);

    // A fixed one-minute window shared by all instances. Every attempt counts,
    // including wrong codes, so parallel sockets cannot bypass it.
    private static final DefaultRedisScript<Long> RATE_LIMIT = new DefaultRedisScript<>("""
            local n = redis.call('INCR', KEYS[1])
            if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
            return n
            """, Long.class);

    private static final DefaultRedisScript<Long> REFRESH = new DefaultRedisScript<>("""
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('EXPIRE', KEYS[1], ARGV[2])
            return 1
            """, Long.class);

    public boolean refresh(String code, String role, String owner) {
        return Long.valueOf(1).equals(redis.execute(REFRESH, List.of(key(code, role)), owner, LEASE_SECONDS));
    }

    private final StringRedisTemplate redis;

    public RoomRegistry(StringRedisTemplate redis) {
        this.redis = redis;
    }

    private static String key(String code, String role) {
        // Both keys for the same room share a Redis Cluster hash slot.
        return PREFIX + "room:{" + code + "}:" + role;
    }

    private static List<String> keys(String code, String role) {
        return List.of(key(code, role), key(code, "sender".equals(role) ? "receiver" : "sender"));
    }

    public boolean claimSender(String code, String owner) {
        return Long.valueOf(1L).equals(redis.execute(CLAIM_SENDER, keys(code, "sender"), owner, LEASE_SECONDS));
    }

    public String claimReceiver(String code, String owner) {
        return redis.execute(CLAIM_RECEIVER, keys(code, "sender"), owner, LEASE_SECONDS);
    }

    public String target(String code, String role, String owner, boolean kick) {
        return redis.execute(TARGET, keys(code, role), owner, kick ? "kick" : "relay");
    }

    public void release(String code, String role, String owner) {
        redis.execute(RELEASE, keys(code, role), owner, role);
    }

    public boolean allowJoinFromIp(String hashedIp) {
        return allowAttempt(PREFIX + "join:ip:" + hashedIp, 30);
    }

    public boolean allowJoinForRoom(String code) {
        return allowAttempt(PREFIX + "join:room:" + code, 12);
    }

    private boolean allowAttempt(String key, long limit) {
        Long count = redis.execute(RATE_LIMIT, List.of(key), Long.toString(Duration.ofMinutes(1).toSeconds()));
        return count != null && count <= limit;
    }
}
