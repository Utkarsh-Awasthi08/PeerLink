# PeerLink test plan and history

## Current cross-platform checks

- Website: `cd file_sharer_frontend && npm test && npx tsc --noEmit`.
- Android/shared core: run `./gradlew :core:test :core:browserInterop :app:assembleDebug` in `file_sharer_android`; see its README for SDK requirements.
- macOS: run `./scripts/swift-local.sh test` in `file_sharer_macos`; see its README for native WebRTC setup.
- Windows: run `.\gradlew.bat :core:test test` in `file_sharer_windows` on Windows; the GitHub Actions workflow packages the prototype. Windows builds require `file_sharer_android/core` in the same checkout.
- Manual acceptance: exercise both directions between website, Mac, Android and Windows; test folders, duplicate names, pause/cancel, reconnect, large files, background behavior, Direct and TURN, and compare source and received file checksums. Nested folders are shared as individual files.

Latest recorded development checks: 103 website tests, 23 shared Kotlin tests, 17 macOS tests with one optional live test skipped, and five Windows desktop tests passed on a Mac. Windows and web/Swift protocol interoperability passed in both directions. These results do not establish that a Windows executable has been built or tested on a Windows PC, nor that the latest Android folder picker has been tested on a device. Re-run suites for the revision being deployed.

## Historical dependable-transfer plan

The sections below record earlier changes, test counts, observations and pending checks from their respective development sessions. Historical versions and results do not describe the current UI or guarantee current deployment status.

Branch at the time: fix/dependable-transfers

## Automated tests

Frontend: run `npm test` in file_sharer_frontend (Node 22+).

The tests drive two connected transfer engines with fake network delivery and delayed/
failing storage. Separate tests run the actual OPFS worker code with simulated disk I/O.

1. Compare the SHA-256 chain against Node crypto, including an empty file.
2. Reject path traversal, reserved filenames, negative sizes, duplicate indices/IDs and names.
3. Complete a file only after all committed writes and checksum verification.
4. Delay a disk write: sender fills at most the advertised window and gets no early ACK (v3 originally allowed only one chunk).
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

The earlier v3 protocol used one 64 KiB chunk in flight. v4 introduced up to
16 chunks (1 MiB) awaiting acknowledgement; v6 preserves the 16-chunk window
with up to 4 MiB outstanding. The v6 checksum is a versioned SHA-256 chain
over fixed 4 MiB blocks, not the conventional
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

## v4 transfer throughput: bounded sliding window

The receiver advertises a window of 1–16 fixed 64 KiB chunks (default 16,
1 MiB). Acknowledgements represent committed bytes and release credit one
chunk at a time. The receive queue has independent binary byte/frame and
control byte/frame bounds. The checksum chain and persisted offsets are
unchanged. v3 and v4 cannot transfer between one another; refresh both tabs.

### Automated and local browser verification

From `file_sharer_frontend`:

```bash
npm test
npx tsc --noEmit
node scripts/benchmark-transfer.mjs
PEERLINK_BROWSER_MANUAL=1 node scripts/browser-transfer-smoke.mjs
```

For the last command open the printed localhost URL in a regular browser.
Run the command again for each browser. It connects two local peers over a real, ordered WebRTC
data channel, writes a generated 4 MiB + 17-byte file
through the actual OPFS worker, independently checks the saved SHA-256,
checks observed outstanding bytes, and removes the generated staging file
on success. It does not require an external signaling server, Redis or TURN.
An optional automated Chromium launch is available with
`CHROME_BIN="/path/to/chrome" node scripts/browser-transfer-smoke.mjs`.

Regression cases include:

- A stalled write or checkpoint fills at most the advertised window; no ACK
  is sent until the checkpoint commits. One committed chunk frees one slot.
- A smaller advertised window works, invalid window values are rejected, and
  a seventeenth queued 64 KiB frame or excessive tiny control frames close
  the protocol.
- Invalid ACKs and premature completion cannot free credit or report success.
- With no ACK, the sender exits on its deadline without emitting EOF.
- Cancel from either side while the window is full; queued bytes are discarded
  before a new request on the same channel. A missing cancel confirmation
  closes the channel instead of allowing a contaminated next transfer.
- Pause drains only already-sent bytes, resume continues, and interruption
  with several outstanding chunks resumes at the last verified checkpoint.
- Empty files, partial final chunks, disk errors, integrity failures, and
  rejection of the previous protocol version.

