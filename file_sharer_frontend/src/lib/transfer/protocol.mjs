// Protocol v4: receiver-advertised bounded sliding window of 64 KiB chunks.
// SHA-256 chain provides bounded-memory
// whole-file verification: H(n) = SHA256(H(n-1) || chunk(n)), H(0) = 32 zero bytes.
export const VERSION = 4;
export const CHUNK = 64 * 1024;
export const WINDOW_CHUNKS = 16;
export const WINDOW_BYTES = CHUNK * WINDOW_CHUNKS;
const CONTROL_QUEUE_BYTES = 3 * CHUNK;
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
export async function chain(previous, bytes) {
  check(/^[a-f0-9]{64}$/.test(previous));
  const input = new Uint8Array(32 + bytes.byteLength);
  for (let i=0;i<32;i++) input[i] = parseInt(previous.slice(i*2,i*2+2),16);
  input.set(new Uint8Array(bytes),32);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',input)), b=>b.toString(16).padStart(2,'0')).join('');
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
  let hash=ZERO;
  for(let offset=0;offset<file.size;offset+=CHUNK) {
    const bytes=await bounded(file.slice(offset,offset+CHUNK).arrayBuffer(),signal);
    hash=await bounded(chain(hash,bytes),signal); progress(offset+bytes.byteLength);
  }
  return hash;
}

/** Testable transport independent of React, WebRTC, and browser disk APIs.
 * Requires a reliable, ordered data channel. Raw binary frames belong to the
 * active request; the cancel acknowledgement is a barrier before a new request.
 */
export class Transfer {
  constructor(send, callbacks = {}, timeout = 30000, windowChunks = WINDOW_CHUNKS) {
    check(validWindow(windowChunks), 'Invalid receive window');
    this.send=send; this.cb=callbacks; this.timeout=timeout;
    this.windowChunks=windowChunks;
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
    const controller=new AbortController();
    const off=()=>controller.abort(); this.controller.signal.addEventListener('abort',off,{once:true});
    const state={file,sink,controller,offset:sink.offset||0,hash:sink.hash||ZERO,off,cancelled:false};
    this.receiving=state; this.remotePaused=false; this.touch();
    this.emit({type:'request',id:file.id,index:file.index,offset:state.offset,hash:state.hash,windowChunks:this.windowChunks});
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
    const limit=binary?this.windowChunks*CHUNK:CONTROL_QUEUE_BYTES;
    const frames=binary?'queuedBinaryFrames':'queuedControlFrames';
    const frameLimit=binary?this.windowChunks:CONTROL_QUEUE_FRAMES;
    if((binary && !(data instanceof ArrayBuffer)) || !Number.isSafeInteger(size) || size<=0
      || size>(binary?CHUNK:CHUNK+2048) || this[counter]+size>limit || this[frames]>=frameLimit) {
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
      const r=this.receiving; check(r && r===receiver && r.expected,'Unexpected binary chunk');
      this.touch();
      const expectedLength=Math.min(CHUNK,r.file.size-r.offset);
      check(data.byteLength===expectedLength && expectedLength>0,'Invalid chunk size');
      const hash=await bounded(chain(r.hash,data),r.controller.signal,this.timeout);
      await bounded(r.sink.write(data),r.controller.signal,this.timeout);
      // Checkpoint must finish before acknowledging; never acknowledge pending disk writes.
      await bounded(r.sink.checkpoint(r.offset+data.byteLength,hash),r.controller.signal,this.timeout);
      cancelled(r.controller.signal);
      r.offset+=data.byteLength; r.hash=hash;
      this.cb.progress?.(r.file.index,r.offset,r.file.size);
      release();
      this.emit({type:'ack',id:r.file.id,offset:r.offset});
      return;
    }
    check(data.length<=CHUNK,'Control message too large');
    const m=JSON.parse(data); check(m?.v===VERSION,'Unsupported transfer protocol; refresh both devices');
    if(m.type==='ack') {
      const s=this.sending;
      // Late ACKs may arrive while the sender is stopping a cancelled transfer.
      if(!s || s.controller.signal.aborted)return;
      check(m.id===s.file.id && s.phase==='streaming','Unexpected acknowledgement');
      const next=s.ackedOffset+Math.min(CHUNK,s.file.size-s.ackedOffset);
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
    if(m.type==='preparing') { this.touch(); this.cb.preparing?.(); return; }
    if(m.type==='metadata') {
      check(m.size===r.file.size && m.name===r.file.name && m.offset===r.offset
        && /^[a-f0-9]{64}$/.test(m.checksum) && m.algorithm==='sha256-chain-64k-v1');
      this.touch(); r.expected=m.checksum;
      this.emit({type:'ready',id:r.file.id,offset:r.offset}); return;
    }
    if(m.type==='eof') {
      check(r.expected && r.offset===r.file.size && r.hash===r.expected,'File integrity check failed');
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
      check(request.id===file.id && request.index===file.index && Number.isSafeInteger(request.offset)
        && request.offset>=0 && request.offset<=file.size && blob.size===file.size
        && (request.offset%CHUNK===0 || request.offset===file.size) && validWindow(request.windowChunks),'Invalid transfer request');
      const windowBytes=request.windowChunks*CHUNK;
      let hash=ZERO, prefix=ZERO;
      // Hash the original file in bounded chunks; also validate the receiver's resume prefix.
      let lastPreparing=0;
      for(let n=0;n<blob.size;n+=CHUNK) {
        cancelled(signal);
        if(Date.now()-lastPreparing>5000){this.emit({type:'preparing',id:file.id});lastPreparing=Date.now();}
        hash=await bounded(chain(hash,await bounded(blob.slice(n,n+CHUNK).arrayBuffer(),signal,this.timeout)),signal,this.timeout);
        if(n+Math.min(CHUNK,blob.size-n)===request.offset) prefix=hash;
      }
      check(request.hash===prefix,'Resume checkpoint does not match source');
      cancelled(signal);
      state.phase='ready';
      await this.wait('ready',()=>this.emit({type:'metadata',id:file.id,name:file.name,size:file.size,
        offset:request.offset,algorithm:'sha256-chain-64k-v1',checksum:hash}),signal);
      state.phase='streaming';
      while(state.ackedOffset<file.size) {
        cancelled(signal);
        const offset=state.sentOffset;
        const length=Math.min(CHUNK,file.size-offset);
        if(length>0 && offset-state.ackedOffset+length<=windowBytes) {
          while(paused()) await bounded(new Promise(resolve=>setTimeout(resolve,100)),signal,this.timeout);
          const bytes=await bounded(blob.slice(offset,offset+length).arrayBuffer(),signal,this.timeout);
          check(bytes.byteLength===length,'Source file size mismatch');
          while(paused()) await bounded(new Promise(resolve=>setTimeout(resolve,100)),signal,this.timeout);
          cancelled(signal);
          // Reserve credit before sending: an ACK may arrive while reading the next chunk.
          state.sentOffset=offset+bytes.byteLength;
          this.send(bytes);
        }else{
          // No room (or all bytes sent). Each valid ACK frees credit; wait
          // only when necessary, and never finish until every byte is committed.
          await this.wait('ack',()=>{},signal);
        }
      }
      cancelled(signal);
      state.phase='complete';
      await this.wait('complete',()=>this.emit({type:'eof',id:file.id}),signal);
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
