// Protocol v6: up to 256 KiB wire frames, 4 MiB checksum blocks and resume checkpoints.
// SHA-256 chain: H(n) = SHA256(H(n-1) || block(n)), H(0) = 32 zero bytes.
// The sender hashes the same block it sends; the final digest travels with EOF.
export const VERSION = 6;
export const CHUNK = 256 * 1024;
export const CHECKSUM_BLOCK = 4 * 1024 * 1024;
export const CHECKSUM_ALGORITHM = 'sha256-chain-4m-v1';
export const WINDOW_CHUNKS = 16;
export const WINDOW_BYTES = CHUNK * WINDOW_CHUNKS;
// Keep text-message limits independent of the larger binary frames.
const CONTROL_CHUNK = 64 * 1024;
const CONTROL_QUEUE_BYTES = 3 * CONTROL_CHUNK;
const CHUNK_SIZES = [CHUNK, 128 * 1024, 64 * 1024, 32 * 1024, 16 * 1024];
const validChunkSize = n => CHUNK_SIZES.includes(n);
export function selectChunkSize(maxMessageSize) {
  // The SCTP limit is directional. If unavailable, retain the previous 64 KiB size.
  const limit = typeof maxMessageSize === 'number' && maxMessageSize > 0 ? maxMessageSize : CONTROL_CHUNK;
  const chunkSize = CHUNK_SIZES.find(n => n <= limit);
  check(chunkSize, 'WebRTC message size too small for file transfer; try another browser');
  return chunkSize;
}
const CONTROL_QUEUE_FRAMES = 64;
const validWindow = n => Number.isInteger(n) && n >= 1 && n <= WINDOW_CHUNKS;
const cancelled = signal => check(!signal.aborted, 'Transfer cancelled or connection closed');
export const MAX_RAM = 32 * 1024 * 1024;
export const ZERO = '0'.repeat(64);
export function check(ok, message = 'Invalid transfer message') { if (!ok) throw new Error(message); }
export function safeName(name) {
  check(typeof name === 'string' && name.length > 0 && name.length <= 180
    && !/[\x00-\x1f\x7f/\\:*?"<>|]/.test(name) && !/[. ]$/.test(name)
    && !/^\.+$/.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name), 'Unsafe file name');
  return name.normalize('NFC');
}
export function manifest(items) {
  check(Array.isArray(items) && items.length <= 2000, 'Too many files');
  const ids = new Set(), indices = new Set(), names = new Set();
  check(JSON.stringify(items).length<=30000,'Manifest is too large; share fewer files');
  return items.map(f => {
    check(f && /^[a-f0-9]{32}$/.test(f.id) && Number.isSafeInteger(f.index) && f.index >= 0
      && Number.isSafeInteger(f.size) && f.size >= 0 && !ids.has(f.id) && !indices.has(f.index), 'Invalid file manifest');
    const name = safeName(f.name);
    check(!names.has(name.toLowerCase()), 'Duplicate destination name; rename files before sharing');
    ids.add(f.id); indices.add(f.index); names.add(name.toLowerCase());
    return {id:f.id, index:f.index, name, size:f.size};
  });
}
const validHash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
export function validCheckpoint(offset,size,hash) {
  return Number.isSafeInteger(offset) && offset>=0 && offset<=size &&
    (offset%CHECKSUM_BLOCK===0 || offset===size) && validHash(hash) && (offset!==0 || hash===ZERO);
}
export function hashBytes(previous) {
  check(validHash(previous),'Invalid checksum');
  const bytes=new Uint8Array(32);
  for(let i=0;i<32;i++)bytes[i]=parseInt(previous.slice(i*2,i*2+2),16);
  return bytes;
}
export const hashHex = bytes => Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
export async function chainBytes(previous,bytes) {
  check(previous instanceof Uint8Array && previous.byteLength===32,'Invalid checksum');
  const input=new Uint8Array(32+bytes.byteLength);
  input.set(previous);input.set(bytes instanceof Uint8Array?bytes:new Uint8Array(bytes),32);
  return new Uint8Array(await crypto.subtle.digest('SHA-256',input));
}
export async function chain(previous, bytes) {
  return hashHex(await chainBytes(hashBytes(previous),bytes));
}
export function bounded(promise, signal, ms = 30000) {
  return new Promise((resolve,reject) => {
    let timer, settled=false;
    const abort = () => finish(new Error('Transfer cancelled or connection closed'));
    const finish = (error,value) => {
      if(settled)return;
      settled=true;
      clearTimeout(timer); signal?.removeEventListener('abort',abort);
      error ? reject(error) : resolve(value);
    };
    timer=setTimeout(()=>finish(new Error('Transfer timed out')),ms);
    Promise.resolve(promise).then(v=>finish(null,v),e=>finish(e));
    if(signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort',abort,{once:true});
  });
}
export async function checksum(file, signal, progress = ()=>{}) {
  let hash=new Uint8Array(32);
  for(let offset=0;offset<file.size;offset+=CHECKSUM_BLOCK) {
    const bytes=await bounded(file.slice(offset,offset+CHECKSUM_BLOCK).arrayBuffer(),signal);
    hash=await bounded(chainBytes(hash,bytes),signal); progress(offset+bytes.byteLength);
  }
  return hashHex(hash);
}

/** Testable transport independent of React, WebRTC, and browser disk APIs.
 * Requires a reliable, ordered data channel. Raw binary frames belong to the
 * active request; the cancel acknowledgement is a barrier before a new request.
 */
export class Transfer {
  constructor(send, callbacks = {}, timeout = 30000, windowChunks = WINDOW_CHUNKS, getSendLimit = () => CHUNK) {
    check(validWindow(windowChunks), 'Invalid receive window');
    this.send=send; this.cb=callbacks; this.timeout=timeout;
    this.windowChunks=windowChunks; this.getSendLimit=getSendLimit;
    this.controller=new AbortController(); this.waiters=new Map(); this.receiving=null;
    this.sending=null; this.queue=Promise.resolve();
    this.queuedBinaryBytes=0; this.queuedControlBytes=0;
    this.queuedBinaryFrames=0; this.queuedControlFrames=0;
    this.draining=null; this.receiveCleanup=null;
  }
  emit(message) { cancelled(this.controller.signal); this.send(JSON.stringify({v:VERSION,...message})); }
  wait(type, run, signal=this.controller.signal) {
    check(!this.waiters.has(type));
    const p=new Promise((resolve,reject)=>this.waiters.set(type,{resolve,reject}));
    const result=bounded(p,signal,type==='session_end_ack'?1500:this.timeout).finally(()=>this.waiters.delete(type));
    try { run(); } catch(e) { this.waiters.get(type)?.reject(e); }
    return result;
  }
  close() { clearTimeout(this.idleTimer); this.controller.abort(); }
  fail(error) {
    if(this.controller.signal.aborted)return;
    this.close();
    void this.finishReceive(false).catch(()=>{});
    this.cb.error?.(error,true);
  }
  async receive(file,sink) {
    cancelled(this.controller.signal);
    check(!this.receiving && !this.sending && !this.draining && !this.receiveCleanup,'Another transfer is active');
    const offset=sink.offset??0,hash=sink.hash??ZERO;
    check(validCheckpoint(offset,file.size,hash),'Invalid resume checkpoint');
    const controller=new AbortController();
    const off=()=>controller.abort(); this.controller.signal.addEventListener('abort',off,{once:true});
    const state={file,sink,controller,offset,hash:hashBytes(hash),block:null,off,cancelled:false};
    this.receiving=state; this.remotePaused=false; this.touch();
    this.emit({type:'request',id:file.id,index:file.index,offset,hash,windowChunks:this.windowChunks});
  }
  touch() {
    clearTimeout(this.idleTimer);
    if(this.receiving && !this.remotePaused) this.idleTimer=setTimeout(()=>{
      const error=new Error('Receiving timed out; retry to resume');
      this.close();
      void this.finishReceive(false,true).catch(()=>{}).finally(()=>this.cb.error?.(error));
    },this.timeout);
  }
  async cancel() {
    if(this.draining) return this.draining.done;
    if(this.receiving) return this.cancelReceive();
    const state=this.sending;
    if(!state) return this.receiveCleanup;
    state.controller.abort();
    await state.done;
    if(!this.controller.signal.aborted) this.emit({type:'cancel',id:state.file.id});
  }
  /** Stop writing immediately; do not request another file until the ordered
   * sender has stopped emitting chunks and acknowledged the cancellation. */
  cancelReceive() {
    if(this.draining)return this.draining.done;
    const state=this.receiving;
    if(!state)return this.receiveCleanup;
    const drain={id:state.file.id, done:null};
    this.draining=drain;
    const cleanup=this.finishReceive(false);
    const ack=this.wait('cancel_ack',()=>this.emit({type:'cancel',id:drain.id}));
    drain.done=Promise.allSettled([cleanup,ack]).then(([clean,confirmed])=>{
      if(confirmed.status==='rejected' && !this.controller.signal.aborted) {
        const error=new Error('Cancellation acknowledgement timed out; retry connection');
        this.fail(error); throw error;
      }
      if(clean.status==='rejected')throw clean.reason;
    }).finally(()=>{if(this.draining===drain)this.draining=null;});
    return drain.done;
  }
  async finishReceive(success, preserve=false) {
    const state=this.receiving;
    if(!state) return this.receiveCleanup;
    clearTimeout(this.idleTimer); this.receiving=null;
    if(!success)state.cancelled=true;
    state.controller.abort();
    this.controller.signal.removeEventListener('abort',state.off);
    // Also track cleanup after receiving has been cleared, so detach/new
    // requests cannot race an old OPFS writer that is still shutting down.
    const cleanup=bounded(Promise.resolve().then(()=>success ? state.sink.close() : state.sink.abort(preserve)),null,this.timeout);
    this.receiveCleanup=cleanup;
    try { await cleanup; } finally { if(this.receiveCleanup===cleanup)this.receiveCleanup=null; }
  }
  async endSession(reason='disconnect') {
    const token=crypto.randomUUID();
    this.endToken=token;
    try {
      await this.wait('session_end_ack',()=>this.emit({type:'session_end',token,reason}));
    } finally {this.endToken=null;}
  }
  input(data) {
    if(this.controller.signal.aborted)return;
    // Process session intent before queued disk work. A channel close must not
    // beat a disconnect message simply because a write is still in flight.
    if(typeof data==='string' && data.length<512){
      try {
        const m=JSON.parse(data);
        if(m?.v===VERSION && m.type==='session_end' && typeof m.token==='string'
          && /^[a-f0-9-]{36}$/.test(m.token) && ['disconnect','kick'].includes(m.reason)){
          this.emit({type:'session_end_ack',token:m.token});
          this.cb.end?.(m.reason);
          return;
        }
        if(m?.v===VERSION && m.type==='session_end_ack' && this.endToken===m.token){
          this.waiters.get('session_end_ack')?.resolve(m);
          return;
        }
        // On an ordered channel this cancel follows all emitted binary chunks.
        // Interrupt an active write now; queued frames will be discarded.
        if(m?.v===VERSION && m.type==='cancel' && this.receiving?.file.id===m.id){
          this.receiving.cancelled=true;
          this.receiving.controller.abort();
          clearTimeout(this.idleTimer);
        }
      } catch { /* regular validation below handles malformed messages */ }
    }
    // Independently bound queued file bytes and control messages. Return
    // binary credit BEFORE emitting an ACK, even on synchronous transports.
    const binary=typeof data!=='string';
    const size=binary?data?.byteLength:data.length*2;
    const counter=binary?'queuedBinaryBytes':'queuedControlBytes';
    const binaryChunkSize=this.receiving?.chunkSize??CHUNK;
    const limit=binary?this.windowChunks*binaryChunkSize:CONTROL_QUEUE_BYTES;
    const frames=binary?'queuedBinaryFrames':'queuedControlFrames';
    const frameLimit=binary?this.windowChunks:CONTROL_QUEUE_FRAMES;
    if((binary && !(data instanceof ArrayBuffer)) || !Number.isSafeInteger(size) || size<=0
      || size>(binary?binaryChunkSize:CONTROL_CHUNK+2048) || this[counter]+size>limit || this[frames]>=frameLimit) {
      this.fail(new Error('Peer exceeded receive window')); return;
    }
    this[counter]+=size; this[frames]++;
    const receiver=this.receiving;
    let released=false;
    const release=()=>{if(!released){released=true;this[counter]-=size;this[frames]--;}};
    this.queue=this.queue.then(()=>this.handle(data,release,receiver)).catch(error=>{
      if(this.controller.signal.aborted || (binary && receiver?.cancelled))return;
      if(/unsupported transfer protocol|invalid acknowledged offset|unexpected acknowledgement/i.test(error.message)){
        this.fail(error); return;
      }
      if(this.receiving){
        // Do not await the cancellation barrier inside the input queue.
        // The barrier itself must be processed by this queue.
        void this.cancelReceive().then(()=>{
          if(!this.controller.signal.aborted)this.cb.error?.(error);
        },cleanupError=>{
          if(!this.controller.signal.aborted)this.cb.error?.(cleanupError);
        });
      }else{
        this.fail(error);
      }
    }).finally(release);
  }
  async handle(data,release,receiver) {
    const signal=this.controller.signal;
    cancelled(signal);
    if(typeof data!=='string') {
      if(receiver?.cancelled || this.draining)return;
      const r=this.receiving; check(r && r===receiver && r.metadataReceived,'Unexpected binary chunk');
      this.touch();
      const expectedLength=Math.min(r.chunkSize,r.file.size-r.offset);
      check(data.byteLength===expectedLength && expectedLength>0,'Invalid chunk size');
      if(!r.block)r.block=new Uint8Array(Math.min(CHECKSUM_BLOCK,r.file.size-r.offset));
      const withinBlock=r.offset%CHECKSUM_BLOCK;
      r.block.set(new Uint8Array(data),withinBlock);
      // Disk sinks may transfer ownership of the frame to a worker.
      const frameLength=data.byteLength,nextOffset=r.offset+frameLength;
      await bounded(r.sink.write(data),r.controller.signal,this.timeout);
      // ACK each completed disk write. Persist resumable hashes only at full
      // checksum boundaries (or EOF); an interrupted partial block is replayed.
      if(withinBlock+frameLength===r.block.length){
        const hash=await bounded(chainBytes(r.hash,r.block),r.controller.signal,this.timeout);
        await bounded(r.sink.checkpoint(nextOffset,hashHex(hash)),r.controller.signal,this.timeout);
        r.hash=hash;r.block=null;
      }
      cancelled(r.controller.signal);
      r.offset=nextOffset;
      this.cb.progress?.(r.file.index,r.offset,r.file.size);
      release();
      this.emit({type:'ack',id:r.file.id,offset:r.offset});
      return;
    }
    check(data.length<=CONTROL_CHUNK,'Control message too large');
    const m=JSON.parse(data); check(m?.v===VERSION,'Unsupported transfer protocol; refresh both devices');
    if(m.type==='ack') {
      const s=this.sending;
      // Late ACKs may arrive while the sender is stopping a cancelled transfer.
      if(!s || s.controller.signal.aborted)return;
      check(m.id===s.file.id && s.phase==='streaming','Unexpected acknowledgement');
      const next=s.ackedOffset+Math.min(s.chunkSize,s.file.size-s.ackedOffset);
      check(Number.isSafeInteger(m.offset) && m.offset===next && m.offset>s.ackedOffset
        && m.offset<=s.sentOffset,'Invalid acknowledged offset');
      s.ackedOffset=m.offset;
      this.cb.progress?.(s.file.index,m.offset,s.file.size);
      this.waiters.get('ack')?.resolve(m);
      return;
    }
    if(m.type==='ready' || m.type==='complete') {
      const s=this.sending;
      if(!s || s.controller.signal.aborted)return;
      check(m.id===s.file.id && s.phase===m.type && this.waiters.has(m.type),'Unexpected acknowledgement');
      check(m.offset===(m.type==='ready'?s.ackedOffset:s.file.size),'Invalid acknowledged offset');
      this.waiters.get(m.type)?.resolve(m); return;
    }
    if(m.type==='manifest') { this.cb.manifest?.(manifest(m.files)); return; }
    if(m.type==='queue') {this.cb.queue?.(m);return;}
    if(m.type==='request') {
      check(!this.sending,'Another transfer is active');
      // Sending runs separately so ACK messages can be processed while it waits.
      this.cb.request?.(m); return;
    }
    if(m.type==='cancel_ack') {
      if(this.draining?.id===m.id)this.waiters.get('cancel_ack')?.resolve(m);
      return;
    }
    if(m.type==='cancel') {
      check(typeof m.id==='string' && /^[a-f0-9]{32}$/.test(m.id),'Invalid cancellation');
      const s=this.sending;
      if(s?.file.id===m.id) {
        s.controller.abort(); this.cb.cancel?.();
        await s.done;
      }
      if(this.receiving?.file.id===m.id) {
        await this.finishReceive(false); this.cb.cancel?.();
      }
      // Ordered barrier: no more binary messages belonging to the cancelled request.
      this.emit({type:'cancel_ack',id:m.id});
      return;
    }
    if(m.type==='pause' || m.type==='resume') {
      if(this.draining || receiver?.cancelled)return;
      this.remotePaused=m.type==='pause';
      if(this.remotePaused) clearTimeout(this.idleTimer); else this.touch();
      this.cb.pause?.(m.type==='pause'); return; }
    if(this.draining?.id===m.id || (receiver?.cancelled && receiver.file.id===m.id))return;
    const r=this.receiving;
    check(r && m.id===r.file.id,'Unsolicited transfer');
    if(m.type==='preparing') {
      this.touch();
      const p=m.checksumProgress;
      check(p && Number.isSafeInteger(p.checkedBytes) && p.checkedBytes>=0 && p.checkedBytes<=r.file.size
        && Number.isSafeInteger(p.elapsedMs) && p.elapsedMs>=0 && typeof p.complete==='boolean'
        && (!p.complete || p.checkedBytes===r.file.size),'Invalid checksum progress');
      check(!r.checksumProgress || (!r.checksumProgress.complete && p.checkedBytes>=r.checksumProgress.checkedBytes
        && p.elapsedMs>=r.checksumProgress.elapsedMs),'Invalid checksum progress order');
      r.checksumProgress={checkedBytes:p.checkedBytes,totalBytes:r.file.size,elapsedMs:p.elapsedMs,complete:p.complete};
      this.cb.preparing?.(r.checksumProgress); return;
    }
    if(m.type==='metadata') {
      check(!r.metadataReceived && m.size===r.file.size && m.name===r.file.name && m.offset===r.offset
        && m.prefixHash===hashHex(r.hash) && m.algorithm===CHECKSUM_ALGORITHM
        && validChunkSize(m.chunkSize),'Invalid transfer metadata');
      r.chunkSize=m.chunkSize;
      this.cb.chunkSize?.(r.chunkSize);
      this.touch(); r.metadataReceived=true;
      this.emit({type:'ready',id:r.file.id,offset:r.offset}); return;
    }
    if(m.type==='eof') {
      check(r.metadataReceived && r.offset===r.file.size && !r.block && validHash(m.checksum)
        && hashHex(r.hash)===m.checksum,'File integrity check failed');
      const file=r.file;
      await this.finishReceive(true);
      this.emit({type:'complete',id:file.id,offset:file.size});
      this.cb.complete?.(file); return;
    }
    throw new Error('Unknown transfer message');
  }
  async sendFile(file,blob,request,paused=()=>false) {
    cancelled(this.controller.signal);
    check(!this.sending && !this.receiving);
    const controller=new AbortController(), signal=controller.signal;
    const abort=()=>controller.abort(); this.controller.signal.addEventListener('abort',abort,{once:true});
    let done;
    const state={file,controller,phase:'preparing',sentOffset:request.offset,ackedOffset:request.offset,
      done:new Promise(resolve=>done=resolve)};
    this.sending=state;
    try {
      check(request.id===file.id && request.index===file.index && blob.size===file.size
        && validCheckpoint(request.offset,file.size,request.hash) && validWindow(request.windowChunks),'Invalid transfer request or resume checkpoint');
      const chunkSize=selectChunkSize(this.getSendLimit());
      state.chunkSize=chunkSize;
      const windowBytes=request.windowChunks*chunkSize;
      this.cb.chunkSize?.(chunkSize);
      let hash=new Uint8Array(32), readHashMs=0;
      let lastPreparing=performance.now();
      const reportPreparing=(checkedBytes,complete=false)=>{
        const progress={checkedBytes,totalBytes:blob.size,elapsedMs:Math.round(readHashMs),complete};
        this.cb.preparing?.(progress);
        this.emit({type:'preparing',id:file.id,checksumProgress:progress});
        lastPreparing=performance.now();
      };
      const readBlock=async(offset,length)=>{
        cancelled(signal);
        const started=performance.now();
        const bytes=await bounded(blob.slice(offset,offset+length).arrayBuffer(),signal,this.timeout);
        check(bytes.byteLength===length,'Source file size mismatch');
        hash=await bounded(chainBytes(hash,bytes),signal,this.timeout);
        readHashMs+=performance.now()-started;
        cancelled(signal);
        return bytes;
      };
      const waitUnpaused=async()=>{
        while(paused())await bounded(new Promise(resolve=>setTimeout(resolve,100)),signal,this.timeout);
        cancelled(signal);
      };
      reportPreparing(0);
      // Only a resumed transfer must check its existing prefix up front.
      for(let n=0;n<request.offset;n+=CHECKSUM_BLOCK){
        const length=Math.min(CHECKSUM_BLOCK,request.offset-n);
        await waitUnpaused();await readBlock(n,length);
        if(performance.now()-lastPreparing>=500 && n+length<blob.size)reportPreparing(n+length);
      }
      check(request.hash===hashHex(hash),'Resume checkpoint does not match source');
      if(request.offset===file.size)reportPreparing(file.size,true);
      state.phase='ready';
      await this.wait('ready',()=>this.emit({type:'metadata',id:file.id,name:file.name,size:file.size,
        offset:request.offset,algorithm:CHECKSUM_ALGORITHM,prefixHash:request.hash,chunkSize}),signal);
      state.phase='streaming';
      for(let n=request.offset;n<blob.size;n+=CHECKSUM_BLOCK){
        await waitUnpaused();
        const length=Math.min(CHECKSUM_BLOCK,blob.size-n);
        // Read and hash once, then send the very same bytes as negotiated-size frames.
        // Source buffering stays at one block even if the receive window is small.
        const block=await readBlock(n,length);
        if(n===request.offset || n+length===blob.size || performance.now()-lastPreparing>=500)
          reportPreparing(n+length,n+length===blob.size);
        for(let at=0;at<length;at+=chunkSize){
          const frameLength=Math.min(chunkSize,length-at);
          await waitUnpaused();
          while(state.sentOffset-state.ackedOffset+frameLength>windowBytes){
            await this.wait('ack',()=>{},signal);
            await waitUnpaused();
          }
          cancelled(signal);
          state.sentOffset+=frameLength;
          this.send(block.slice(at,at+frameLength));
        }
      }
      // Never send EOF until every frame has been written and acknowledged.
      while(state.ackedOffset<file.size)await this.wait('ack',()=>{},signal);
      cancelled(signal);
      state.phase='complete';
      await this.wait('complete',()=>this.emit({type:'eof',id:file.id,checksum:hashHex(hash)}),signal);
      cancelled(signal);
      this.cb.sent?.(file);
    } finally {
      this.controller.signal.removeEventListener('abort',abort);
      for(const type of ['ready','ack','complete']){
        this.waiters.get(type)?.reject(new Error('Transfer ended'));
        this.waiters.delete(type);
      }
      this.sending=null; done();
    }
  }
}
