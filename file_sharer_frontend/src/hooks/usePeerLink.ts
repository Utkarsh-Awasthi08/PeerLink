import {useState,useRef,useCallback,useEffect} from 'react';
import {generateCode,generateTransferId,isRoomCode} from '@/lib/roomCode';
import {signalingUrl} from '@/lib/publicConfig';
import {Transfer,manifest as validateManifest,safeName,bounded, type TransferFile} from '@/lib/transfer/protocol.mjs';
import {diskSink,memorySink} from '@/lib/transfer/storage';
import {StorageUnavailableError,canOfferMemoryDownload} from '@/lib/transfer/storagePolicy.mjs';
export {generateCode} from '@/lib/roomCode';

type Role='sender'|'receiver';
export type FileManifestItem=TransferFile;
export interface ReceivedFile {blob:Blob;filename:string;index:number;handledByStream?:boolean;cleanup?:()=>void}
const ICE:RTCIceServer[]=[{urls:'stun:stun.l.google.com:19302'},{urls:'stun:stun1.l.google.com:19302'}];
if(process.env.NEXT_PUBLIC_TURN_URL) ICE.push({urls:process.env.NEXT_PUBLIC_TURN_URL,
 username:process.env.NEXT_PUBLIC_TURN_USERNAME,credential:process.env.NEXT_PUBLIC_TURN_CREDENTIAL});

