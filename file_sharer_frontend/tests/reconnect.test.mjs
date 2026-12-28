import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoader} from './helpers/load-ts.mjs';
import * as protocol from '../src/lib/transfer/protocol.mjs';
import * as policy from '../src/lib/transfer/storagePolicy.mjs';

const flush=async()=>{for(let n=0;n<8;n++)await new Promise(setImmediate);};
function harness(role='receiver', storage={}, options={}){
 const slots=[];let cursor=0;let timerId=0;
 const timers=new Map(),sockets=[],peers=[],channels=[];
 const react={
  useState(value){const i=cursor++;if(!slots[i])slots[i]={value};
   return [slots[i].value,next=>{slots[i].value=typeof next==='function'?next(slots[i].value):next;}];},
  useRef(value){const i=cursor++;return slots[i]??(slots[i]={current:value});},
  useCallback(callback,deps){const i=cursor++;
   if(!slots[i]||deps.some((d,n)=>d!==slots[i].deps[n]))slots[i]={callback,deps};return slots[i].callback;},
  useEffect(){cursor++;},
  useSyncExternalStore(_subscribe,getSnapshot){cursor++;return getSnapshot();},
 };
 class WS{
  static OPEN=1;
  readyState=0;sent=[];
  constructor(){sockets.push(this);}
  send(s){this.sent.push(JSON.parse(s));}
  close(code=1000,reason=''){if(this.readyState===3)return;this.readyState=3;this.onclose?.({code,reason});}
  open(){this.readyState=1;this.onopen?.();}
  message(type,payload,role=this.sent.find(m=>m.type==='join')?.role){this.onmessage?.({data:JSON.stringify({type,code:this.sent.find(m=>m.type==='join')?.code,role,payload})});}
 }
 class DC {
  readyState='connecting';sent=[];
  constructor(){channels.push(this);}
  send(data){this.sent.push(data);}
  close(){if(this.readyState==='closed')return;this.readyState='closed';this.onclose?.();}
  open(){this.readyState='open';this.onopen?.();}
  input(message){this.onmessage?.({data:typeof message==='object'?JSON.stringify(message):message});}
 }
 class PC{
  candidates=[];
  constructor(config){
   // Browsers reject an ICE server URL without a stun:, stuns:, turn: or turns: scheme.
   for(const {urls} of config.iceServers)for(const url of [urls].flat())
    if(!/^(stun|stuns|turn|turns):[^:]+/i.test(url))throw new DOMException('Invalid ICE server URL','SyntaxError');
   if(options.rejectTurn && config.iceServers.some(s=>s.credential))throw new DOMException('TURN unsupported','NotSupportedError');
   this.config=config;peers.push(this);
  }
  async setRemoteDescription(d){this.remoteDescription=d;}
  async setLocalDescription(){}
  async createAnswer(){return {type:'answer',sdp:'test'};}
  async createOffer(){if(options.offerError)throw Error('Offer creation failed');return {type:'offer',sdp:'test'};}
  async addIceCandidate(candidate){this.candidates.push(candidate);}
  createDataChannel(){return new DC();}
  close(){this.closed=true;}
 }
 const mocks={
  react,
  '@/lib/roomCode':{generateCode:()=> 'bbbbbbbbbb',generateTransferId:()=> 'b'.repeat(32),isRoomCode:c=>c.length===10},
  '@/lib/publicConfig':{signalingUrl:()=> 'wss://example.test/signaling'},
  '@/lib/transfer/protocol.mjs':protocol,
  '@/lib/transfer/storagePolicy.mjs':policy,
  '@/lib/transfer/storage':{memorySink:()=>({offset:0,hash:protocol.ZERO,write:async()=>{},checkpoint:async()=>{},close:async()=>{},abort:async()=>{}}),...storage},
 };
 const {load,context}=createLoader({WebSocket:WS,RTCPeerConnection:PC,
  navigator:{storage:{}},setTimeout:(fn,ms)=>{const id=++timerId;timers.set(id,{fn,ms});return id;},
  clearTimeout:id=>timers.delete(id),setInterval:()=>++timerId,clearInterval:()=>{},
 },mocks);
 const {usePeerLink}=load('@/hooks/usePeerLink');
 const render=()=>{cursor=0;return usePeerLink({role});};
 let hook=render();
 return {
  render,context,timers,sockets,peers,channels,get hook(){return hook=render();},
  async connected(){
   await hook.connect('aaaaaaaaaa');sockets[0].open();
   sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
   const dc=new DC();peers[0].ondatachannel({channel:dc});dc.open();await flush();return dc;
  },
  async cleanup(){render().disconnect();await flush();},
 };
}
test('Get on an open receiver does not reconnect on signaling error or stale negotiation timeout',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');
  const timer=[...h.timers.values()][0];
  h.sockets[0].open();h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
  // Connect a real Transfer engine to the fake data channel.
  const pc=h.peers[0];
  const dc={readyState:'open',send(){},close(){this.readyState='closed';this.onclose?.();}};
  pc.ondatachannel({channel:dc});dc.onopen();
  dc.onmessage({data:JSON.stringify({v:protocol.VERSION,type:'manifest',files:[{id:'a'.repeat(32),index:0,name:'test.bin',size:8}]})});
  await flush();
  await h.hook.requestFile(0);
  assert.equal(h.hook.downloadingIndex,0);
  h.sockets[0].onerror();timer.fn();await flush();
  assert.equal(h.sockets[0].readyState,1);
  assert.equal(h.sockets.length,1);
  assert.equal(h.hook.status.includes('Retrying'),false);
 }finally{await h.cleanup();}
});
test('receiver keeps finished checksum duration after the download and resets it on a new request',async()=>{
 const h=harness();
 try{
  const dc=await h.connected(),id='a'.repeat(32),file={id,index:0,name:'empty.bin',size:0};
  dc.input({v:protocol.VERSION,type:'manifest',files:[file]});await flush();
  await h.hook.requestFile(0);
  dc.input({v:protocol.VERSION,type:'preparing',id,checksumProgress:{checkedBytes:0,elapsedMs:0,complete:false}});await flush();
  assert.equal(h.hook.checksumProgresses[id].complete,false);assert.equal(h.hook.progress,0);
  dc.input({v:protocol.VERSION,type:'preparing',id,checksumProgress:{checkedBytes:0,elapsedMs:125,complete:true}});
  dc.input({v:protocol.VERSION,type:'metadata',id,name:file.name,size:0,offset:0,algorithm:protocol.CHECKSUM_ALGORITHM,prefixHash:protocol.ZERO,chunkSize:protocol.CHUNK});
  dc.input({v:protocol.VERSION,type:'eof',id,checksum:protocol.ZERO});await flush();
  assert.equal(h.hook.statusKind,'complete');assert.equal(h.hook.checksumProgresses[id].complete,true);
  assert.equal(h.hook.checksumProgresses[id].elapsedMs,125);
  await h.hook.requestFile(0);assert.equal(h.hook.checksumProgresses[id],undefined);
 }finally{await h.cleanup();}
});
test('sender kick cancels a pending retry and stale timer cannot revive receiver',async()=>{
 const h=harness();
 try{
  const dc=await h.connected();dc.close();await flush();
  const retry=[...h.timers.values()].find(t=>t.ms===1000);
  assert.ok(retry);
  h.sockets[0].message('kicked');await flush();
  retry.fn();await flush();
  assert.equal(h.sockets.length,1);
  assert.equal(h.hook.status,'Disconnected by sender.');
  assert.equal(h.hook.autoDownloadAllowed,false);
 }finally{await h.cleanup();}
});
test('data-channel disconnect is acknowledged and disables retries before channel closes',async()=>{
 const h=harness();
 try{
  const dc=await h.connected();
  dc.input({v:protocol.VERSION,type:'session_end',token:crypto.randomUUID(),reason:'disconnect'});
  await flush();
  assert.ok(dc.sent.some(s=>JSON.parse(s).type==='session_end_ack'));
  assert.equal(h.hook.status,'Disconnected by sender.');
  assert.equal(h.hook.isPeerConnected,false);
  assert.equal([...h.timers.values()].some(t=>t.ms===1000),false);
 }finally{await h.cleanup();}
});
test('sender file cancel stops automatic retry but leaves Get available for a new manual request',async()=>{
 const h=harness();
 try{
  const dc=await h.connected();
  const id='a'.repeat(32);
  dc.input({v:protocol.VERSION,type:'manifest',files:[{id,index:0,name:'test.bin',size:8}]});await flush();
  await h.hook.requestFile(0);
  dc.input({v:protocol.VERSION,type:'cancel',id});await flush();
  assert.equal(h.hook.downloadingIndex,null);
  assert.equal(h.hook.autoDownloadAllowed,false);
  assert.equal(h.hook.isPeerConnected,true);
  assert.equal(h.hook.cancelledTransferVersion,1);
  // Explicit Get starts another transfer on the same connection.
  await h.hook.requestFile(0);
  assert.equal(h.hook.autoDownloadAllowed,true);
  assert.equal(h.sockets.length,1);
 }finally{await h.cleanup();}
});
test('sender Disconnect Peer announces intent and waits for acknowledgement before teardown',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');
  h.sockets[0].message('join');await flush();
  const dc=h.channels[0];dc.open();
  h.hook.disconnectPeer(false);
  const ending=dc.sent.map(s=>JSON.parse(s)).find(m=>m.type==='session_end');
  assert.equal(ending.reason,'disconnect');
  assert.equal(dc.readyState,'open');
  assert.ok(h.sockets[0].sent.some(m=>m.type==='kick_receiver'));
  dc.input({v:protocol.VERSION,type:'session_end_ack',token:ending.token});await flush();
  assert.equal(dc.readyState,'closed');
  assert.equal(h.hook.isPeerConnected,false);
 }finally{await h.cleanup();}
});
test('sender Cancel & Start Over announces departure before closing the room',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');
  h.sockets[0].message('join');await flush();
  const dc=h.channels[0];dc.open();
  h.hook.disconnect();
  const ending=dc.sent.map(s=>JSON.parse(s)).find(m=>m.type==='session_end');
  assert.equal(ending.reason,'disconnect');
  assert.equal(h.sockets[0].readyState,1);
  dc.input({v:protocol.VERSION,type:'session_end_ack',token:ending.token});await flush();
  assert.equal(h.sockets[0].readyState,3);assert.equal(dc.readyState,'closed');
 }finally{await h.cleanup();}
});
test('joined negotiation failure sends only one privacy-safe control report',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');
  h.sockets[0].open();h.sockets[0].message('room_joined');
  h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
  const pc=h.peers[0];pc.connectionState='failed';
  pc.onconnectionstatechange();pc.onconnectionstatechange();await flush();
  const reports=h.sockets[0].sent.filter(m=>m.type==='negotiation_failed');
  assert.equal(reports.length,1);
  assert.deepEqual(reports[0],{type:'negotiation_failed',code:'aaaaaaaaaa',role:'receiver'});
 }finally{await h.cleanup();}
});
test('unjoined signaling timeout cannot send a negotiation report',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  [...h.timers.values()].find(t=>t.ms===20000).fn();await flush();
  assert.equal(h.sockets[0].sent.some(m=>m.type==='negotiation_failed'),false);
 }finally{await h.cleanup();}
});
test('data channel that never opens reports one bounded negotiation timeout',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_joined');
  h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
  const timer=[...h.timers.values()].find(t=>t.ms===30000);
  assert.ok(timer);
  timer.fn();await flush();
  assert.equal(h.sockets[0].readyState,3);
  assert.equal(h.sockets[0].sent.filter(m=>m.type==='negotiation_failed').length,1);
  assert.ok([...h.timers.values()].some(t=>t.ms===1000));
 }finally{await h.cleanup();}
});
test('ICE configuration is valid on both sender offer and receiver answer',async()=>{
 const sender=harness('sender'),receiver=harness();
 try{
  await sender.hook.connect('aaaaaaaaaa');sender.sockets[0].open();
  sender.sockets[0].message('room_created');sender.sockets[0].message('join');await flush();
  const offer=sender.sockets[0].sent.find(m=>m.type==='offer');assert.ok(offer);
  await receiver.hook.connect('aaaaaaaaaa');receiver.sockets[0].open();
  receiver.sockets[0].message('room_joined');receiver.sockets[0].message('offer',offer.payload);await flush();
  const answer=receiver.sockets[0].sent.find(m=>m.type==='answer');assert.ok(answer);
  sender.sockets[0].message('answer',answer.payload);await flush();
  assert.equal(sender.peers[0].remoteDescription.type,answer.payload.type);
  assert.equal(sender.peers[0].remoteDescription.sdp,answer.payload.sdp);
  assert.equal(sender.peers[0].config.iceServers.length,2);
  assert.equal(receiver.peers[0].config.iceServers.length,2);
 }finally{await sender.cleanup();await receiver.cleanup();}
});
test('a sender negotiation error preserves the existing invite and signaling connection',async()=>{
 const h=harness('sender',{}, {offerError:true});
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_created');h.sockets[0].message('join');await flush();
  assert.equal(h.sockets[0].readyState,1);
  assert.equal(h.hook.code,'aaaaaaaaaa');
  assert.equal(h.hook.statusKind,'waiting');
  assert.equal(h.sockets[0].sent.filter(m=>m.type==='negotiation_failed').length,1);
  assert.equal(h.channels[0].readyState,'closed');
  assert.equal(h.timers.size,0);
 }finally{await h.cleanup();}
});
test('a sender negotiation timeout keeps the room available for a new receiver attempt',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_created');h.sockets[0].message('join');await flush();
  const deadline=[...h.timers.values()].find(t=>t.ms===30000);assert.ok(deadline);
  deadline.fn();await flush();
  assert.equal(h.hook.code,'aaaaaaaaaa');assert.equal(h.sockets[0].readyState,1);
  assert.equal(h.channels[0].readyState,'closed');
  // A late candidate from the failed negotiation must not poison the new peer.
  h.sockets[0].message('ice-candidate',{candidate:'old candidate'});await flush();
  h.sockets[0].message('join');await flush();
  h.sockets[0].message('answer',{type:'answer',sdp:'test'});await flush();
  assert.equal(h.peers[1].candidates.length,0);
  h.channels[1].open();await flush();
  assert.equal(h.hook.isPeerConnected,true);assert.equal(h.sockets.length,1);
  assert.equal(h.hook.code,'aaaaaaaaaa');
 }finally{await h.cleanup();}
});
test('a stale Redis sender claim retries the confirmed invite instead of issuing a new code',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');await flush();
  h.sockets[0].close(1013,'Unavailable');await flush();
  [...h.timers.values()].find(t=>t.ms===1000).fn();await flush();
  h.sockets[1].open();h.sockets[1].message('code_taken');await flush();
  assert.equal(h.hook.code,'aaaaaaaaaa');assert.equal(h.sockets.length,2);
  const retry=[...h.timers.values()].find(t=>t.ms===2000);assert.ok(retry);
  retry.fn();await flush();h.sockets[2].open();
  assert.equal(h.sockets[2].sent[0].code,'aaaaaaaaaa');
  h.sockets[2].message('room_created');await flush();
  assert.equal(h.hook.statusKind,'waiting');assert.equal(h.hook.code,'aaaaaaaaaa');
 }finally{await h.cleanup();}
});
test('an initial unconfirmed code collision can still generate a fresh invite',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('code_taken');await flush();
  assert.equal(h.hook.code,null);assert.equal(h.sockets.length,2);
  h.sockets[1].open();assert.equal(h.sockets[1].sent[0].code,'bbbbbbbbbb');
  h.sockets[1].message('room_created');await flush();assert.equal(h.hook.code,'bbbbbbbbbb');
 }finally{await h.cleanup();}
});
test('persistent claim conflict stops after bounded retries without rotating a confirmed invite',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');await flush();
  h.sockets[0].close(1013,'Unavailable');await flush();
  for(const [attempt,delay] of [1000,2000,4000,8000].entries()){
   const retry=[...h.timers.values()].find(t=>t.ms===delay);assert.ok(retry);
   retry.fn();await flush();h.sockets[attempt+1].open();
   assert.equal(h.sockets[attempt+1].sent[0].code,'aaaaaaaaaa');
   h.sockets[attempt+1].message('code_taken');await flush();
  }
  assert.equal(h.sockets.length,5);assert.equal(h.hook.code,'aaaaaaaaaa');
  assert.equal(h.hook.statusKind,'error');assert.equal(h.hook.canRetryConnection,true);
 }finally{await h.cleanup();}
});
test('explicit kick and refresh still replaces the invite after the peer acknowledges departure',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');
  h.sockets[0].message('join');await flush();const dc=h.channels[0];dc.open();
  h.hook.disconnectPeer(true);
  const ending=dc.sent.map(s=>JSON.parse(s)).find(m=>m.type==='session_end');
  assert.equal(ending.reason,'kick');
  dc.input({v:protocol.VERSION,type:'session_end_ack',token:ending.token});await flush();
  h.sockets[1].open();assert.equal(h.sockets[1].sent[0].code,'bbbbbbbbbb');
  h.sockets[1].message('room_created');await flush();
  assert.equal(h.hook.code,'bbbbbbbbbb');assert.equal(h.sockets[0].readyState,3);
 }finally{await h.cleanup();}
});
test('manual retry starts a fresh attempt after the four automatic retries are exhausted',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');
  for(const [attempt,delay] of [1000,2000,4000,8000].entries()){
   h.sockets[attempt].close(1013,'Unavailable');await flush();
   const retry=[...h.timers.values()].find(t=>t.ms===delay);
   assert.ok(retry,`retry delay ${delay}`);
   retry.fn();await flush();
  }
  h.sockets[4].close(1013,'Unavailable');await flush();
  assert.equal(h.hook.statusKind,'error');
  assert.equal(h.hook.canRetryConnection,true);
  await h.hook.retryConnection();
  assert.equal(h.sockets.length,6);
  assert.equal(h.hook.statusKind,'connecting');
  h.sockets[5].close(1013,'Unavailable');await flush();
  assert.ok([...h.timers.values()].some(t=>t.ms===1000));
 }finally{await h.cleanup();}
});
test('cancelling while opening disk storage aborts the late writer without requesting bytes',async()=>{
 let release, opened=false;const aborted=[];
 const disk=new Promise(resolve=>{release=resolve;});
 const h=harness('receiver',{diskSink:()=>{opened=true;return disk;}});
 h.context.navigator.storage={getDirectory(){},estimate:async()=>({quota:1048576})};
 try{
  const dc=await h.connected();
  const id='a'.repeat(32);
  dc.input({v:protocol.VERSION,type:'manifest',files:[{id,index:0,name:'test.bin',size:8}]});await flush();
  const request=h.hook.requestFile(0);await flush();
  assert.equal(opened,true);
  assert.equal(h.hook.statusKind,'preparing');
  const cancelling=h.hook.cancelTransfer();await flush();
  release({offset:0,hash:protocol.ZERO,write:async()=>{},checkpoint:async()=>{},close:async()=>{},abort:async preserve=>aborted.push(preserve)});
  assert.equal(await request,false);await cancelling;await flush();
  assert.deepEqual(aborted,[false]);
  assert.equal(dc.sent.some(s=>JSON.parse(s).type==='request'),false);
  assert.equal(h.hook.downloadingIndex,null);
  assert.equal(h.hook.statusKind,'cancelled');
  assert.equal(h.hook.isPeerConnected,true);
 }finally{await h.cleanup();}
});
test('fatal excessive receive window ends the unusable channel with manual retry',async()=>{
 const h=harness();
 try{
  const dc=await h.connected();
  dc.onmessage({data:new ArrayBuffer(protocol.CHUNK+2049)});
  await flush();
  assert.equal(dc.readyState,'closed');
  assert.equal(h.hook.statusKind,'error');
  assert.equal(h.hook.canRetryConnection,true);
  assert.equal(h.hook.isPeerConnected,false);
  assert.equal([...h.timers.values()].some(t=>t.ms===1000),false);
 }finally{await h.cleanup();}
});
test('starting a new share during the old departure handshake never publishes its manifest to the old peer',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_created');
  h.sockets[0].message('join');await flush();
  const dc=h.channels[0];dc.open();
  h.hook.disconnect();
  const before=dc.sent.length;
  assert.equal(h.hook.shareFiles([new File(['private'],'new-file.txt')]),true);
  assert.equal(dc.sent.length,before);
  await h.hook.connect('bbbbbbbbbb');await flush();
  assert.equal(dc.readyState,'closed');
  assert.equal(h.hook.manifest[0].name,'new-file.txt');
 }finally{await h.cleanup();}
});

