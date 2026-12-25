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
is made. Every storage RPC/network wait has a 30-second deadline, final export 120 seconds;
extremely slow devices/huge verification passes can hit these limits and require retry.

## Results in this workspace

18 frontend protocol/worker/invite-code tests passed with Node's test runner. TypeScript checking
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
