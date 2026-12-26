#!/usr/bin/env bash
# Disposable Docker network and Redis; no production credentials or services.
set -euo pipefail
cd "$(dirname "$0")/.."
suffix="$$"
network="peerlink-test-$suffix"
redis="peerlink-redis-$suffix"
backend="peerlink-backend-$suffix"
image="peerlink-smoke:$suffix"
cleanup() {
  docker rm -f "$backend" "$redis" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker build -t "$image" .
docker network create "$network" >/dev/null
docker run -d --name "$redis" --network "$network" redis:7-alpine >/dev/null
for ((i=0;i<30;i++)); do
  if [[ "$(docker exec "$redis" redis-cli ping 2>/dev/null || true)" == PONG ]]; then break; fi
  sleep 1
done
[[ "$(docker exec "$redis" redis-cli ping)" == PONG ]]
docker run -d --name "$backend" --network "$network" -e "REDIS_URL=redis://$redis:6379" \
  -p 127.0.0.1::8080 "$image" >/dev/null
url="http://$(docker port "$backend" 8080/tcp)"
for ((i=0;i<120;i++)); do
  health="$(docker inspect -f '{{.State.Health.Status}}' "$backend")"
  if [[ "$health" == healthy ]]; then break; fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$backend")" != true ]]; then docker logs "$backend"; exit 1; fi
  sleep 1
done
if [[ "$health" != healthy ]]; then docker logs "$backend"; exit 1; fi
curl --fail --silent --max-time 5 "$url/ready" >/dev/null
node scripts/container-smoke.mjs "$url" "$backend" "$redis"