const cloudflareIce = [
 {urls:['stun:stun.cloudflare.com:3478','stun:stun.cloudflare.com:443']},
 {urls:['turn:turn.cloudflare.com:3478?transport=udp','turns:turn.cloudflare.com:443?transport=tcp'],
  username:'temporary-user',credential:'temporary-password'}
];
const turnRequests = socket => socket.sent.filter(m=>m.type==='turn_request');
const replyTurn = (socket,servers=cloudflareIce) =>
 socket.message('turn_response',{requestId:turnRequests(socket).at(-1).payload,iceServers:servers});

test('Cloudflare TURN is requested only for a paired room, before offer and answer; direct ICE stays allowed',async()=>{
 const sender=harness('sender'),receiver=harness();
 try{
  await sender.hook.connect('aaaaaaaaaa');sender.sockets[0].open();
  sender.sockets[0].message('room_created',{turnEnabled:true});await flush();
  assert.equal(turnRequests(sender.sockets[0]).length,0);
  sender.sockets[0].message('join');await flush();
  assert.equal(turnRequests(sender.sockets[0]).length,1);
  assert.equal(sender.peers.length,0);
  replyTurn(sender.sockets[0]);await flush();
  const offer=sender.sockets[0].sent.find(m=>m.type==='offer');assert.ok(offer);
  await receiver.hook.connect('aaaaaaaaaa');receiver.sockets[0].open();
  receiver.sockets[0].message('room_joined',{turnEnabled:true});
  receiver.sockets[0].message('offer',offer.payload);await flush();
  assert.equal(turnRequests(receiver.sockets[0]).length,1);
  assert.equal(receiver.peers.length,0);
  replyTurn(receiver.sockets[0]);await flush();
  assert.ok(receiver.sockets[0].sent.find(m=>m.type==='answer'));
  for(const h of [sender,receiver]){
   const config=h.peers[0].config;
   assert.equal(config.iceTransportPolicy,'all');
   assert.equal(config.iceServers.length,4);
   assert.equal(config.iceServers.at(-1).credential,'temporary-password');
   assert.equal([...h.timers.values()].some(t=>t.ms===6000),false);
  }
 }finally{await sender.cleanup();await receiver.cleanup();}
});