export function usePeerLink({role,code:initialCode}:{role:Role;code?:string}) {
 const [code,setCode]=useState<string|null>(initialCode||null);
 const [status,setStatus]=useState('Idle');
 const [progress,setProgress]=useState(0);
 const [fileProgresses,setFileProgresses]=useState<Record<number,number>>({});
 const [isPaused,setIsPaused]=useState(false);
 const [speedBytesPerSec,setSpeed]=useState(0);
 const [etaSeconds,setEta]=useState<number|null>(null);
 const [isPeerConnected,setConnected]=useState(false);
 const [manifest,setManifest]=useState<TransferFile[]>([]);
 const [downloadingIndex,setDownloading]=useState<number|null>(null);
 const [isStreaming,setStreaming]=useState(false);
 const [queuedFiles,setQueued]=useState<Set<number>>(new Set());
 const [completedFiles,setCompleted]=useState<Set<number>>(new Set());
 const [receivedFile,setReceived]=useState<ReceivedFile|null>(null);
 const [cancelledTransferVersion,setCancelledTransferVersion]=useState(0);
 const [storageFallbackIndex,setStorageFallbackIndex]=useState<number|null>(null);
 const [downloadDirectoryName,setDirectoryName]=useState<string|null>(null);
 const wsRef=useRef<WebSocket|null>(null), pcRef=useRef<RTCPeerConnection|null>(null);
 const dcRef=useRef<RTCDataChannel|null>(null), engineRef=useRef<Transfer|null>(null);
 const filesRef=useRef<File[]>([]), manifestRef=useRef<TransferFile[]>([]);
 const idsRef=useRef(new WeakMap<File,string>());
 const directoryRef=useRef<FileSystemDirectoryHandle|null>(null);
 const busyRef=useRef(false), pausedRef=useRef(false), requestToken=useRef(0);
 const resumeIndex=useRef<number|null>(null);
 const roomRef=useRef(initialCode||'');
 const generation=useRef(0), retryRef=useRef(0), intentional=useRef(false);
 const reconnectRef=useRef<ReturnType<typeof setTimeout>|null>(null);
 const negotiationTimerRef=useRef<ReturnType<typeof setTimeout>|null>(null);
 const heartbeatRef=useRef<ReturnType<typeof setInterval>|null>(null);
 const wakeRef=useRef<{release():Promise<void>}|null>(null);
 const metricRef=useRef({time:0,bytes:0});
 const requestRef=useRef<(index:number,memory?:boolean)=>Promise<void>>(async()=>{});
 const connectRef=useRef<(room:string)=>Promise<void>>(async()=>{});
 const release=useCallback(()=>{
   void wakeRef.current?.release().catch(()=>{}); wakeRef.current=null;setSpeed(0);setEta(null);
 },[]);
 const wake=useCallback(async()=>{
   try { if('wakeLock' in navigator) wakeRef.current=await navigator.wakeLock.request('screen'); } catch {}
 },[]);
 const finishUI=useCallback(()=>{
   busyRef.current=false;setDownloading(null);setStreaming(false);setIsPaused(false);pausedRef.current=false;release();
 },[release]);
 const stopTransfer=useCallback(async(preserve:boolean)=>{
   ++requestToken.current;
   const engine=engineRef.current; engineRef.current=null;
   if(engine?.receiving && preserve)resumeIndex.current=engine.receiving.file.index;
   engine?.close();
   try {await engine?.finishReceive(false,preserve);} catch {}
   finishUI();
 },[finishUI]);
 const stopAutoRetry=useCallback(()=>{
   intentional.current=true;resumeIndex.current=null;
   if(reconnectRef.current)clearTimeout(reconnectRef.current);
   reconnectRef.current=null;
 },[]);
 const clearTimers=useCallback(()=>{
   if(negotiationTimerRef.current)clearTimeout(negotiationTimerRef.current);
   negotiationTimerRef.current=null;
   if(reconnectRef.current)clearTimeout(reconnectRef.current);
   if(heartbeatRef.current)clearInterval(heartbeatRef.current);
   reconnectRef.current=null;heartbeatRef.current=null;
 },[]);
 const publishManifest=useCallback(()=>{
   const engine=engineRef.current;
   if(engine && dcRef.current?.readyState==='open')
     engine.emit({type:'manifest',files:manifestRef.current});
 },[]);
 const stage=useCallback((files:File[])=>{
   const items=files.map((file,index)=>{
     let id=idsRef.current.get(file);
     if(!id){id=generateTransferId();idsRef.current.set(file,id);}
     return {id,index,name:safeName(file.name),size:file.size};
   });
   const validated=validateManifest(items);
   filesRef.current=files;manifestRef.current=validated;setManifest(validated);
   publishManifest();
 },[publishManifest]);
 const shareFiles=useCallback((files:File[])=>{
   try {stage(files);}catch(error){setStatus((error as Error).message);}
 },[stage]);
 const addFiles=useCallback((files:File[])=>{
   const all=[...filesRef.current];
   for(const file of files) if(!all.some(f=>f.name===file.name && f.size===file.size))all.push(file);
   shareFiles(all);
 },[shareFiles]);
 const scheduleRetry=useCallback(()=>{
   if(intentional.current || reconnectRef.current || (role==='receiver' && dcRef.current?.readyState==='open'))return;
   if(retryRef.current>=4){setStatus('Connection lost. Retry this invite to resume saved downloads.');return;}
   const delay=Math.min(1000*2**retryRef.current++,8000);
   setStatus('Connection interrupted. Reconnecting; partial downloads are saved.');
   reconnectRef.current=setTimeout(()=>{
     reconnectRef.current=null; if(!intentional.current)void connectRef.current(roomRef.current);
   },delay);
 },[role]);
 const setupChannel=useCallback((dc:RTCDataChannel)=>{
   dcRef.current=dc;dc.binaryType='arraybuffer';
   const engine=new Transfer(data=>{
     if(dc.readyState!=='open')throw new Error('Connection closed');
     // One in-flight chunk bounds bufferedAmount; no uninterruptible buffer wait.
     dc.send(data as string);
   },{
     manifest:items=>{
       manifestRef.current=items;setManifest(items);setStatus('Ready to download.');
       if(resumeIndex.current!==null && !busyRef.current){
         const item=items.find(f=>f.index===resumeIndex.current);
         resumeIndex.current=null;
         if(item)void requestRef.current(item.index);
       }
     },
     queue:req=>{
       if(role==='sender' && manifestRef.current.some(f=>f.index===req.index && f.id===req.id))
         setQueued(prev=>new Set(prev).add(req.index));
     },
     request:req=>{
       const file=manifestRef.current.find(f=>f.id===req.id && f.index===req.index);
       if(role!=='sender'||!file||engine.sending)return;
       setStreaming(true);setStatus('Checking source file before sending…');void wake();
       setQueued(prev=>{const next=new Set(prev);next.delete(file.index);return next;});
       void engine.sendFile(file,filesRef.current[file.index],req,()=>pausedRef.current)
         .catch(error=>{
           if(dcRef.current===dc){try{engine.emit({type:'cancel',id:file.id});}catch{}setStatus(error.message);}
         }).finally(()=>{if(engineRef.current===engine)finishUI();});
     },
     progress:(index,bytes,total)=>{
       const pct=total?Math.floor(bytes/total*100):100;
       setProgress(pct);setFileProgresses(prev=>({...prev,[index]:pct}));
       const now=Date.now(),metric=metricRef.current;
       if(now-metric.time>=500){
         const speed=metric.time && bytes>=metric.bytes?(bytes-metric.bytes)*1000/(now-metric.time):0;
         setSpeed(speed);setEta(speed>0?(total-bytes)/speed:null);
         metricRef.current={time:now,bytes};
       }
     },
     complete:()=>{resumeIndex.current=null;finishUI();setProgress(100);setStatus('File verified and received ✅');},
     sent:file=>{setCompleted(prev=>new Set(prev).add(file.index));setStatus('File sent successfully and verified.');},
     error:error=>{
       if(engineRef.current!==engine)return;
       finishUI();setStatus('Download failed: '+error.message);
       if(error.message.includes('retry to resume'))dc.close();
     },
     cancel:()=>{
       stopAutoRetry();setQueued(new Set());finishUI();setCancelledTransferVersion(v=>v+1);
       setStatus('Transfer cancelled by peer. Choose Get to download again.');
     },
     preparing:()=>{if(engineRef.current===engine)setStatus('Sender is checking the file before transfer…');},
     end:()=>{
       stopAutoRetry();clearTimers();setConnected(false);setCancelledTransferVersion(v=>v+1);
       setManifest([]);manifestRef.current=[];setStorageFallbackIndex(null);
       const activeDc=dcRef.current;dcRef.current=null;
       void stopTransfer(false).then(()=>activeDc?.close());
       pcRef.current?.close();wsRef.current?.close();
       setStatus('Disconnected by sender.');
     },
     pause:value=>{setIsPaused(value);},
   });
   engineRef.current=engine;
   dc.onmessage=e=>{if(engineRef.current===engine)engine.input(e.data);};
   dc.onopen=()=>{
     if(dcRef.current!==dc)return;
     if(negotiationTimerRef.current)clearTimeout(negotiationTimerRef.current);
     negotiationTimerRef.current=null;
     retryRef.current=0;setConnected(true);setStatus('Peer connected! Ready for transfer.');
     if(role==='sender')publishManifest();
   };
   dc.onclose=()=>{
     if(dcRef.current!==dc)return;
     setConnected(false);
     void stopTransfer(!intentional.current).then(()=>{
       // Old-channel cleanup must never start a second negotiation for a newer peer.
       if(dcRef.current===dc && role==='receiver' && !intentional.current)scheduleRetry();
     });
   };
   dc.onerror=()=>{if(dcRef.current===dc)dc.close();};
 },[role,wake,finishUI,publishManifest,stopTransfer,scheduleRetry,stopAutoRetry,clearTimers]);
 const connect=useCallback(async(room:string)=>{
   if(!isRoomCode(room)){setStatus('Invalid invite code.');return;}
   const previousRoom=roomRef.current;
   intentional.current=false;roomRef.current=room;
   const gen=++generation.current;
   clearTimers();
   const oldWs=wsRef.current;wsRef.current=null;oldWs?.close();
   const preservePeer=role==='sender' && room===previousRoom && dcRef.current?.readyState==='open';
   if(!preservePeer){
     const oldDc=dcRef.current;dcRef.current=null;oldDc?.close();
     pcRef.current?.close();pcRef.current=null;
     await stopTransfer(true);
   }
   if(gen!==generation.current)return;
   if(!preservePeer)setConnected(false);setCode(role==='sender'?null:room);setStatus('Connecting to signaling server…');
   let ws:WebSocket;
   try{ws=new WebSocket(signalingUrl());}catch{setStatus('Signaling configuration error.');return;}
   wsRef.current=ws;
   let pc:RTCPeerConnection|null=preservePeer?pcRef.current:null;
   let candidates:RTCIceCandidateInit[]=[];
   let queue=Promise.resolve();
   let joined=false, failureReported=false;
   // Report only a fixed control message, never an error string, file name, or SDP.
   const reportNegotiationFailure=()=>{
     if(joined && !failureReported && current() && !intentional.current){
       failureReported=true;
       try {send('negotiation_failed');} catch {}
     }
   };
   const current=()=>gen===generation.current && wsRef.current===ws;
   const send=(type:string,payload?:unknown)=>{
     if(current()&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type,code:room,role,...(payload?{payload}:{})}));
   };
   let timer:ReturnType<typeof setTimeout>;
   const armNegotiationTimer=(ms:number)=>{
     if(timer)clearTimeout(timer);
     const id=setTimeout(()=>{
       if(negotiationTimerRef.current===id && current() && dcRef.current?.readyState!=='open' && !intentional.current){
         reportNegotiationFailure();ws.close(4000,'Negotiation timed out');
       }
     },ms);
     timer=id;negotiationTimerRef.current=id;
   };
   armNegotiationTimer(20000);
   const peer=()=>{
     pc?.close();pc=new RTCPeerConnection({iceServers:ICE});pcRef.current=pc;
     const active=pc;
     pc.onicecandidate=e=>{if(current()&&pcRef.current===active&&e.candidate)send('ice-candidate',e.candidate.toJSON());};
     pc.ondatachannel=e=>{if(current())setupChannel(e.channel);else e.channel.close();};
     pc.onconnectionstatechange=()=>{
       if(!current() || pcRef.current!==active)return;
       if(active.connectionState==='failed'){reportNegotiationFailure();dcRef.current?.close();if(role==='receiver')scheduleRetry();}
     };
     return pc;
   };
   const flush=async()=>{if(!pc?.remoteDescription)return;for(const c of candidates)await pc.addIceCandidate(c);candidates=[];};
   ws.onopen=()=>{
     send('join');
     heartbeatRef.current=setInterval(()=>send('heartbeat'),30000);
   };
   ws.onmessage=e=>{
     queue=queue.then(async()=>{
       if(!current())return;
       const m=JSON.parse(e.data);if(m.code!==room)return;
       if(m.type==='room_created'){
         joined=true;setCode(room);setStatus('Connected. Waiting for peer…');
         clearTimeout(timer);if(negotiationTimerRef.current===timer)negotiationTimerRef.current=null;
       } else if(m.type==='room_joined'){
         joined=true;setCode(room);
       } else if(m.type==='join'&&role==='sender'){
         intentional.current=false;failureReported=false;armNegotiationTimer(30000);
         // A newly authorized receiver replaces a dead connection.
         const previous=dcRef.current;dcRef.current=null;previous?.close();
         await stopTransfer(true);
         const active=peer(),dc=active.createDataChannel('fileTransfer');
         setupChannel(dc);
         const offer=await active.createOffer();await active.setLocalDescription(offer);
         send('offer',offer);
       } else if(m.type==='offer'&&role==='receiver'){
         armNegotiationTimer(30000);
         const active=peer();await active.setRemoteDescription(m.payload);await flush();
         const answer=await active.createAnswer();await active.setLocalDescription(answer);send('answer',answer);
       } else if(m.type==='answer'&&pc){
         await pc.setRemoteDescription(m.payload);await flush();
       } else if(m.type==='ice-candidate'){
         if(pc?.remoteDescription)await pc.addIceCandidate(m.payload);
         else {if(candidates.length>=100)throw new Error('Too many ICE candidates');candidates.push(m.payload);}
       } else if(m.type==='kicked'){
         stopAutoRetry();clearTimers();setConnected(false);setCancelledTransferVersion(v=>v+1);
         setManifest([]);manifestRef.current=[];setStorageFallbackIndex(null);
         const activeDc=dcRef.current;dcRef.current=null;
         await stopTransfer(false);activeDc?.close();pc?.close();ws.close();
         setStatus('Disconnected by sender.');
       } else if(m.type==='room_not_found'){
         ws.close(4000,'Room unavailable; retrying');
       } else if(m.type==='room_full'){
         // Previous socket cleanup can lag a reconnect; retry within the bounded budget.
         ws.close(4000,'Waiting for previous connection cleanup');
       } else if(m.type==='code_taken'){
         if(role==='sender' && retryRef.current++<4)void connectRef.current(generateCode());
         else {intentional.current=true;setStatus('Invite is no longer available.');ws.close();}
       }
     }).catch(()=>{if(current()){reportNegotiationFailure();ws.close(4000,'Negotiation failed');}});
   };
   ws.onerror=()=>{
     if(!current() || intentional.current)return;
     if(dcRef.current?.readyState!=='open')setStatus('Signaling unavailable.');
   };
   ws.onclose=e=>{
     clearTimeout(timer);if(negotiationTimerRef.current===timer)negotiationTimerRef.current=null;
     if(!current())return;
     if(heartbeatRef.current)clearInterval(heartbeatRef.current);
     heartbeatRef.current=null;
     if(intentional.current)return;
     if(e.code===1008){setStatus('Signaling request rejected: '+e.reason);return;}
     // Keep an existing direct transfer alive; receiver can reconnect when it drops.
     if(dcRef.current?.readyState==='open'){
       if(role==='sender')scheduleRetry();
       // Receiver keeps the current transfer/status; no reconnect is needed.
       return;
     }
     scheduleRetry();
   };
 },[role,clearTimers,stopTransfer,setupChannel,scheduleRetry,stopAutoRetry]);
 connectRef.current=connect;
 const requestFile=useCallback(async(index:number,explicitMemoryChoice=false)=>{
   const engine=engineRef.current,dc=dcRef.current;
   const file=manifestRef.current.find(f=>f.index===index);
   if(role!=='receiver'||!engine||!file||dc?.readyState!=='open'||busyRef.current)return;
   intentional.current=false;
   const token=++requestToken.current;resumeIndex.current=index;setStorageFallbackIndex(null);
   busyRef.current=true;setProgress(0);setDownloading(index);setStatus('Preparing download…');void wake();
   let sink;
   try {
     const onDone=async(blob:Blob)=>{
       if(directoryRef.current){
         const handle=await directoryRef.current.getFileHandle(file.name,{create:true});
         const writer=await handle.createWritable();
         try {await bounded(blob.stream().pipeTo(writer),null,120000);}
         catch(error){await writer.abort().catch(()=>{});throw error;}
         setReceived({blob:new Blob([]),filename:file.name,index:file.index,handledByStream:true});
         void navigator.storage?.getDirectory().then(root=>root.getDirectoryHandle('peerlink-transfers'))
           .then(dir=>dir.removeEntry(file.id)).catch(()=>{});
       }else setReceived({blob,filename:file.name,index:file.index,cleanup:()=>{
         void navigator.storage?.getDirectory().then(root=>root.getDirectoryHandle('peerlink-transfers'))
           .then(dir=>dir.removeEntry(file.id)).catch(()=>{});
       }});
     };
     if(explicitMemoryChoice) {
       // Only the user-facing button enables this path. Do not enter automatically
       // after a worker, quota, write, or checksum failure.
       sink=memorySink(file.size,onDone,true);
     } else if(typeof navigator.storage?.getDirectory === 'function') {
       const estimate=await navigator.storage.estimate().catch(()=>({} as StorageEstimate));
       if(estimate.quota && file.size>estimate.quota)throw new Error('File exceeds browser storage quota');
       sink=await diskSink(file.id,file.size,onDone);
     } else {
       try {sink=memorySink(file.size,onDone);}
       catch(error){throw new StorageUnavailableError('disk-api-unavailable',error);}
     }
     if(engine!==engineRef.current || token!==requestToken.current) {await sink.abort(true);return;}
     metricRef.current={time:0,bytes:sink.offset};
     await engine.receive(file,sink);
     setStatus(sink.offset?'Resuming saved download…':'Receiving…');
   }catch(error){
     try{await sink?.abort(false);}catch{}
     if(token!==requestToken.current)return;
     if(!explicitMemoryChoice && error instanceof StorageUnavailableError && canOfferMemoryDownload(file.size))
       setStorageFallbackIndex(index);
     finishUI();setStatus('Download failed: '+(error as Error).message);
   }
 },[role,wake,finishUI]);
 requestRef.current=requestFile;
 const pause=useCallback(()=>{pausedRef.current=true;setIsPaused(true);engineRef.current?.emit({type:'pause'});},[]);
 const resume=useCallback(()=>{pausedRef.current=false;setIsPaused(false);engineRef.current?.emit({type:'resume'});},[]);
 const cancelTransfer=useCallback(()=>{
   ++requestToken.current;stopAutoRetry();setCancelledTransferVersion(v=>v+1);
   void engineRef.current?.cancel().finally(()=>{finishUI();setStatus('Transfer cancelled.');});
 },[finishUI,stopAutoRetry]);
 const disconnect=useCallback(()=>{
   stopAutoRetry();++generation.current;clearTimers();setConnected(false);setCode(null);
   const engine=engineRef.current,ws=wsRef.current,dc=dcRef.current,pc=pcRef.current;
   // Send intent over both available paths before closing either connection.
   const notified=role==='sender' && dc?.readyState==='open'
     ? engine?.endSession('disconnect').catch(()=>{}) : Promise.resolve();
   if(role==='sender' && ws?.readyState===WebSocket.OPEN)
     ws.send(JSON.stringify({type:'kick_receiver',code:roomRef.current,role}));
   void Promise.resolve(notified).finally(()=>{
     if(wsRef.current===ws)wsRef.current=null;
     if(dcRef.current===dc)dcRef.current=null;
     if(pcRef.current===pc)pcRef.current=null;
     if(engineRef.current===engine)void stopTransfer(role!=='sender');
     else {engine?.close();void engine?.finishReceive(false,role!=='sender');}
     ws?.close();dc?.close();pc?.close();
   });
 },[role,clearTimers,stopTransfer,stopAutoRetry]);
 const disconnectPeer=useCallback((refresh=false)=>{
   if(role!=='sender')return;
   stopAutoRetry();setConnected(false);
   const engine=engineRef.current,dc=dcRef.current,pc=pcRef.current,ws=wsRef.current;
   const notified=dc?.readyState==='open'?engine?.endSession(refresh?'kick':'disconnect').catch(()=>{}):Promise.resolve();
   if(ws?.readyState===WebSocket.OPEN)
     ws.send(JSON.stringify({type:'kick_receiver',code:roomRef.current,role}));
   void Promise.resolve(notified).finally(async()=>{
     if(dcRef.current===dc)dcRef.current=null;
     if(engineRef.current===engine)await stopTransfer(false);
     else {engine?.close();await engine?.finishReceive(false,false);}
     dc?.close();pc?.close();
     if(refresh)void connectRef.current(generateCode());
     else setStatus('Receiver disconnected. Waiting for a new receiver.');
   });
 },[role,stopTransfer,stopAutoRetry,clearTimers]);
 const setDownloadDirectory=useCallback(async()=>{
   try {
     const win=window as unknown as {showDirectoryPicker?: (o:{mode:string})=>Promise<FileSystemDirectoryHandle>};
     if(!win.showDirectoryPicker)return false;
     directoryRef.current=await win.showDirectoryPicker({mode:'readwrite'});
     setDirectoryName(directoryRef.current.name);return true;
   }catch{return false;}
 },[]);
 const clearDownloadDirectory=useCallback(()=>{directoryRef.current=null;setDirectoryName(null);},[]);
 useEffect(()=>()=>{intentional.current=true;clearTimers();engineRef.current?.close();
   void engineRef.current?.finishReceive(false,true);wsRef.current?.close();dcRef.current?.close();pcRef.current?.close();release();
 },[clearTimers,release]);
 return {code,status,progress,fileProgresses,isPaused,speedBytesPerSec,etaSeconds,isPeerConnected,
   autoDownloadAllowed:!intentional.current,cancelledTransferVersion,storageFallbackIndex,
   requestMemoryDownload:()=>{
     if(storageFallbackIndex!==null)void requestRef.current(storageFallbackIndex,true);
   },
   roomTimeRemaining:null,manifest,downloadingIndex,isStreaming,queuedFiles,completedFiles,receivedFile,
   connect,shareFiles,addFiles,sendQueueSignal:(index:number)=>{
     const file=manifestRef.current.find(f=>f.index===index);
     if(file && engineRef.current && dcRef.current?.readyState==='open')
       engineRef.current.emit({type:'queue',id:file.id,index});
   },
   cancelTransfer,requestFile,pause,resume,disconnect,disconnectPeer,downloadDirectoryName,
   setDownloadDirectory,clearDownloadDirectory};
}
