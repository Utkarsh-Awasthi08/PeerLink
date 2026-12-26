# Dependable transfers: written test plan

Branch: fix/dependable-transfers

## Automated tests

Frontend: run `npm test` in file_sharer_frontend (Node 22+).

The tests drive two connected transfer engines with fake network delivery and delayed/
failing storage. Separate tests run the actual OPFS worker code with simulated disk I/O.

1. Compare the SHA-256 chain against Node crypto, including an empty file.
2. Reject path traversal, reserved filenames, negative sizes, duplicate indices/IDs and names.
3. Complete a file only after all committed writes and checksum verification.
4. Delay a disk write: sender sends at most one chunk and gets no early ACK.
5. Flip a byte: checksum failure prevents successful completion.
6. Deliver EOF before the declared size: reject and discard the partial.
7. Resume at a saved chunk boundary: validate the prefix and send only the remainder.
8. Reject a checkpoint that does not match the source file.
9. Cancel while waiting for an ACK: sender exits promptly.
10. Close a connection or stop responding: pending waits reject or time out.
11. Throw a disk-full error: no ACK, successful completion or partial retention.
12. Exceed the receive window: reject instead of building an unbounded queue.
13. Simulate short OPFS writes: worker finishes every byte and flushes before its reply.
14. Corrupt a saved partial: worker rejects the resume checkpoint.
15. Give the worker a wrong final checksum: disk verification fails.
16. Drop an active transfer after a committed chunk, keep its checkpoint, and finish on a new connection.

Backend: run `mvn test` in file_sharer_backend.

- Redis failure returns readiness 503 while liveness remains 200; no internal exception leaks.
- A PONG without an active signaling subscription is still not ready.
- Heartbeats require a valid room code and role.
- Invite codes accept exactly ten Crockford Base32 characters and reject old codes.
- A revoked room owner cannot renew a lease.
- A valid heartbeat renews ownership without publishing a negotiation message.

Backend tests mock Redis. They do not prove atomic Lua behavior against a running Redis instance.

## Browser acceptance checks still required

Use current desktop Chrome, Firefox and Safari plus iOS/Android devices.
No live browser or real Redis integration result is claimed by the automated tests.

- Transfer empty, small and multi-gigabyte files; compare original and saved bytes.
- Save several files to a selected folder, ensuring there is only one saved result.
- Interrupt Wi-Fi, reconnect and confirm the sender sends only bytes after the saved offset.
- Reload the receiver and click Get again; keep the sender tab open.
- Cancel during source checking, a disk write and final verification.
- Deny storage access / exhaust quota: show an error, with no large RAM fallback.
- Keep a room active for longer than 15 minutes; join/reconnect with the same invite.
- Stop Redis, verify /live=200 and /ready=503, then restore it and retry signaling.
- Run two backend instances against one Redis; kick/rejoin across instances.
- Run concurrent tabs: opening a new tab must not delete another tab's partial files.

## Explicit limits and tradeoffs

The first v3 protocol uses one 64 KiB chunk in flight. This prioritizes bounded storage
and correctness; high-latency links may be slower than the former 8 MiB pipeline.
The checksum is a versioned SHA-256 chain over fixed 64 KiB chunks, not the conventional
SHA-256 digest printed by shasum. It checks bytes against the sender's source; it is not
an independent authenticity check of a malicious sender.

Large files are staged in browser OPFS and verified from disk before export. This
requires browser storage quota and potentially space for both staging and the exported
file. Browsers without OPFS have a 32 MiB RAM cap. A present-but-failing OPFS API causes
a visible error, not RAM fallback.

Partial bytes live in OPFS; offsets/checksum checkpoints are in localStorage. Retrying
or reloading the receiver can resume while the sender keeps the same staged files and
transfer IDs. Sender reload, new invites, revoked permissions and browser storage eviction
can require restarting. Checkpoints older than 24 hours are not resumed automatically.
Browser background throttling may interrupt heartbeats; no background-service guarantee
is made. Storage RPCs and protocol ACK/idle waits have a 30-second deadline. The receiver
finalization and sender completion ACK also time out after 30 seconds; the selected-folder
pipe has an internal 120-second timeout but is subject to that shorter outer deadline.
Extremely slow devices or huge verification passes can hit these limits and require retry.

## Results in this workspace

29 frontend protocol/worker/invite-code/storage/reconnect tests passed with Node's test runner. TypeScript checking
passed. The backend compiled and packaged successfully. Its six new test methods passed
through a temporary reflection harness using the existing JUnit assertions and Mockito
dependencies. Standard Maven Surefire execution was blocked: its missing JUnit provider
could not be downloaded because Maven Central DNS was unavailable. A temporary writable
cache did not resolve the network restriction. Run mvn test normally in CI before merge.

No real Redis, Render deployment, Vercel deployment, browser quota, native download UI,
or physical multi-device tests were executed in this session.