test('TURN failure, invalid credentials, and timeout fall back to direct ICE without stopping negotiation',async()=>{
 for(const outcome of ['empty','invalid','timeout']){
  const h=harness();
  try{
   await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
   h.sockets[0].message('room_joined',{turnEnabled:true});
   h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
   if(outcome==='timeout'){
    [...h.timers.values()].find(t=>t.ms===6000).fn();
   }else replyTurn(h.sockets[0],outcome==='empty'?[]:[{urls:['turn:untrusted.test:443?transport=tcp'],username:'a',credential:'b'}]);
   await flush();
   assert.ok(h.sockets[0].sent.find(m=>m.type==='answer'));
   assert.equal(h.peers[0].config.iceServers.length,2);
   assert.equal(h.sockets[0].readyState,1);
   replyTurn(h.sockets[0]);await flush(); // late answer does not create another peer
   assert.equal(h.peers.length,1);
  }finally{await h.cleanup();}
 }
});

test('unmatched TURN response cannot resolve negotiation and kick cancels pending credential wait',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_joined',{turnEnabled:true});
  h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
  h.sockets[0].message('turn_response',{requestId:99,iceServers:cloudflareIce});
  h.sockets[0].message('turn_response',{requestId:1,iceServers:cloudflareIce},'sender');await flush();
  assert.equal(h.peers.length,0);
  h.sockets[0].message('kicked');await flush();
  assert.equal(h.hook.status,'Disconnected by sender.');
  assert.equal(h.peers.length,0);
  replyTurn(h.sockets[0]);await flush();
  assert.equal(h.peers.length,0);
  assert.equal(h.timers.size,0);
 }finally{await h.cleanup();}
});

