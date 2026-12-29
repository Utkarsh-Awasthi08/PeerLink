// Runs the actual website's v6 Transfer class against the Swift engine.
// No external service, browser-specific storage, or network is involved.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { Transfer, CHECKSUM_BLOCK, ZERO, manifest } from '../../file_sharer_frontend/src/lib/transfer/protocol.mjs';

globalThis.crypto ??= webcrypto;
const harness = process.argv[2];
assert(harness, 'Pass the compiled ProtocolHarness path');
const directory = await mkdtemp(join(tmpdir(), 'peerlink-interop-'));
const bytes = Buffer.alloc(CHECKSUM_BLOCK + 123);
for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 255;

async function run(swiftRole, filePath) {
  const child = spawn(harness, [swiftRole, filePath], { stdio: ['pipe', 'pipe', 'inherit'] });
  const read = createInterface({ input: child.stdout });
  let engine, jsDone = false, swiftDone = false;
  const received = [];
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Interop test timed out')), 30_000);
    function fail(error) { clearTimeout(timer); reject(error); }
    function check() { if (jsDone && swiftDone) { clearTimeout(timer); resolve(); } }
    function send(data) {
      const binary = typeof data !== 'string';
      child.stdin.write(JSON.stringify({
        type: binary ? 'binary' : 'control',
        data: Buffer.from(binary ? new Uint8Array(data) : data).toString('base64'),
      }) + '\n');
    }
    child.stdin.on('error', fail);
    child.on('error', fail);
    child.on('exit', code => {
      if (code !== 0 || !swiftDone) fail(new Error('Swift harness exited before completion: ' + code));
    });
    engine = new Transfer(send, {
      manifest: files => {
        if (swiftRole !== 'sender') return fail(new Error('Unexpected manifest'));
        engine.receive(files[0], {
          offset: 0, hash: ZERO,
          write: async data => received.push(Buffer.from(new Uint8Array(data))),
          checkpoint: async () => {},
          close: async () => {},
          abort: async () => {},
        }).catch(fail);
      },
      request: request => {
        if (swiftRole !== 'receiver') return fail(new Error('Unexpected request'));
        const entry = { id: 'a'.repeat(32), index: 0, name: 'browser.bin', size: bytes.length };
        engine.sendFile(entry, new Blob([bytes]), request).catch(fail);
      },
      complete: () => { jsDone = true; check(); },
      sent: () => { jsDone = true; check(); },
      error: fail,
    }, 30_000);
    read.on('line', line => {
      try {
        const m = JSON.parse(line);
        if (m.type === 'done') { swiftDone = true; check(); }
        else if (m.type === 'error') fail(new Error(m.message));
        else if (m.type === 'control') engine.input(Buffer.from(m.data, 'base64').toString());
        else if (m.type === 'binary') {
          const buf = Buffer.from(m.data, 'base64');
          engine.input(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        } else fail(new Error('Unknown harness message'));
      } catch (error) { fail(error); }
    });
    if (swiftRole === 'receiver') {
      engine.emit({ type: 'manifest', files: manifest([{ id: 'a'.repeat(32), index: 0, name: 'browser.bin', size: bytes.length }]) });
    }
  });
  try {
    await completed;
    if (swiftRole === 'sender') assert.deepEqual(Buffer.concat(received), bytes);
    else assert.deepEqual(await readFile(filePath), bytes);
    console.log(`PASS: ${swiftRole === 'sender' ? 'Swift → browser' : 'browser → Swift'}; ${bytes.length} bytes verified`);
  } finally {
    engine?.close(); child.stdin.end(); child.kill(); read.close();
  }
}

try {
  const source = join(directory, 'native.bin');
  await writeFile(source, bytes);
  await run('sender', source);
  await run('receiver', join(directory, 'received.bin'));
} finally { await rm(directory, { recursive: true, force: true }); }