Results on the development Mac: **62 automated frontend tests passed** (49
previous tests, 13 additional tests and an updated slow-receiver test).
TypeScript and production frontend build passed. Real local browser smoke:

| Browser | File bytes | Peak unacknowledged bytes | Result |
| --- | ---: | ---: | --- |
| Chrome (regular window) | 4,194,321 | 1,048,576 | SHA-256 verified; 485 ms |
| Safari (regular window) | 4,194,321 | 1,048,576 | SHA-256 verified; 511 ms |

These browser timings include local simulated write delay and are smoke test
results, not comparative browser speed benchmarks. A direct headless Chromium
launch exited before reporting a result in the tool environment; the regular browser tests passed.

The synthetic benchmark runs the same v4 code with a one-chunk versus 16-chunk
advertised window, a 4 MiB generated file, 2 ms simulated per-chunk disk work
and fixed ordered-delivery latency. It does not model link bandwidth limits,
packet loss, browsers or real disk I/O. Example measured run:

| Simulated RTT | One chunk (MiB/s) | Sixteen chunks (MiB/s) | Ratio |
| --- | ---: | ---: | ---: |
| 10 ms | 4.22 | 23.10 | 5.5x |
| 50 ms | 1.13 | 15.72 | 13.9x |
| 100 ms | 0.59 | 8.76 | 14.8x |

Peak outstanding bytes were 1,048,576 in all 16-chunk trials. Rates measure
first binary send through delivery of the final data ACK; source hashing
and final export are separate. Results vary between runs.

### End-to-end acceptance and speed comparison

1. Before replacing the old deployment, record v3 baseline with the same
   non-sensitive file (e.g. the 41.6 MB video, then a 256 MiB file), the same
   sender/receiver devices and browsers, Wi-Fi, and storage destination.
   Repeat three times and record median transfer speed and elapsed time from
   Get through verified completion. Keep the source file unchanged.
2. Deploy v4 or use a staging HTTPS frontend whose **exact** origin is allowed
   by the signaling backend. Refresh both browsers and repeat the same
   measurements. Do not mix versions. Use the same storage mode (OPFS vs RAM);
   use a writable regular browser window for larger files.
3. Test on one LAN, on separate internet networks when direct connectivity
   succeeds, Chrome-to-Safari and Safari-to-Chrome, and mobile browsers.
   Lack of TURN can prevent a cross-network connection independently of speed.
4. On a file large enough to observe progress, pause for 10 seconds, resume,
   disconnect the receiver briefly, reconnect while the original sender tab
   remains open, then test cancel and Get again on the same connection.
   Confirm no false success, stale received chunks, or unwanted reconnect
   after intentional cancellation. A user may need manual retry if the
   network interruption exceeds the automatic retry budget.
5. After every successful save compare source and received SHA-256 using
   `shasum -a 256 "/path/to/file"` on each Mac. Both digests must match.
   Verify several queued files and one file larger than the memory fallback
   limit. Use enough free disk space for staging and verified export.
6. Record file size, browser versions, connection type, storage mode, median
   observed speed, end-to-end elapsed time and digest result. A speedup is
   expected mainly when latency left the previous one-chunk sender idle;
   a disk-, CPU- or bandwidth-limited path may show less improvement.

Real multi-device, cross-network, large-file and native browser download
acceptance is still outstanding; local browser smoke tests do not establish
production throughput or NAT reliability.

## Connection regression after the P2 refactor

The second default STUN URL must include the `stun:` scheme. Browsers validate
all configured ICE server URLs when constructing an RTCPeerConnection, so a
single malformed URL can prevent offer/answer creation before any v4 file data
is sent. The reconnect test harness now checks the configured ICE URL schemes.

The added regression tests verify sender offer and receiver answer creation,
sender negotiation failure/timeout without deleting the room, stale ICE after
an abandoned negotiation, stable confirmed invite codes during a stale Redis
claim conflict, bounded recovery when the conflict persists, initial random
code collisions and explicit kick-and-refresh behavior.

The browser smoke script now imports the actual `WebRtcPeer` class rather than
constructing separate unconfigured peers. On the development Mac, regular
Safari successfully negotiated a data channel and verified a 4,194,321-byte
disk-backed transfer with 1,048,576 peak unacknowledged bytes. This test relays
signaling locally in the browser; it does not test the deployed Redis/backend
or a real phone.

