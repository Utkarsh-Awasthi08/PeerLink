import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {readFileSync,existsSync} from 'node:fs';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createLoader} from './helpers/load-ts.mjs';
import {StorageUnavailableError} from '../src/lib/transfer/storagePolicy.mjs';
import {ZERO} from '../src/lib/transfer/protocol.mjs';

const file={id:'a'.repeat(32),index:0,name:'video.mov',size:8};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const sink=()=>({offset:0,hash:ZERO,write:async()=>{},checkpoint:async()=>{},close:async()=>{},abort:async()=>{}});
test('storage errors explain recovery without exposing platform details',()=>{
 const {load}=createLoader();
 const {explainFailure}=load('@/lib/peer/errors');
 assert.equal(explainFailure(new DOMException('private path','QuotaExceededError')).kind,'storage-quota');
 assert.match(explainFailure(new DOMException('private path','QuotaExceededError')).message,/Free space/);
 assert.equal(explainFailure(new StorageUnavailableError('open',new DOMException('private path','NotAllowedError'))).kind,'storage-permission');
 assert.equal(explainFailure(new StorageUnavailableError('open',new DOMException('private path','UnknownError'))).kind,'storage-unavailable');
 assert.equal(explainFailure(new Error('Resume checkpoint does not match source')).kind,'integrity');
 assert.equal(explainFailure(new Error('Transfer timed out')).kind,'timeout');
 assert.equal(explainFailure(new Error('Receiving timed out; retry to resume')).reconnect,true);
 assert.equal(explainFailure(new DOMException('closed picker','AbortError'),'folder').kind,'cancelled');
 assert.equal(explainFailure(new Error('internal /private/user/path')).message.includes('/private/'),false);
 assert.match(explainFailure(new Error('Duplicate destination name'),'manifest').message,/Rename one/);
});
test('disk destination does not silently fall back to memory after an OPFS error',async()=>{
 const error=new StorageUnavailableError('open',new DOMException('temporary','UnknownError'));
 const memoryCalls=[];
 const {load}=createLoader({navigator:{storage:{getDirectory(){},estimate:async()=>({quota:100})}}},{
  '@/lib/transfer/storage':{diskSink:async()=>{throw error;},memorySink:(...args)=>{memoryCalls.push(args);return sink();}}
 });
 const dest=new (load('@/lib/peer/destination').DownloadDestination)();
 const signal=new AbortController().signal;
 await assert.rejects(dest.open(file,false,signal,()=>{}),e=>e===error);
 assert.equal(memoryCalls.length,0);
 await dest.open(file,true,signal,()=>{});
 assert.equal(memoryCalls.length,1);
 assert.equal(memoryCalls[0][2],true);
});
test('missing OPFS uses the default RAM path and quota refusal opens neither writer',async()=>{
 const calls=[];
 const navigator={storage:{}};
 const {load}=createLoader({navigator},{
  '@/lib/transfer/storage':{diskSink:async()=>{calls.push('disk');return sink();},memorySink:(...args)=>{calls.push(args[2]?'explicit':'default');return sink();}}
 });
 const dest=new (load('@/lib/peer/destination').DownloadDestination)();
 const signal=new AbortController().signal;
 await dest.open(file,false,signal,()=>{});
 assert.deepEqual(calls,['default']);
 navigator.storage={getDirectory(){},estimate:async()=>({quota:1})};
 await assert.rejects(dest.open(file,false,signal,()=>{}),e=>e.kind==='storage-quota');
 assert.deepEqual(calls,['default']);
});
test('cancelled folder picker keeps the selected destination and only verified close exports',async()=>{
 let pickerFails=false;const writes=[];
 const dir={name:'Verified',async getFileHandle(name){writes.push(name);return {async createWritable(){return new WritableStream({write(b){writes.push(b.byteLength);}});}};}};
 const {load}=createLoader({navigator:{storage:{}},window:{showDirectoryPicker:async()=>{if(pickerFails)throw new DOMException('cancel','AbortError');return dir;}}},{
  '@/lib/transfer/storage':{memorySink:(_size,done)=>({...sink(),close:()=>done(new Blob(['abcdefgh']))})}
 });
 const dest=new (load('@/lib/peer/destination').DownloadDestination)();
 assert.equal(await dest.selectFolder(),'Verified');
 pickerFails=true;
 await assert.rejects(dest.selectFolder(),e=>e.name==='AbortError');
 let result;
 const writer=await dest.open(file,false,new AbortController().signal,received=>{result=received;});
 assert.deepEqual(writes,[]);
 await writer.close();
 assert.deepEqual(writes,['video.mov',8]);
 assert.equal(result.handledByStream,true);
});
test('late wake lock is released after cancellation',async()=>{
 const pending=deferred();let released=0;
 const {load}=createLoader({navigator:{wakeLock:{request:()=>pending.promise}}});
 const lock=new (load('@/lib/peer/wakeLock').TransferWakeLock)();
 const acquiring=lock.acquire();
 lock.release();
 pending.resolve({release:async()=>{released++;}});
 await acquiring;
 assert.equal(released,1);
});
test('browser handoff removes the temporary link, revokes URL and releases staging',()=>{
 const calls=[];let timeout;
 const {load}=createLoader({
  URL:{createObjectURL:()=>{calls.push('url');return 'blob:test';},revokeObjectURL:()=>calls.push('revoke')},
  document:{body:{appendChild:()=>calls.push('append')},createElement:()=>({click:()=>calls.push('click'),remove:()=>calls.push('remove')})},
  setTimeout:(fn,ms)=>{assert.equal(ms,10000);timeout=fn;}
 });
 const {requestBrowserDownload}=load('@/lib/peer/browserDownload');
 requestBrowserDownload({...file,filename:file.name,blob:new Blob(['abcdefgh']),cleanup:()=>calls.push('cleanup')});
 assert.deepEqual(calls,['url','append','click','remove']);
 timeout();
 assert.deepEqual(calls,['url','append','click','remove','revoke','cleanup']);
});
test('obsolete WebRTC offer cannot be sent after the peer closes',async()=>{
 const pending=deferred(), pcs=[];
 class PC{
  constructor(){pcs.push(this);}
  createDataChannel(){return {};}
  createOffer(){return pending.promise;}
  async setLocalDescription(){throw new Error('obsolete negotiation');}
  close(){this.closed=true;}
 }
 const {load}=createLoader({RTCPeerConnection:PC});
 const peer=new (load('@/lib/peer/webrtc').WebRtcPeer)({candidate(){},channel(){},failed(){}});
 const offering=peer.offer();
 peer.close();
 pending.resolve({type:'offer',sdp:'obsolete'});
 assert.equal(await offering,null);
 assert.equal(pcs[0].closed,true);
});
test('store snapshots are immutable and subscribers see typed status',()=>{
 const {load}=createLoader();
 const store=new (load('@/lib/peer/state').PeerStore)();
 const initial=store.getSnapshot();let updates=0;
 const unsubscribe=store.subscribe(()=>updates++);
 store.status('error','Retry the invite',true);
 assert.equal(initial.statusKind,'idle');
 assert.equal(store.getServerSnapshot(),initial);
 assert.notEqual(store.getSnapshot(),initial);
 assert.equal(store.getSnapshot().canRetryConnection,true);
 unsubscribe();store.status('ready','Connected');
 assert.equal(updates,1);
});
test('live status and alert regions contain only the appropriate message; retry is labelled',()=>{
 const {load}=createLoader();
 const Status=load('@/components/TransferStatus').default;
 const normal=renderToStaticMarkup(createElement(Status,{kind:'preparing',message:'Preparing download'}));
 assert.match(normal,/role="status" aria-live="polite" aria-atomic="true">Preparing download/);
 assert.match(normal,/role="alert" aria-atomic="true"><\/div>/);
 const error=renderToStaticMarkup(createElement(Status,{kind:'error',message:'Free disk space',retry:()=>{}}));
 assert.match(error,/role="alert" aria-atomic="true">Free disk space/);
 assert.equal(error.match(/Free disk space/g).length,1);
 assert.match(error,/Retry connection/);
});
test('progress bar has a label and bounded paused value, without per-chunk live speech',()=>{
 const {load}=createLoader();
 const {default:Progress,normalizedProgress}=load('@/components/ProgressBar');
 const html=renderToStaticMarkup(createElement(Progress,{label:'Downloading video',progress:120,paused:true}));
 assert.match(html,/role="progressbar"/);
 assert.match(html,/aria-label="Downloading video"/);
 assert.match(html,/aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"/);
 assert.match(html,/aria-valuetext="100%, paused"/);
 assert.doesNotMatch(html,/aria-live/);
 assert.equal(normalizedProgress(NaN),0);
 assert.equal(normalizedProgress(-4),0);
});
test('transfer screens keep file progress but hide checksum progress and chunk size',()=>{
 const {load:loadState}=createLoader();
 const state=new (loadState('@/lib/peer/state').PeerStore)().getSnapshot();
 const checksum={checkedBytes:2,totalBytes:file.size,elapsedMs:2345,complete:false};
 const active={...state,status:'Transferring file…',statusKind:'transferring',isStreaming:true,
  isPeerConnected:true,connectionPath:'direct',code:'aaaaaaaaaa',manifest:[file],
  fileProgresses:{0:25},fileBytes:{0:2},progress:25,checksumProgresses:{[file.id]:checksum},transferChunkSize:256*1024,
  speedBytesPerSec:1024*1024,etaSeconds:10};
 const sender={...active};
 const receiver={...active,downloadingIndex:0};
 const {load}=createLoader({},{
  '@/context/PeerLinkContext':{usePeerLinkContext:()=>({
   sender,isSharing:true,activeTab:'upload',selectedFiles:[new File(['abcdefgh'],file.name)],
  })},
  '@/hooks/usePeerLink':{usePeerLink:()=>receiver},
  'next/navigation':{usePathname:()=>'/about',useRouter:()=>({push(){}})},
 });
 const Home=load('@/app/page').default;
 const Download=load('@/app/d/[code]/page').default;
 const Mini=load('@/components/TransferMiniPlayer').default;
 const send=renderToStaticMarkup(createElement(Home));
 const receive=renderToStaticMarkup(createElement(Download));
 const mini=renderToStaticMarkup(createElement(Mini));
 assert.match(send,/aria-label="Sending video.mov"/);
 assert.match(receive,/aria-label="Downloading video.mov"/);
 assert.match(receive,/1.0 MB\/s/);
 assert.match(receive,/10s left/);
 assert.match(mini,/Overall transfer progress/);
 assert.match(mini,/2 B \/ 8 B/);
 assert.match(send,/2 B \/ 8 B/);
 assert.match(receive,/2 B \/ 8 B/);
 assert.doesNotMatch(send,/aaaaaaaaaa/);
 assert.doesNotMatch(receive,/Room:/);
 for(const html of [send,receive,mini]){
  assert.doesNotMatch(html,/File chunk size|Source checksum|Checking checksum|2\.35s/i);
 }
 sender.statusKind='preparing';
 const preparing=renderToStaticMarkup(createElement(Mini));
 assert.match(preparing,/Preparing transfer/);
 assert.doesNotMatch(preparing,/Source checksum|Checking checksum|2\.35s/i);
});
test('Next config has no file proxy rewrites, retains invite privacy headers and rejects production localhost',async()=>{
 const configPath=fileURLToPath(new URL('../next.config.ts',import.meta.url));
 const process={env:{NEXT_PUBLIC_WS_URL:'ws://localhost:8080/signaling',NEXT_PUBLIC_APP_URL:'http://localhost:3000'}};
 const {load}=createLoader({process});
 const config=load(configPath).default;
 const result=config('phase-development-server');
 assert.equal(result.rewrites,undefined);
 assert.match(JSON.stringify(await result.headers()),/no-referrer/);
 assert.match(JSON.stringify(await result.headers()),/noindex, nofollow/);
 assert.throws(()=>config('phase-production-build'),/NEXT_PUBLIC_WS_URL/);
 process.env.NEXT_PUBLIC_WS_URL='wss://peerlink-backend-fl6p.onrender.com/signaling';
 process.env.NEXT_PUBLIC_APP_URL='https://p2p-peer-link.vercel.app';
 assert.equal(config('phase-production-build').rewrites,undefined);
});
test('public copy and README avoid misleading absolute guarantees and obsolete watermarks',()=>{
 const root=new URL('../',import.meta.url);
 const pages=['src/app/page.tsx','src/app/about/page.tsx','src/app/faq/page.tsx','src/app/privacy/page.tsx','src/app/layout.tsx','src/components/FileUpload.tsx','src/app/d/[code]/page.tsx'];
 for(const page of pages){
  const content=readFileSync(new URL(page,root),'utf8');
  assert.doesNotMatch(content,/unlimited (?:file )?size|zero RAM|E2EE|Gemini_Generated_Image_wslbmkwslbmkwslb/i,page);
 }
 const readme=readFileSync(new URL('../../README.md',import.meta.url),'utf8');
 assert.match(readme,/16 chunks \(4 MiB\)/);
 assert.match(readme,/32 MiB/);
 assert.match(readme,/64 MiB/);
 assert.match(readme,/30-second deadline/);
 assert.equal(existsSync(new URL('public/images/Gemini_Generated_Image_wslbmkwslbmkwslb.webp',root)),false);
});
test('sender and receiver sessions exchange an actual verified file and release the downloaded Blob',async()=>{
 const {load}=createLoader({navigator:{storage:{}}},{
  '@/lib/transfer/storage':{memorySink:(_size,done)=>{
   const chunks=[];
   return {...sink(),write:async bytes=>chunks.push(bytes),close:async()=>done(new Blob(chunks))};
  }}
 });
 const {TransferSession}=load('@/lib/peer/transferSession');
 const {PeerStore}=load('@/lib/peer/state');
 const senderStore=new PeerStore(),receiverStore=new PeerStore();
 const events={opened(){},closed(){},ended(){},cancelled(){},manualDownload(){}};
 const sender=new TransferSession('sender',senderStore,{...events,opened:()=>senderStore.update({isPeerConnected:true})});
 const receiver=new TransferSession('receiver',receiverStore,{...events,opened:()=>receiverStore.update({isPeerConnected:true})});
 const a={readyState:'connecting',send(data){queueMicrotask(()=>b.onmessage?.({data}));},close(){this.readyState='closed';}},
       b={readyState:'connecting',send(data){queueMicrotask(()=>a.onmessage?.({data}));},close(){this.readyState='closed';}};
 const source=new File(['verified bytes'],'test.txt');
 const waitFor=async predicate=>{
  const deadline=Date.now()+2000;
  while(!predicate() && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(predicate(),'expected transfer state');
 };
 try{
  assert.equal(sender.shareFiles([source]),true);
  const id=senderStore.getSnapshot().manifest[0].id;
  assert.equal(sender.shareFiles([source]),true);
  assert.equal(senderStore.getSnapshot().manifest[0].id,id);
  sender.attach(a);receiver.attach(b);
  a.readyState=b.readyState='open';a.onopen();b.onopen();
  await waitFor(()=>receiverStore.getSnapshot().manifest.length===1);
  assert.equal(await receiver.requestFile(0),true);
  await waitFor(()=>senderStore.getSnapshot().statusKind==='complete' && receiverStore.getSnapshot().statusKind==='complete');
  const received=receiverStore.getSnapshot().receivedFile;
  assert.equal(await received.blob.text(),'verified bytes');
  assert.equal(received.id,id);
  assert.equal(senderStore.getSnapshot().completedFiles.has(0),true);
  assert.equal(senderStore.getSnapshot().fileBytes[0],source.size);
  assert.equal(receiverStore.getSnapshot().fileBytes[0],source.size);
  receiver.consumeReceivedFile(received);
  assert.equal(receiverStore.getSnapshot().receivedFile,null);
  assert.equal(receiverStore.getSnapshot().downloadingIndex,null);
 }finally{await sender.detach(false);await receiver.detach(false);}
});
