-- All keys use a common Redis Cluster hash tag. Redis time avoids instance clock skew.
-- KEYS: global leases, IP leases, global opening budget, IP opening budget.
local function charge(key, limit)
    local n = redis.call('INCR', key)
    if n == 1 then redis.call('EXPIRE', key, 60) end
    return n <= tonumber(limit)
end
if not charge(KEYS[3], ARGV[5]) then return 0 end
if not charge(KEYS[4], ARGV[6]) then return 0 end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[4]) then return 0 end
for i = 1, 2 do
    redis.call('ZADD', KEYS[i], now + ttl, ARGV[1])
    redis.call('PEXPIRE', KEYS[i], ttl)
end
return 1