After deploying the fix, refresh both devices, create a new share on the Mac,
join using the 10-character code on the phone on the same Wi-Fi, and confirm
the original invite remains visible and the file manifest appears. Download a
small file, then a video. Briefly interrupt the receiver's network and retry
the same invite; the sender must not silently rotate it. Explicitly choosing
kick and refresh must still produce a new code. Repeat on separate networks
if available; without TURN, some network pairs cannot establish a direct path.

## Historical v5: Streaming checksum, source reads and duration

The sender reads one 1 MiB block, hashes it once, then sends its bytes as at most
sixteen 64 KiB messages. Each disk write is acknowledged after flushing. The
frame completing a checksum block is acknowledged only after its checkpoint
is persisted. A fresh transfer starts without a whole-file pre-scan. On
reconnect, the existing source and disk prefix must independently match the
saved digest; uncheckpointed partial data is truncated and replayed. Older
checkpoint formats restart from zero. Refresh both peers when deploying v5.

Both peers show the sender's source checksum progress concurrently with transfer
progress. The duration accumulates time spent reading and hashing source blocks
(including local processing delays), excluding time waiting between blocks for
network credit or pause. The progress updates at start, first new block, about
every half-second as blocks finish, and completion (including empty files).
Final receiver disk verification is separate and still subject to the existing
30-second finalization/export deadline. The final digest authenticates transmitted
bytes against the sender's computed checksum, not an independently supplied hash.

### Automated regression coverage

Run `cd file_sharer_frontend && npm test`. In addition to the existing suite:
- Independent Node SHA-256 chain comparison over full blocks and a short tail.
- Exactly one 1 MiB source read per block; first data is transmitted while the
  next source block is still pending.
- Cancellation during source reads, window waits, and benchmark runs.
- A virtual 1.5 GiB source verifies bounded read-ahead and receiver buffering
  while the destination is stalled; this does not allocate a 1.5 GiB file or
  measure actual browser process memory.
- Receiver writes can transfer buffer ownership to the OPFS worker without
  copying; the last ACK of a block waits for its durable checkpoint.
- Resume refuses mid-block or incorrect hashes, accepts a complete short tail,
  replays uncheckpointed bytes and verifies the resumed result.
- The worker truncates uncheckpointed bytes and detects corruption across
  checksum block boundaries.
- Native and incremental WASM results agree for the same 1 MiB chain.

### Compare native and WASM on a phone

After deployment, visit
https://p2p-peer-link.vercel.app/checksum-benchmark on Android Chrome and macOS
Safari. Keep the browser foregrounded, choose the same locally stored 22 MB
video (then a larger file), and select **Run 3 rounds**. The page shows median
read-plus-hash duration and MiB/s for the old native 64 KiB, current native 1 MiB
and incremental WASM 1 MiB methods. WASM initialization is reported separately;
the 64 KiB chain has different block boundaries, so only the two 1 MiB digests
must match. The benchmark rotates method order and transfers no file bytes.

On a development machine run `node scripts/benchmark-checksum.mjs` from
`file_sharer_frontend` for a synthetic 22 MiB input, or pass a file path.
The benchmark is a local comparison, not a network throughput measurement.
WASM is deliberately benchmark-only until real mobile results justify a switch.

### Manual transfer acceptance

1. Refresh both peers after deployment. On the same Wi-Fi share the 22 MB file
   Mac-to-phone, then phone-to-Mac. Record checksum duration and total time from
   Get to verified save. Repeat for a 1.5 GB locally stored file with disk mode
   and adequate free space. The transfer should progress while checksum advances.
2. Interrupt the network after several MiB, reconnect the original sender tab,
   and verify resume starts at a 1 MiB checkpoint; any trailing uncheckpointed
   bytes may be resent. Cancel and try again; the new download must start cleanly.
3. Compare source and saved file with `shasum -a 256 "/path/to/file"` (or an
   equivalent local SHA-256 tool). Check that both digests match.
4. Observe browser memory for a sustained large disk-mode transfer using
   browser/OS profiling; distinguish the application buffers from total process
   memory, OS caching, and native WebRTC buffers. RAM-mode downloads deliberately
   store the file in memory. A slow mobile disk may still take time to verify or
   export after transfer completes.

### Local v5 verification results (development Mac)

- Frontend: 83 written tests passed; production Next.js build succeeded.
- Regular Chrome smoke: 4,194,321 bytes saved and independently verified via
  an actual WebRTC channel and the v5 OPFS worker; peak outstanding 1,048,576
  bytes, 547 ms including simulated disk delays. Safari was not retested
  because its available window was locked.
