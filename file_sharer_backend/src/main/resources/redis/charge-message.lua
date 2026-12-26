-- Return -1 for missing/expired ownership, 0 for rate limit, 1 for accepted.
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
for i = 1, 2 do
    local expiry = redis.call('ZSCORE', KEYS[i], ARGV[1])
    if not expiry or tonumber(expiry) <= now then return -1 end
end
local function charge(key, limit)
    local n = redis.call('INCR', key)
    if n == 1 then redis.call('EXPIRE', key, 60) end
    return n <= tonumber(limit)
end
if not charge(KEYS[3], ARGV[3]) then return 0 end
if not charge(KEYS[4], ARGV[4]) then return 0 end
local ttl = tonumber(ARGV[2])
for i = 1, 2 do
    redis.call('ZADD', KEYS[i], now + ttl, ARGV[1])
    redis.call('PEXPIRE', KEYS[i], ttl)
end
return 1
