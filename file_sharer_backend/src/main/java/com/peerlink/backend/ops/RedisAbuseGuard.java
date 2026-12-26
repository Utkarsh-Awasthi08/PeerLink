package com.peerlink.backend.ops;

import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

import java.util.List;

/** Shared admission and traffic budgets. Local limits still protect each process before Redis. */
@Component
public class RedisAbuseGuard {
    public static final int CONNECTION_LIMIT = 300;
    public static final int IP_CONNECTION_LIMIT = 20;
    private static final String LEASE_MS = "210000"; // longer than the 180s socket idle limit
    private static final String PREFIX = "peerlink:v3:{ops}:";
    private static final DefaultRedisScript<Long> ADMIT = script("admit");
    private static final DefaultRedisScript<Long> MESSAGE = script("charge-message");
    private static final DefaultRedisScript<Long> RELEASE = script("release-connection");
    private final StringRedisTemplate redis;

    public RedisAbuseGuard(StringRedisTemplate redis) { this.redis = redis; }

    private static DefaultRedisScript<Long> script(String name) {
        var script = new DefaultRedisScript<Long>();
        script.setLocation(new ClassPathResource("redis/" + name + ".lua"));
        script.setResultType(Long.class);
        return script;
    }

    private static List<String> keys(String ip, String budget) {
        return List.of(PREFIX + "connections", PREFIX + "connections:ip:" + ip,
                PREFIX + budget, PREFIX + budget + ":ip:" + ip);
    }

    private long required(Long result) {
        if (result == null) throw new RedisConnectionFailureException("Missing abuse guard result");
        return result;
    }

    public boolean admit(String ip, String owner) {
        return required(redis.execute(ADMIT, keys(ip, "open"), owner, LEASE_MS,
                Integer.toString(CONNECTION_LIMIT), Integer.toString(IP_CONNECTION_LIMIT),
                "600", "60")) == 1;
    }

    public enum Decision { ALLOWED, RATE_LIMITED, EXPIRED }

    public Decision charge(String ip, String owner) {
        return switch ((int) required(redis.execute(MESSAGE, keys(ip, "messages"), owner,
                LEASE_MS, "3000", "600"))) {
            case 1 -> Decision.ALLOWED;
            case 0 -> Decision.RATE_LIMITED;
            case -1 -> Decision.EXPIRED;
            default -> throw new RedisConnectionFailureException("Unexpected abuse guard result");
        };
    }

    public void release(String ip, String owner) {
        required(redis.execute(RELEASE, keys(ip, "open").subList(0, 2), owner));
    }
}