- Node benchmark, 22 MiB synthetic source, three rounds (median):
  native 64 KiB 28.34 ms; native 1 MiB 16.75 ms; incremental WASM 1 MiB
  72.46 ms. Matching 1 MiB checksums; WASM initialization 5.22 ms.
  These numbers are not Android Chrome measurements or a transfer speed claim.
- Physical mobile, real large-file disk usage and production cross-device
  resume remain manual acceptance checks.


## v6: 4 MiB checksum blocks, up to 256 KiB file chunks

- Sender reads and hashes one 4 MiB block, then sends its bytes in up to sixteen
  256 KiB messages. The receiver acknowledges every successfully written chunk,
  and persists the checkpoint at 4 MiB boundaries or the final partial block.
- The sender checks its negotiated SCTP message limit: it uses the largest
  supported aligned chunk size (256, 128, 64, 32 or 16 KiB), with 64 KiB when
  the limit is unavailable. The receiver validates the size from v6 metadata
  and its queue/window bounds shrink with smaller messages. The control-message
  limits remain unchanged.
- At that time both browsers showed the selected file chunk size in the transfer status area; the current transfer UI hides it.
  The diagnostic now compares native 64 KiB, 1 MiB and 4 MiB with WASM 4 MiB.
- Refresh both browsers after deployment. v5 and older wire/checkpoint formats
  are incompatible; old partials start again. Interruption within a v6 block
  can require replaying up to 4 MiB, and a reconnect may choose a different
  aligned network chunk size without changing the checksum algorithm.

For real-device testing, use the same local video and Wi-Fi in both directions,
then a larger file. Note the negotiated chunk size in diagnostics if available, checksum duration, typical
download speed, time from Get through verified save, and browser memory if
available. Repeat with the connection interrupted mid-file, and with pause
and cancel. Verify the saved file's SHA-256 independently. Repeat the checksum
benchmark on the same phone using the previous 1 MiB versus current 4 MiB
rows. A lower read-plus-hash duration does not necessarily mean faster WebRTC.

Local v6 verification: 88 written frontend tests passed and the production
Next.js build succeeded. Regular Chrome transferred and independently verified
8,388,625 bytes using actual 262,144-byte messages and the v6 OPFS worker.
Peak unacknowledged bytes were 4,194,304; smoke elapsed time was 1,101 ms
including simulated per-write delays (not a throughput benchmark). The headless
Chrome launch was unavailable, so the regular browser was used.

Local Node benchmark, 22 MiB synthetic source, three rounds (median):
native 64 KiB 29.41 ms; native 1 MiB 18.03 ms; native 4 MiB 20.97 ms;
incremental WASM 4 MiB 82.35 ms. Matching 4 MiB checksums. Larger
blocks were not faster than 1 MiB on this run; mobile performance and real
cross-device speed remain to be measured.

## Cloudflare TURN integration

Tests in `TurnSignalingTest`, `CloudflareTurnServiceTest`, and
`tests/reconnect.test.mjs` verify that:
- the permanent API token is sent only to the Cloudflare HTTPS credential API;
  the response sent to browsers contains temporary credentials only;
- missing or disabled configuration preserves direct-only operation;
- a socket cannot mint credentials before joining, in another room or under a
  false role; a waiting sender without a receiver cannot mint credentials;
- shared limits prevent provider requests and stale counterpart ownership
  prevents credential delivery; credentials are never sent through Redis Pub/Sub;
- provider errors, timeout and invalid ICE server data allow direct negotiation;
- each new negotiation requests its own credentials, mismatched or late responses
  are ignored and kicking during the wait cancels negotiation;
- the selected ICE pair determines the direct/relay label, not the presence of
  an unused relay candidate.

The opt-in `RedisAbuseIntegrationTest` exercises the atomic shared TURN limit
with two independent Redis clients and confirms expiry. Run
`PEERLINK_REDIS_INTEGRATION=true mvn test` with a disposable local Redis.
Run `npm test`, `npx tsc --noEmit` and a production `npm run build` in the frontend.

Manual deployment verification (after backend and frontend deploy):
1. In Render, confirm the service has `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`
   (do not copy values into a screenshot or logs), and `/ready` responds 200.
2. Refresh both tabs. Connect two devices on the same Wi-Fi and send a small
   file. Expect success; likely the path label is Direct (P2P).
3. Repeat from genuinely separate networks (e.g. Mac on Wi-Fi, Android on
   mobile data, or sender in Lucknow and receiver in Bhopal). Wait for the
   negotiated path label. On a direct-blocked network expect TURN relay;
   a direct label is also a valid success if ICE finds a direct path.