test('new receiver negotiation on the same sender room obtains fresh credentials',async()=>{
 const h=harness('sender');
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_created',{turnEnabled:true});
  h.sockets[0].message('join');await flush();replyTurn(h.sockets[0]);await flush();
  h.sockets[0].message('join');await flush();
  assert.deepEqual(turnRequests(h.sockets[0]).map(m=>m.payload),[1,2]);
  h.sockets[0].message('turn_response',{requestId:1,iceServers:cloudflareIce});await flush();
  assert.equal(h.peers.length,1);
  replyTurn(h.sockets[0],cloudflareIce.map(s=>({...s,...(s.username?{credential:'fresh'}:{})})));await flush();
  assert.equal(h.peers.length,2);
  assert.equal(h.peers[1].config.iceServers.at(-1).credential,'fresh');
 }finally{await h.cleanup();}
});

test('selected ICE candidate pair identifies actual relay or direct connection without guessing',()=>{
 const {load}=createLoader();
 const {selectedConnectionPath}=load('@/lib/peer/webrtc');
 const report=new Map([
  ['transport',{id:'transport',type:'transport',selectedCandidatePairId:'pair'}],
  ['pair',{id:'pair',type:'candidate-pair',localCandidateId:'local',remoteCandidateId:'remote'}],
  ['local',{id:'local',type:'local-candidate',candidateType:'host'}],
  ['remote',{id:'remote',type:'remote-candidate',candidateType:'srflx'}],
  ['unused',{id:'unused',type:'local-candidate',candidateType:'relay'}],
 ]);
 assert.equal(selectedConnectionPath(report),'direct');
 report.get('remote').candidateType='relay';
 assert.equal(selectedConnectionPath(report),'relay');
 report.delete('transport');report.get('pair').nominated=true;report.get('pair').state='succeeded';
 assert.equal(selectedConnectionPath(report),'relay');
 report.delete('pair');assert.equal(selectedConnectionPath(report),null);
});

