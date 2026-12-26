-- Exact server-issued owner ID. A delayed close cannot remove a replacement socket.
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
