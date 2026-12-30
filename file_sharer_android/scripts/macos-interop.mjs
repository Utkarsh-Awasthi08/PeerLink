// Bridge the real Kotlin and Swift protocol harnesses, with byte-for-byte verification.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [android, mac] = process.argv.slice(2);
assert(android && mac, 'Pass the Kotlin and Swift harness executable paths');
const directory = await mkdtemp(join(tmpdir(), 'peerlink-native-interop-'));
const bytes = Buffer.alloc(4 * 1024 * 1024 + 123);
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
async function run(sender, receiver, label) {
  const source = join(directory, 'source.bin'), target = join(directory, label + '.bin');
  await writeFile(source, bytes);
  const a = spawn(sender, ['sender', source], { stdio: ['pipe', 'pipe', 'inherit'] });
  const b = spawn(receiver, ['receiver', target], { stdio: ['pipe', 'pipe', 'inherit'] });
  const ar = createInterface({ input: a.stdout }), br = createInterface({ input: b.stdout });
  try {
    await new Promise((resolve, reject) => {
      const done = new Set();
      const timer = setTimeout(() => reject(new Error('Native interoperability timed out')), 30_000);
      const fail = error => { clearTimeout(timer); reject(error); };
      function bridge(reader, from, to) {
        reader.on('line', line => {
          try {
            const m = JSON.parse(line);
            if (m.type === 'done') {
              done.add(from);
              if (done.size === 2) { clearTimeout(timer); resolve(); }
            } else if (m.type === 'error') fail(Error(m.message));
            else if (m.type === 'binary' || m.type === 'control') to.stdin.write(line + '\n');
            else fail(Error('Unexpected frame'));
          } catch (error) { fail(error); }
        });
        from.on('error', fail);
        from.on('exit', code => { if (code !== 0 || !done.has(from)) fail(Error('Harness exited before completion')); });
        to.stdin.on('error', fail);
      }
      bridge(ar, a, b); bridge(br, b, a);
    });
    assert.deepEqual(await readFile(target), bytes);
    console.log('PASS: ' + label + '; ' + bytes.length + ' bytes verified');
  } finally { ar.close(); br.close(); a.stdin.end(); b.stdin.end(); a.kill(); b.kill(); }
}
try {
  await run(android, mac, 'Android-to-macOS');
  await run(mac, android, 'macOS-to-Android');
} finally { await rm(directory, { recursive: true, force: true }); }