test('browser rejecting TURN configuration still offers a direct peer',async()=>{
 const h=harness('sender',{}, {rejectTurn:true});
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  h.sockets[0].message('room_created',{turnEnabled:true});h.sockets[0].message('join');await flush();
  replyTurn(h.sockets[0]);await flush();
  assert.equal(h.peers.length,1);assert.equal(h.peers[0].config.iceServers.length,2);
  assert.ok(h.sockets[0].sent.some(m=>m.type==='offer'));
 }finally{await h.cleanup();}
});

test('Wi-Fi to mobile handover while idle rebuilds connection with the same private claim and fresh TURN credentials',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  const original=h.sockets[0].sent[0].payload;
  assert.match(original.reconnectToken,/^[0-9a-f]{32}$/);
  assert.equal(original.attempt,1);assert.equal(original.resume,false);
  h.sockets[0].message('room_joined',{turnEnabled:true});
  h.sockets[0].message('offer',{type:'offer',sdp:'test'});await flush();
  replyTurn(h.sockets[0]);await flush();
  const first=h.peers[0];
  const dc=first.createDataChannel();first.ondatachannel({channel:dc});dc.open();
  const file={id:'a'.repeat(32),index:0,name:'handover.bin',size:8};
  dc.input({v:protocol.VERSION,type:'manifest',files:[file]});await flush();
  assert.equal(h.hook.isPeerConnected,true);
  // A phone network switch can leave both the old data channel and old socket
  // looking open while ICE reports a lost route.
  first.iceConnectionState='disconnected';first.oniceconnectionstatechange();
  const grace=[...h.timers.values()].find(t=>t.ms===5000);assert.ok(grace);
  assert.equal(dc.readyState,'open');
  grace.fn();await flush();
  assert.equal(dc.readyState,'closed');assert.equal(h.hook.isPeerConnected,false);
  assert.equal(h.sockets[0].readyState,1);
  [...h.timers.values()].find(t=>t.ms===1000).fn();await flush();
  h.sockets[1].open();
  assert.equal(h.sockets[1].sent[0].code,'aaaaaaaaaa');
  assert.equal(h.sockets[1].sent[0].payload.reconnectToken,original.reconnectToken);
  assert.equal(h.sockets[1].sent[0].payload.attempt,2);
  assert.equal(h.sockets[1].sent[0].payload.resume,true);
  h.sockets[1].message('room_joined',{turnEnabled:true});
  h.sockets[1].message('offer',{type:'offer',sdp:'test'});await flush();
  replyTurn(h.sockets[1],cloudflareIce.map(s=>({...s,...(s.username?{credential:'fresh-mobile'}:{})})));await flush();
  const next=h.peers[1].createDataChannel();h.peers[1].ondatachannel({channel:next});next.open();
  next.input({v:protocol.VERSION,type:'manifest',files:[file]});await flush();
  assert.equal(h.hook.isPeerConnected,true);
  assert.equal(h.peers[1].config.iceServers.at(-1).credential,'fresh-mobile');
  assert.equal(await h.hook.requestFile(0),true);
  assert.ok(next.sent.some(s=>JSON.parse(s).type==='request'));
  // The old ICE grace timer cannot tear down the new connection.
  grace.fn();await flush();assert.equal(h.hook.isPeerConnected,true);
 }finally{await h.cleanup();}
});