Invite-code tests additionally verify the ten-character generator and that internal
transfer IDs remain 32 hexadecimal characters. Current Redis defaults are 30 seconds
for TCP connection setup and 10 seconds for commands/initialization.

## Safari storage regression

The screenshot's generic UnknownError does not by itself prove physical RAM exhaustion.
The compatibility path now labels storage-open failures, preserves the original DOM
exception name for diagnosis, closes/terminates failed workers, and offers an explicit
memory option for files no larger than 64 MiB. The default RAM cap remains 32 MiB.

Four regression tests simulate Safari's UnknownError, verify failed-worker cleanup,
exercise a 41.6 MiB explicit memory download, enforce both memory limits and declared
size, and verify cancellation clears buffers. Actual Safari Private Browsing and native
save/download behavior still require browser acceptance testing after deployment.

## Intentional-close and download-start regression tests

The hook tests execute the actual transpiled usePeerLink hook with simulated React hooks,
WebSockets, peer connections, data channels and timers. They verify:

- Get on an open channel survives a signaling error and a stale negotiation timeout.
- A kick cancels an already-scheduled reconnect; firing the stale timer does nothing.
- A direct session-end signal is acknowledged and stops retries before channel closure.
- Per-file cancel stops queued/automatic work; an explicit Get reuses the live connection.
- Sender Disconnect Peer waits for the acknowledgement before closing the data channel.
- Sender Cancel & Start Over sends intent before closing the signaling room.

An additional protocol test verifies that departure signals bypass queued disk writes.
All 29 frontend tests and TypeScript checking passed locally. Real Safari/Chrome
multi-device verification after frontend deployment remains outstanding.

## P1 public operations and abuse controls

Branch: fix/operations-abuse-controls.

Backend unit tests (OperationsTest) cover:

- An untrusted direct client cannot spoof the forwarded IP; trusted chains
  ignore injected left-hand prefixes, reject malformed/duplicate headers,
  require explicit non-/0 CIDRs and handle IPv6.
- Distributed admission denial removes the local socket; Redis outage fails
  closed and attempts owner-safe cleanup even if the admission response was lost.
- A shared rate-limit rejection stops processing before joining or relaying.
- Shutdown releases room and connection claims exactly once without relying
  on close callbacks, rejects new connections, and tolerates failed cleanup.
- Ambiguous room claims are cleaned up by exact owner ID.
- Negotiation feedback is session-bound, rejects arbitrary payloads and is
  never relayed to peers.
- Public readiness requests do not generate Redis commands, and draining
  is not ready. Metrics are opt-in, bearer-protected and contain no secrets.

The RedisAbuseIntegrationTest executes the actual production Lua scripts with
two independent Redis connections against a disposable local Redis. It checks
concurrent global/IP admission, shared message limits, stale-owner removal,
lease expiry, replacement admission and rate-counter expiry. Run it with
`PEERLINK_REDIS_INTEGRATION=true mvn test` inside file_sharer_backend while
a disposable Redis is listening on 127.0.0.1:6379. It uses unique test keys,
not the production namespace, and deletes only those test keys.

Frontend regression tests cover bounded negotiation failure reports (once per
attempt, no payload), no report before membership, and timeout if the negotiated
data channel never opens; the existing open-channel and deliberate-close
regressions are retained.

CI: .github/workflows/operations-tests.yml runs Maven tests with a Redis
service, frontend tests and TypeScript checks, and Prometheus rule validation
and evaluation of example alert time series. A Docker smoke job builds the
production image, checks Docker readiness, creates a real room against disposable
Redis, sends SIGTERM and asserts the 1012 close plus released Redis room and
connection claims. Run the same test locally with Docker and Node 22 via
`bash file_sharer_backend/scripts/container-smoke.sh`. Review all results before
merging.

Manual verification before production:

- In staging use two backend processes on one Redis: verify the 21st same-IP
  socket and 301st total socket are rejected, and closing a socket admits a
  replacement. Kill a process without cleanup and verify connection lease
  expiry. Verify owner-safe room cleanup and existing WebRTC behavior.
- Confirm actual Render forwarding CIDRs and spoof resistance as described in
  OPERATIONS.md. Do not enable broad proxy trust.
- Stop/restart Redis with sockets open; /live must remain 200 and /ready must
  become 503, then recover. Verify readiness response latency is below 5s and
  no new signaling can bypass a failed Redis guard.
- Send SIGTERM with several joined sockets; check 1012 close, no new admissions
  and the released Redis keys. Also test a Redis outage during shutdown.
- Build the Docker image and inspect its /ready-based health status; verify
  actual Render health checks and the shutdown delay in dashboard.
- Configure the metrics secret and private alert collector; verify 401/404
  access checks, fired and recovered notifications, and Upstash usage.
- TURN availability/cost checks are deferred until a TURN provider is chosen.

