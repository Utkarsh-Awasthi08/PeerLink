// Minimal test-only local WebSocket endpoint. Checks the handshake origin and
// exact PeerLink join/turn envelope. It never contacts the production backend.
import http from 'node:http';
import {createHash} from 'node:crypto';
const sockets = new Set();
const server = http.createServer();
server.on('upgrade', (req, socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  if (req.url !== '/signaling' || req.headers.origin !== 'https://p2p-peer-link.vercel.app') {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let incoming = Buffer.alloc(0), room;
  function send(m) {
    const body = Buffer.from(JSON.stringify(m));
    const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81,126,body.length >> 8,body.length & 255]);
    socket.write(Buffer.concat([header,body]));
  }
  socket.on('data', data => {
    incoming = Buffer.concat([incoming,data]);
    try {
      while (incoming.length >= 2) {
        const op = incoming[0] & 15, masked = incoming[1] & 128;
        let length = incoming[1] & 127, head = 2;
        if (length === 126) { if (incoming.length < 4) return; length = incoming.readUInt16BE(2); head = 4; }
        if (length === 127 || !masked) throw Error('Unexpected WebSocket frame');
        if (incoming.length < head + 4 + length) return;
        const key = incoming.subarray(head,head+4), body=Buffer.from(incoming.subarray(head+4,head+4+length));
        incoming=incoming.subarray(head+4+length);
        for (let i=0;i<body.length;i++) body[i]^=key[i%4];
        if (op === 8) { socket.end(); return; }
        if (op !== 1) continue;
        const m=JSON.parse(body.toString());
        if (m.type==='join' && /^[0-9a-hjkmnp-tv-z]{10}$/.test(m.code) && m.role==='sender' &&
            /^[a-f0-9]{32}$/.test(m.payload?.reconnectToken) && m.payload.attempt===1 && m.payload.resume===false) {
          room=m.code; send({type:'room_created',code:room,role:'sender',payload:{turnEnabled:true}});
        } else if (room && m.code===room && m.role==='sender' && m.type==='turn_request' && m.payload===1) {
          send({type:'turn_response',code:room,role:'sender',payload:{requestId:1,iceServers:[{urls:['turn:turn.cloudflare.com:3478?transport=udp'],username:'test',credential:'temporary'}]}});
        } else throw Error('Invalid claim or envelope');
      }
    } catch { socket.destroy(); }
  });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
process.on('SIGTERM', () => { for(const s of sockets)s.destroy(); server.close(()=>process.exit(0)); });