test('short ICE disconnect that recovers within the grace period keeps the existing channel',async()=>{
 const h=harness();
 try{
  const dc=await h.connected(),pc=h.peers[0];
  pc.connectionState='disconnected';pc.onconnectionstatechange();
  const grace=[...h.timers.values()].find(t=>t.ms===5000);assert.ok(grace);
  pc.connectionState='connected';pc.onconnectionstatechange();grace.fn();await flush();
  assert.equal(dc.readyState,'open');assert.equal(h.hook.isPeerConnected,true);assert.equal(h.sockets.length,1);
 }finally{await h.cleanup();}
});

test('revoked reconnect claim stops retries even if the kick message was lost',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_joined');await flush();
  h.sockets[0].close(1006,'Network lost');await flush();
  const retry=[...h.timers.entries()].find(([,t])=>t.ms===1000);
  h.timers.delete(retry[0]);retry[1].fn();await flush();h.sockets[1].open();
  assert.equal(h.sockets[1].sent[0].payload.resume,true);
  h.sockets[1].message('resume_rejected');await flush();
  assert.equal(h.hook.statusKind,'disconnected');assert.equal(h.hook.autoDownloadAllowed,false);
  assert.equal(h.timers.size,0);assert.equal(h.sockets.length,2);
 }finally{await h.cleanup();}
});