4. Transfer a larger file and verify completion. Disconnect/reconnect the
   receiver during a disk transfer and confirm the original invite and
   resume still work, if the browser preserves the partial.
5. Confirm Cloudflare shows usage for a relayed transfer and Render metrics
   show credential issuance. A credential issuance alone does not prove
   TURN relayed data. On Chromium, `chrome://webrtc-internals` can confirm
   that the selected candidate pair contains a relay candidate. Some browsers
   do not expose candidate pair stats, so an absent label is not evidence of failure.
6. On staging, disable TURN with `TURN_ENABLED=false` and redeploy. Confirm
   local direct transfers still work, the browser does not request credentials
   and restrictive networks may fail. Restore TURN afterwards.

These automated tests mock the Cloudflare API and browser peer connections;
they cannot establish a real relay path, validate the deployed secret, or
test live billing. Never force relay for all production transfers simply to
test it.

Local verification of this change: 94 frontend tests passed, TypeScript checking
and the production Next.js build passed. Backend test compilation and packaging
passed, and 34 unit tests passed through the existing offline reflection harness
using JUnit assertions and Mockito. Standard Maven Surefire could not run
because its JUnit platform provider was not cached and Maven Central was
unavailable. The packaged backend started with dummy TURN configuration,
/live returned 200 and /ready returned 503 with intentionally unavailable Redis.
The opt-in real-Redis tests and Prometheus rule tests were not run locally.
Live Cloudflare credentials, relay traffic and billing still require the manual
deployment checks above.


## Wi-Fi/mobile-data handover regression

Frontend simulation tests run the actual controller, signaling and transfer code:
- Disconnect ICE while the receiver is idle and the old WebSocket/data channel
  still look open; after five seconds, negotiate again with the same room,
  private token, higher attempt and fresh TURN credentials. Request the same file.
- Recover within five seconds without replacing the data channel.
- Ignore a stale ICE candidate from the previous negotiation; retry even if the
  dead signaling socket never completes its close handshake.
- Preserve Get when its first request fails to send; stop retrying if the
  original receiver's claim was revoked.

Backend tests validate join credentials, hash tokens before Redis, prevent token
relay and prevent revoked callers from joining. The opt-in local Redis test
exercises token-based takeover on two independent connections, stale-owner
fencing, release and rejoin, sender recovery, and kick revocation. Use a
disposable local Redis only: `PEERLINK_REDIS_INTEGRATION=true mvn test`.

Manual acceptance after backend-first deployment and refreshing both tabs:
1. Mac sender and Android receiver on the same Wi-Fi; join and wait for the manifest.
2. Turn off Wi-Fi only on the phone, wait for mobile data, keep both pages open,
   then tap Get. The sender should retain its code; the receiver should reconnect,
   request the file and verify its checksum. A short interruption may recover without
   replacing the channel. The path may be direct or TURN depending on ICE.
3. Repeat in reverse and during an active disk-backed download. Confirm that
   progress resumes at a saved checksum boundary and the final file matches.
4. With the receiver offline, kick it from the sender; restore the network.
   Confirm the original tab cannot take over the room automatically.
5. Inspect backend metrics/health and the actual selected connection path if
   the new network cannot negotiate. No physical phone test is implied by simulation.


Local verification for this change: all 102 frontend tests and TypeScript checking
passed; the production Next.js build passed with the configured HTTPS/WSS URLs.
The backend compiled and packaged, and all 37 backend unit test methods passed
through the existing temporary JUnit/Mockito reflection harness. The normal
Maven/Surefire test command could not resolve its uncached JUnit platform provider.
Docker was not running and no local Redis executable was available, so the new
actual-Redis integration test and physical device acceptance checks are pending.


## Simplified transfer display

The sender and receiver screens no longer render individual checksum progress or
negotiated chunk size. The sender mini-player keeps overall transfer progress and
a general preparation status. Checksum verification, diagnostics on the dedicated
benchmark page, and negotiated chunk size are unchanged. A rendering regression
covers both transfer screens and the mini-player with active checksum telemetry.

During a manual transfer, click plain page text and blank areas, scroll the page,
and open/close the navigation menu. These actions should not cancel the connection.
The sender may also navigate via the website's internal links and return to its
sharing screen because its controller lives in the root layout. Navigating away
from the receiver's download route may dispose its controller and interrupt the
download; both roles can be interrupted by a full page reload or tab closure.
