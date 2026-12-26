import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoader} from './helpers/load-ts.mjs';
import * as protocol from '../src/lib/transfer/protocol.mjs';
import * as policy from '../src/lib/transfer/storagePolicy.mjs';

const flush=async()=>{for(let n=0;n<8;n++)await new Promise(setImmediate);};
function harness(role='receiver', storage={}){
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
  message(type,payload){this.onmessage?.({data:JSON.stringify({type,code:'aaaaaaaaaa',payload})});}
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
  constructor(){peers.push(this);}
  async setRemoteDescription(d){this.remoteDescription=d;}
  async setLocalDescription(){}
  async createAnswer(){return {type:'answer',sdp:'test'};}
  async createOffer(){return {type:'offer',sdp:'test'};}
  async addIceCandidate(){}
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
