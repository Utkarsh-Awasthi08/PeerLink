package com.peerlink.backend;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;

import java.util.*;
import java.util.concurrent.*;

import static org.junit.jupiter.api.Assertions.*;

/** Opt-in: only uses a local disposable Redis. Two independent Redis connections emulate two servers. */
@EnabledIfEnvironmentVariable(named = "PEERLINK_REDIS_INTEGRATION", matches = "true")
class RedisAbuseIntegrationTest {
    private static DefaultRedisScript<Long> script(String name) {
        var script = new DefaultRedisScript<Long>();
        script.setLocation(new ClassPathResource("redis/" + name + ".lua"));
        script.setResultType(Long.class);
        return script;
    }

    @Test void turnIssuanceBudgetIsAtomicAcrossInstancesAndExpires() throws Exception {
        var first = new LettuceConnectionFactory("127.0.0.1", 6379);
        var second = new LettuceConnectionFactory("127.0.0.1", 6379);
        first.afterPropertiesSet(); second.afterPropertiesSet();
        var a = new StringRedisTemplate(first); var b = new StringRedisTemplate(second);
        String prefix = "peerlink:test:{" + UUID.randomUUID() + "}:";
        var keys = List.of(prefix + "global", prefix + "ip:A", prefix + "room:A");
        var other = List.of(prefix + "global", prefix + "ip:B", prefix + "room:B");
        var charge = script("charge-turn");
        var pool = Executors.newFixedThreadPool(8);
        try {
            List<Callable<Long>> tasks = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                var client = i % 2 == 0 ? a : b;
                tasks.add(() -> client.execute(charge, keys, "4", "3", "2"));
            }
            int allowed = 0;
            for (var result : pool.invokeAll(tasks)) if (result.get() == 1L) allowed++;
            assertEquals(2, allowed);
            assertEquals(1L, a.execute(charge, other, "4", "3", "2"));
            assertEquals(1L, b.execute(charge, other, "4", "3", "2"));
            assertEquals(0L, a.execute(charge, List.of(keys.get(0), keys.get(1), prefix+"room:C"), "4", "3", "2"));
            assertEquals("4", a.opsForValue().get(keys.get(0)));
            assertTrue(a.getExpire(keys.get(0)) > 0);
        } finally {
            pool.shutdownNow();
            var cleanup = new HashSet<String>(keys); cleanup.addAll(other); cleanup.add(prefix+"room:C");
            a.delete(cleanup); first.destroy(); second.destroy();
        }
    }

    @Test void concurrentAdmissionMessageBudgetAndStaleReleaseAcrossInstances() throws Exception {
        var first = new LettuceConnectionFactory("127.0.0.1", 6379);
        var second = new LettuceConnectionFactory("127.0.0.1", 6379);
        first.afterPropertiesSet(); second.afterPropertiesSet();
        var a = new StringRedisTemplate(first); var b = new StringRedisTemplate(second);
        String prefix = "peerlink:test:{" + UUID.randomUUID() + "}:";
        var global = prefix + "connections";
        var ip = prefix + "ip:A";
        var otherIp = prefix + "ip:B";
        List<String> admission = List.of(global, ip, prefix + "open", prefix + "open:A");
        List<String> other = List.of(global, otherIp, prefix + "open", prefix + "open:B");
        List<String> traffic = List.of(global, ip, prefix + "messages", prefix + "messages:A");
        List<String> otherTraffic = List.of(global, otherIp, prefix + "messages", prefix + "messages:B");
        var cleanup = new HashSet<String>(); cleanup.addAll(admission); cleanup.addAll(other);
        cleanup.addAll(traffic); cleanup.addAll(otherTraffic);
        var admit = script("admit"); var charge = script("charge-message"); var release = script("release-connection");
        var pool = Executors.newFixedThreadPool(8);
        try {
            // Two IP slots, three total; concurrent requests on two independent clients.
            List<Callable<Long>> tasks = new ArrayList<>();
            for (int i=0; i<12; i++) {
                int id=i;
                tasks.add(() -> (id%2==0?a:b).execute(admit, admission, "owner"+id,"10000","3","2","100","100"));
            }
            var results=pool.invokeAll(tasks);
            List<String> winners=new ArrayList<>();
            for(int i=0;i<results.size();i++) if(results.get(i).get()==1L) winners.add("owner"+i);
            assertEquals(2,winners.size());
            assertEquals(1L,b.execute(admit,other,"other","10000","3","2","100","100"));
            assertEquals(0L,a.execute(admit,other,"overflow","10000","3","2","100","100"));
            assertEquals(1L,a.execute(charge,traffic,winners.get(0),"10000","3","2"));
            assertEquals(1L,b.execute(charge,traffic,winners.get(1),"10000","3","2"));
            assertEquals(0L,b.execute(charge,traffic,winners.get(0),"10000","3","2"));
            // Opening or changing processes doesn't reset the minute budget; the same IP hits its own cap.
            assertEquals(0L,a.execute(charge,otherTraffic,"other","10000","3","2"));
            assertEquals(1L,b.execute(release,admission.subList(0,2),winners.get(0)));
            assertEquals(1L,a.execute(admit,admission,"replacement","10000","3","2","100","100"));
            b.execute(release,admission.subList(0,2),winners.get(0));
            assertNotNull(a.opsForZSet().score(ip,"replacement"));
            assertEquals(-1L,a.execute(charge,traffic,winners.get(0),"10000","3","2"));
            // Simulate an abandoned owner lease (no explicit close).
            a.execute(release,other.subList(0,2),"other");
            assertEquals(1L,b.execute(admit,other,"crashed","10000","3","2","100","100"));
            // Move just this owner's lease into the past, not the other owners' leases.
            a.opsForZSet().add(global,"crashed",0);
            a.opsForZSet().add(otherIp,"crashed",0);
            assertEquals(-1L,a.execute(charge,otherTraffic,"crashed","10000","3","2"));
            assertEquals(1L,b.execute(admit,other,"after-expiry","10000","3","2","100","100"));
            assertNotNull(a.opsForZSet().score(ip,"replacement"));
            // Shared rate counter has a TTL, not a permanent block.
            assertTrue(a.getExpire(prefix+"messages")>0);
        } finally {
            pool.shutdownNow();
            a.delete(cleanup);
            first.destroy();second.destroy();
        }
    }
}
