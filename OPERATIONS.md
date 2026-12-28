# PeerLink public operations

## Shared abuse limits

Every admitted signaling socket receives a random, server-owned connection ID.
Redis Lua scripts atomically admit, renew and release that ID across processes.
They use Redis server time and a common cluster hash tag. The connection lease
expires after 210 seconds if it is not renewed; room claims retain the existing
15-minute fallback lease. Successful signaling messages, including heartbeats,
renew the connection lease. An expired owner cannot revive itself.
Crash recovery is therefore bounded, not dependent on a close callback.

| Limit | Scope | Value |
|---|---|---:|
| Concurrent sockets | All new-version backend instances | 300 |
| Concurrent sockets per resolved IP | All new-version instances | 20 |
| Opening attempts | Redis, fixed window | 600/minute globally, 60/minute per IP |
| Signaling messages | Redis, fixed window | 3,000/minute globally, 600/minute per IP |
| Join attempts | Redis, fixed window | 30/minute per IP, 12/minute per room |
| Local safety limits | Each process | 300 sockets, 20/IP, 600 opening/minute, 3,000 messages/minute |
| Local per-socket messages | Each socket | 100/minute token bucket |

The Redis windows count rejected attempts and can allow bursts at a window
boundary. Local token buckets protect the process before Redis calls. The
distributed guard fails closed on Redis errors; it does not reset to an unlimited
local-only mode. Existing open WebRTC data channels can keep transferring
without signaling. An already-open direct connection may outlive a backend
instance. No rate limiter guarantees immunity to network-level DDoS.

These are conservative starting limits, not measured capacity. A shared 300
limit intentionally does not grow on horizontal scaling. Shared networks/NAT can
cause legitimate users to hit an IP limit. During rolling deploys, old versions
that do not use the new connection guard are not counted; re-test after every
instance has been upgraded. The extra Redis operations cost quota and latency;
review command usage, p95 latency and failures in Upstash before raising limits.
Use a Redis eviction policy that does not evict live room/limit keys, and size
Redis to avoid memory pressure.

## Verify the proxy before enabling IP forwarding

The old `PEERLINK_TRUST_FORWARDED_FOR=true` switch is retired and ignored.
The application reads the raw TCP peer (`server.forward-headers-strategy=none`).
With no trusted proxy ranges, or an invalid/missing forwarding chain from a
trusted proxy, the socket address is used. Only an immediate peer inside
`PEERLINK_TRUSTED_PROXY_CIDRS` can supply `X-Forwarded-For`; the parser walks
right-to-left across that verified proxy chain and selects the first non-proxy
address. Arbitrary left-hand client input cannot change it in an append-style
proxy chain. Hostnames, ambiguous duplicate header fields, oversized chains
and blanket /0 ranges are not accepted.

Render documents forwarding of client addresses, but the actual source ranges
and exact header chain on this service have **not** been independently verified.
Do not paste a general cloud address range, all RFC1918 networks or Cloudflare's
public ranges as a substitute for the actual immediate/trusted proxy chain.

Before public launch:

1. Ask Render support or consult the service's verified ingress configuration
   for the actual TCP proxy CIDRs and how it appends or replaces X-Forwarded-For,
   including whether private-network clients can reach the service directly.
2. Enter only those verified comma-separated CIDRs in
   `PEERLINK_TRUSTED_PROXY_CIDRS` on the backend (not Vercel).
3. On a staging copy with a test Redis, confirm two independent client networks
   are counted separately, then send a deliberately spoofed X-Forwarded-For
   prefix and confirm changing it does not change the effective IP/budget.
   Test IPv6 and repeated headers too. Do not flood the production service.
4. If a trusted chain cannot be verified, leave the setting empty. This is
   secure against spoofing, but a shared Render proxy IP may put several
   real users in the same 20-connection / 30-join budget. Treat that as a
   public-launch blocker for accurate per-client limits.

