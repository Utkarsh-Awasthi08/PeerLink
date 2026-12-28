-- All keys share the TURN hash slot. Gate minting across instances, even on reconnect.
-- Fixed one-minute windows; a rejected request never reaches the provider.
for i = 1, #KEYS do
    if tonumber(redis.call('GET', KEYS[i]) or '0') >= tonumber(ARGV[i]) then
        return 0
    end
end
for i = 1, #KEYS do
    if redis.call('INCR', KEYS[i]) == 1 then
        redis.call('EXPIRE', KEYS[i], 60)
    end
end
return 1