test('Get when the old open-looking data channel cannot send preserves the request for reconnection',async()=>{
 const h=harness();
 try{
  const dc=await h.connected(),file={id:'a'.repeat(32),index:0,name:'handover.bin',size:8};
  dc.input({v:protocol.VERSION,type:'manifest',files:[file]});await flush();
  dc.send=()=>{throw new DOMException('Network changed','OperationError');};
  assert.equal(await h.hook.requestFile(0),false);await flush();
  assert.equal(h.hook.autoDownloadAllowed,true);
  assert.equal(h.hook.isPeerConnected,false);
  assert.ok([...h.timers.values()].some(t=>t.ms===1000));
 }finally{await h.cleanup();}
});

test('unresponsive WebSocket close handshake cannot block negotiation retry',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();
  // A dead TCP path may leave close() waiting for the native close deadline.
  h.sockets[0].close=()=>{h.sockets[0].readyState=2;};
  [...h.timers.values()].find(t=>t.ms===20000).fn();await flush();
  const retry=[...h.timers.values()].find(t=>t.ms===1000);assert.ok(retry);
  retry.fn();await flush();assert.equal(h.sockets.length,2);
  h.sockets[0].onclose({code:1006,reason:'late'});
  assert.equal(h.sockets.length,2);
 }finally{await h.cleanup();}
});

test('stale ICE candidates from the old network do not abort a replacement offer',async()=>{
 const h=harness();
 try{
  await h.hook.connect('aaaaaaaaaa');h.sockets[0].open();h.sockets[0].message('room_joined');
  h.sockets[0].message('ice-candidate',{candidate:'old',usernameFragment:'wifi'});
  h.sockets[0].message('ice-candidate',{candidate:'new',usernameFragment:'mobile'});
  h.sockets[0].message('offer',{type:'offer',sdp:'v=0\r\na=ice-ufrag:mobile\r\n'});await flush();
  assert.equal(h.peers[0].candidates.length,1);
  assert.equal(h.peers[0].candidates[0].usernameFragment,'mobile');
  assert.ok(h.sockets[0].sent.some(m=>m.type==='answer'));
 }finally{await h.cleanup();}
});
