import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const [url, backend, redis] = process.argv.slice(2);
const code = 'aaaaaaaaaa';
const ws = new WebSocket(url.replace(/^http:/, 'ws:') + '/signaling');
const timeout = setTimeout(() => {
  console.error('Container smoke test timed out');
  process.exit(1);
}, 90000);
try {
  const roomCreated = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => ws.send(JSON.stringify({type: 'join', code, role: 'sender'})), {once:true});
    ws.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.type === 'room_created' && m.code === code) resolve();
      else reject(new Error('Unexpected signaling response'));
    }, {once:true});
    ws.addEventListener('error', () => reject(new Error('WebSocket failed')), {once:true});
    ws.addEventListener('close', () => reject(new Error('Closed before room creation')), {once:true});
  });
  await roomCreated;
  const command = async (...args) => (await exec('docker', ['exec', redis, 'redis-cli', ...args])).stdout.trim();
  const roomKey = 'peerlink:v2:room:{' + code + '}:sender';
  const connections = 'peerlink:v3:{ops}:connections';
  assert.notEqual(await command('GET', roomKey), '');
  assert.equal(await command('ZCARD', connections), '1');
  const closed = new Promise(resolve => ws.addEventListener('close', resolve, {once:true}));
  await exec('docker', ['stop', '--time', '60', backend]);
  assert.equal((await closed).code, 1012);
  assert.equal(await command('GET', roomKey), '');
  assert.equal(await command('ZCARD', connections), '0');
  console.log('Docker readiness, SIGTERM WebSocket close and Redis claim cleanup passed.');
} finally {
  clearTimeout(timeout);
  ws.close();
}