See [Render ingress guidance](https://render.com/articles/how-render-handles-ddos-attacks).
The application intentionally does not log raw client IPs. Redis keys use a
SHA-256 hash of the resolved address, not the address itself.

## Logs, metrics and alerts

One structured operations snapshot is logged approximately every minute,
including counters, connections, locally active sender rooms, Redis and
subscription status, heap, process CPU, and container memory when available.
Shutdown logs record the drain outcome. No file name, file contents, room code,
raw IP, SDP, ICE data, auth headers or error-message strings are added to these
logs or metric labels. Counters are process-local and reset on restart; the
actual abuse limits are Redis-backed. Room release counters represent local room
teardown, and cleanup failures are counted separately. Negotiation failures are
best-effort browser reports from a bound session; they are not proof of a
particular network failure or authoritative client analytics.

To activate protected Prometheus metrics on the existing Render service:

1. Generate a separate token with `openssl rand -hex 32`. Set
   `PEERLINK_METRICS_TOKEN` to that value in Render environment variables.
   Never commit it, send it to Vercel, or put it in a URL.
2. Redeploy. Without a configured token `/metrics` returns 404; with a token
   configured, missing/incorrect bearer authorization returns 401.
3. Use [monitoring/prometheus.yml](monitoring/prometheus.yml) in a private
   Prometheus or compatible collector. Store the exact token in a readable,
   access-controlled secret file at the specified path; use HTTPS certificate
   verification. Place [monitoring/alerts.yml](monitoring/alerts.yml) next to it.
   For multiple Render instances, configure per-instance private scraping or
   indexed per-instance log/metrics collection. **Do not** alternate between
   load-balanced instances under a single counter time series.
4. Configure a private Alertmanager instance or the monitoring provider's
   notification/contact point. The example
   [monitoring/alertmanager.yml.example](monitoring/alertmanager.yml.example)
   expects an HTTPS webhook destination in a separate secret file, not in Git.
   Keep Prometheus/Alertmanager administration private. Configure a notification
   receiver that you control (email, on-call platform, or a compatible webhook).
   The supplied sample assumes an Alertmanager address of `alertmanager:9093`;
   change it for your monitoring network. No provider has been provisioned.
5. Confirm targets are healthy and alert rules loaded. On staging, test a Redis
   outage, a synthetic high CPU/memory scenario and repeated failed joins.
   Confirm actual notification delivery and recovery notifications. A scrape
   monitor is not a synthetic browser WebRTC test; add one if available.

The provided rules are starter thresholds, tune after observing normal usage:

| Alert | Initial threshold |
|---|---|
| Backend readiness / metrics scrape | Failure for 2 minutes |
| Redis / subscription errors | More than 5 in 5 minutes |
| JVM heap / container memory | Above 85% for 5 minutes |
| Process CPU | Above 80% for 5 minutes |
| Connections | Above 240 for 2 minutes |
| Invalid or missing-room joins | More than 20 in 5 minutes |
| Admission/rate rejections | More than 30 in 5 minutes |
| Negotiation/relay/transport errors | More than 10 in 5 minutes |
| Ignored forwarded headers | More than 20 in 5 minutes |
| Claim cleanup failures | Any in 5 minutes |

Most spike rules have a one-minute pending period. Use the actual
[Render CPU and memory metrics](https://render.com/docs/service-metrics)
for container-wide utilization (including memory outside the JVM); cgroup
gauges can be NaN on unsupported hosts. Set corresponding thresholds in
your infrastructure monitoring provider and check Upstash errors, command
quota, connections and latency. Regular remote scrapes can keep a free Render
service awake, consuming free instance hours; monitor hosting usage.

### Cloudflare TURN operations

The backend mints temporary credentials through Cloudflare only when a claimed
room has both peers. TURN issuance is gated by exact WebSocket room/role ownership,
another owner check after the provider call, the existing signaling limits and a
shared Redis issuance budget (not reset by backend redeploys):

| Limit | Value |
|---|---|
| Account-wide credential requests | 120 per minute across backend instances |
| Per resolved IP | 24 requests per minute |
| Per room | 12 requests per minute |
| Concurrent provider calls | 8 per backend instance |
| Provider call / browser wait | 4 seconds / 6 seconds |
| Credential lifetime | 21600 seconds by default; 60–21600 seconds configurable |

The provider call has no automatic retry. Failed and timed-out issuance attempts
consume quota. A denied or unavailable response proceeds with direct ICE only;
existing WebRTC channels do not depend on successful credential generation.
New negotiations request fresh credentials. Active relay allocations are not
refreshed in-place; very long relay sessions can expire and require reconnection.
The IP limit uses the same trusted-proxy resolution as signaling; unverified
proxy addresses may group multiple users together.

The counters `peerlink_turn_issued_total`, `peerlink_turn_denied_total` and
`peerlink_turn_error_total` track credential issuance outcomes without exposing
secrets, room identifiers or file information. The provided Prometheus rules
flag repeated provider errors and denial spikes. They do **not** show the
amount of data relayed. Use the
[Cloudflare TURN analytics dashboard](https://dash.cloudflare.com/) and
[provider pricing documentation](https://developers.cloudflare.com/realtime/pricing/)
to monitor relayed bytes, allocation failures and the monthly free allowance.
Configure provider/billing notifications where available and review usage regularly.

A public room is not a user account. Someone can create a room and share
credentials, and already issued credentials can be reused until expiry.
Redis limits reduce issuance abuse, but cannot prevent all abusive relay traffic
or enforce a monthly byte cap. Monitor Cloudflare usage and cost (e.g. at 70% and
90% of the allowance); disable issuance with `TURN_ENABLED=false` and redeploy
if necessary. That stops new credentials only; for urgent abuse, also manage
or revoke the affected key through Cloudflare and check active allocations.
Never expose the key secret to browsers or log the credential response.

## Canonical production deployment

Only repository-root [render.yaml](render.yaml) is canonical.
The duplicate backend-local YAML was removed. Verify the existing Render
service name before syncing the Blueprint; do not create a new service or
change its compute plan accidentally. If the backend is manually managed,
match its dashboard settings to the root YAML. A root-only Blueprint change
may require explicit sync because the backend build root is
`file_sharer_backend`.

| Render setting | Value |
|---|---|
| Existing backend public URL | https://peerlink-backend-fl6p.onrender.com |
| Runtime / root directory | Docker / file_sharer_backend |
| Dockerfile / context | ./Dockerfile / . |
| Health-check path | /ready |
| Shutdown delay | 60 seconds |
| REDIS_URL | Existing rotated TLS URL, secret |
| REDIS_CONNECT_TIMEOUT | 30s |
| REDIS_COMMAND_TIMEOUT | 10s |
| PEERLINK_ALLOWED_ORIGINS | https://p2p-peer-link.vercel.app |
| PEERLINK_TRUSTED_PROXY_CIDRS | Verified ingress CIDRs, otherwise empty |
| PEERLINK_METRICS_TOKEN | Random server-only token, otherwise empty |
| TURN_KEY_ID | Cloudflare TURN key ID, server only |
| TURN_KEY_API_TOKEN | Cloudflare TURN key secret, server only |
| TURN_ENABLED | true (false stops new issuance) |
| TURN_CREDENTIAL_TTL_SECONDS | 21600 by default |

Remove the legacy forwarding boolean from dashboard configuration. Deploy
backend first, then frontend. File data travels on the WebRTC channel, directly or via TURN; a backend
redeploy can interrupt the signaling channel, but should not announce an
intentional sender kick. Refresh stale tabs. `NEXT_PUBLIC_APP_URL` and
`NEXT_PUBLIC_WS_URL` remain public URLs, not secrets.

The health endpoint reads a cached Redis PING result refreshed in a dedicated
worker every 15 seconds, plus live subscription status. An initial missing
sample or a sample older than 35 seconds is considered down. This avoids one
Redis PING per public health request and responds within Render's five-second
HTTP probe budget even if Redis is timing out. It can take up to the refresh/
freshness interval to notice an outage. The shared signaling guard independently
fails closed on Redis operations. While cached readiness is down, new WebSocket upgrades
are rejected without issuing more Redis commands. Docker checks the same `/ready` route with a
five-second curl deadline and a 60-second startup allowance.

SIGTERM first marks readiness down and rejects new sockets; the context-close
listener drains existing sockets with close code 1012 (service restart). It
releases room and shared connection claims with owner checks while Redis is
still available, even without a close callback. Cleanup is parallel and has a
25-second drain budget. If Redis is unavailable, a command times out, or the
process is killed, outstanding claims fall back to their TTLs. The 60-second
Render shutdown allowance leaves time for Spring's graceful HTTP shutdown.
Normal deploys should reconnect using bounded client recovery. A tab with a
valid private reconnect token and newer attempt number can replace a stale room
claim without waiting for its lease. Old clients, expired or revoked tokens, or a
full backend connection quota can still require waiting or a new invite. Deploy
the backend before the new frontend; both tabs should be refreshed before testing
network handover.

References: [Render Blueprint fields](https://render.com/docs/blueprint-spec),
[Render health checks](https://render.com/docs/health-checks),
[Render WebSocket shutdown](https://render.com/docs/websocket).
