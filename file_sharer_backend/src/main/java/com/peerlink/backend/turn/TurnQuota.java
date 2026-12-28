package com.peerlink.backend.turn;

import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

import java.util.List;

/** Shared credential issuance budget, not a bandwidth or billing cap. */
@Component
public class TurnQuota {
    private static final String PREFIX = "peerlink:v2:{turn}:";
    private final StringRedisTemplate redis;
    private final DefaultRedisScript<Long> charge = new DefaultRedisScript<>();

    public TurnQuota(StringRedisTemplate redis) {
        this.redis = redis;
        charge.setLocation(new ClassPathResource("redis/charge-turn.lua"));
        charge.setResultType(Long.class);
    }

    public boolean allow(String hashedIp, String room) {
        return Long.valueOf(1).equals(redis.execute(charge,
                List.of(PREFIX + "global", PREFIX + "ip:" + hashedIp, PREFIX + "room:" + room),
                "120", "24", "12"));
    }
}