### Operations results in this workspace

- Frontend: **32 tests passed**, TypeScript checking passed.
- Backend: offline Maven package succeeded. **22 unit test methods passed** via
  the existing local JUnit-assertion/Mockito reflection harness, including the
  earlier test methods. Maven Surefire remains blocked by its missing
  surefire-junit-platform 3.2.5 dependency; its normal CI run is required.
- Actual packaged backend smoke (prod profile, deliberately unavailable local
  Redis, temporary token): /live 200, /ready 503, /metrics without bearer 401,
  authenticated metrics show Redis and readiness down, new WebSocket closes
  with retryable 1013, SIGTERM logs a completed empty drain.
- YAML syntax, shell/Node container smoke script syntax, canonical deployment
  path consistency, and git diff whitespace checks passed.
- Not run locally: Redis integration test (no running Redis), live Docker
  container smoke (Docker daemon stopped), promtool rule execution (not
  installed), Render/Upstash multi-instance deployment, proxy-source verification,
  actual alert delivery, or physical browser transfer tests. The CI workflow
  supplies the real Redis, Docker and promtool runs after push.

## P2 product quality and maintainability

Branch: fix/product-quality-maintainability.

The frontend hook now delegates to independently testable modules for signaling,
WebRTC, transfer-session state, destination selection/export and resource cleanup.
The original protocol, disk worker, room-code and intentional-close tests remain.
The TypeScript test loader executes the actual dependency graph with isolated
browser globals, rather than copying logic into test snippets.

### Written regression coverage

- Classify permission denial, quota exhaustion, unavailable OPFS, checksum failures,
  timeout and folder-picker cancellation into recovery instructions; do not expose
  arbitrary exception text.
- An OPFS open failure does not silently switch to RAM; explicit memory selection
  and the missing-API default path remain separate, and quota rejection opens no writer.
- Cancelling folder selection keeps the previous folder; only verified completion
  exports to that folder.
- Cancel while disk storage is still opening: abort the late sink without retaining
  a partial, sending a file request or changing cancellation status.
- Release a wake lock that resolves after cancellation.
- Browser download handoff removes the temporary anchor, revokes the object URL
  and requests staging cleanup; clearing received state releases the retained Blob.
- An obsolete asynchronous WebRTC offer cannot update a replacement connection.
- Exhaust four automatic retries, then retry manually with a new bounded budget.
- Fatal receive-window violations stop the unusable data channel and permit
  explicit retry without automatic reconnect loops.
- Starting a new share during an old departure handshake cannot publish the new
  manifest to the previous receiver.
- Two connected transfer sessions use the actual v3 protocol to share, receive
  and verify a file; the same staged source retains its transfer ID, and success
  is recorded only after the receiver's confirmation.
- Typed state snapshots remain immutable; subscription cleanup works.
- Render the actual status and progress components: polite information, assertive
  errors, a labelled retry control, bounded progress values and no per-chunk live
  region announcements.
- The Next.js configuration has no upload/download proxy rewrites, preserves
  invite privacy headers and rejects local/insecure production signaling.
- Public copy no longer promises unlimited sizes, zero RAM usage or independent
  end-to-end identity verification; obsolete marketing artwork is removed.

### Browser acceptance checklist

Automated browser simulations and server rendering do not replace testing native
APIs and assistive technology. Before a public rollout:

- Use actual Safari (including Private Browsing), Chrome and Firefox with a small
  file, the previously problematic 41.6 MB video, and a large disk-backed file.
  Verify original/saved bytes and graceful quota/permission failures.
- Use keyboard-only navigation and VoiceOver/NVDA: file picker, invite form, copy
  controls, QR dialog (focus stays inside, Escape closes and returns focus), Get,
  Cancel, Retry, progress, completion, and error announcements.
- Deny clipboard access: the copy action must not incorrectly report success.
- Cancel the folder picker, choose a writable empty folder, and check native save
  prompts; deny browser downloads and verify that a request is not represented
  as a guaranteed saved file.
- Add files during an active transfer, queue multiple downloads, cancel and start
  a fresh share promptly. Verify no unintended receiver reconnection or stale
  manifest, and that navigation preserves the sender session.
- Force WebSocket loss while WebRTC remains open, then lose the actual data channel:
  progress must survive signaling-only loss; interrupted disk transfers can resume.
- Compare the rendered public pages at mobile and desktop widths and verify the
  updated README against configured production settings.

### P2 results in this workspace

- **49 frontend tests passed** (32 existing plus 17 new regressions), using
  `npm test`. TypeScript `npx tsc --noEmit` passed.
- Production frontend build with the configured HTTPS/WSS origins passed.
- Git diff whitespace checks passed.
- No backend code, wire-format version, TURN configuration, deployment settings
  or Redis credentials were changed. Real Safari/Chrome/device transfers,
  assistive-technology acceptance and production deployment remain unverified.
