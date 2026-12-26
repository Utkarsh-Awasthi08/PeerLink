// Protocol v3: one 64 KiB chunk in flight. SHA-256 chain provides bounded-memory
// whole-file verification: H(n) = SHA256(H(n-1) || chunk(n)), H(0) = 32 zero bytes.
export const CHUNK = 64 * 1024;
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
    let timer;
    const abort = () => finish(new Error('Transfer cancelled or connection closed'));
    const finish = (error,value) => {
      clearTimeout(timer); signal?.removeEventListener('abort',abort);
      error ? reject(error) : resolve(value);
    };
    timer=setTimeout(()=>finish(new Error('Transfer timed out')),ms);
    if(signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort',abort,{once:true});
    Promise.resolve(promise).then(v=>finish(null,v),e=>finish(e));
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

/** Testable transport independent of React, WebRTC, and browser disk APIs. */
export class Transfer {
  constructor(send, callbacks = {}, timeout = 30000) {
    this.send=send; this.cb=callbacks; this.timeout=timeout;
    this.controller=new AbortController(); this.waiters=new Map(); this.receiving=null;
    this.sending=null; this.queue=Promise.resolve(); this.queuedBytes=0;
  }
  emit(message) { check(!this.controller.signal.aborted); this.send(JSON.stringify({v:3,...message})); }
  wait(type, run) {
    const key=type;
    check(!this.waiters.has(key));
    const p=new Promise((resolve,reject)=>this.waiters.set(key,{resolve,reject}));
    const result=bounded(p,this.controller.signal,type==='session_end_ack'?1500:this.timeout).finally(()=>this.waiters.delete(key));
    try { run(); } catch(e) { this.waiters.get(key)?.reject(e); }
    return result;
  }
  close() { clearTimeout(this.idleTimer); this.controller.abort(); this.waiters.clear(); }
  async receive(file,sink) {
    check(!this.receiving && !this.sending,'Another transfer is active');
    const controller=new AbortController();
    const off=()=>controller.abort(); this.controller.signal.addEventListener('abort',off,{once:true});
    const state={file,sink,controller,offset:sink.offset||0,hash:sink.hash||ZERO,off};
    this.receiving=state; this.remotePaused=false; this.touch();
    this.emit({type:'request',id:file.id,index:file.index,offset:state.offset,hash:state.hash});
  }
  touch() {
    clearTimeout(this.idleTimer);
    if(this.receiving && !this.remotePaused) this.idleTimer=setTimeout(()=>{
      const error=new Error('Receiving timed out; retry to resume');
      this.close();
      void this.finishReceive(false,true).finally(()=>this.cb.error?.(error));
    },this.timeout);
  }
  async cancel() {
    const state=this.receiving || this.sending;
    if(!state) return;
    try { this.emit({type:'cancel',id:state.file.id}); } catch {}
    state.controller.abort();
    if(this.receiving) await this.finishReceive(false);
  }
  async finishReceive(success, preserve=false) {
    const state=this.receiving;
    if(!state) return;
    clearTimeout(this.idleTimer); this.receiving=null; state.controller.abort();
    this.controller.signal.removeEventListener('abort',state.off);
    await bounded(success ? state.sink.close() : state.sink.abort(preserve),null,this.timeout);
  }
  async endSession(reason='disconnect') {
    const token=crypto.randomUUID();
    this.endToken=token;
    try {
      await this.wait('session_end_ack',()=>this.emit({type:'session_end',token,reason}));
    } finally {this.endToken=null;}
  }
  input(data) {
    // Process session intent before queued disk work. A channel close must not
    // beat a disconnect message simply because a write is still in flight.
    if(typeof data==='string' && data.length<512){
      try {
        const m=JSON.parse(data);
        if(m?.v===3 && m.type==='session_end' && typeof m.token==='string'
          && /^[a-f0-9-]{36}$/.test(m.token) && ['disconnect','kick'].includes(m.reason)){
          this.emit({type:'session_end_ack',token:m.token});
          this.cb.end?.(m.reason);
          return;
        }
        if(m?.v===3 && m.type==='session_end_ack' && this.endToken===m.token){
          this.waiters.get('session_end_ack')?.resolve(m);
          return;
        }
      } catch { /* regular validation below handles malformed messages */ }
    }
    // Bound application queues as well as the sender's transport queue.
    const size=typeof data==='string' ? data.length*2 : data.byteLength;
    if(size>CHUNK+2048 || this.queuedBytes+size>CHUNK*3) {
      this.cb.error?.(new Error('Peer exceeded receive window')); this.close(); void this.finishReceive(false).catch(()=>{}); return;
    }
    this.queuedBytes+=size;
    this.queue=this.queue.then(()=>this.handle(data)).catch(async error=>{
      if(this.controller.signal.aborted)return;
      try { this.emit({type:'cancel',id:this.receiving?.file.id}); } catch {}
      try { await this.finishReceive(false); } catch {}
      this.cb.error?.(error);
    }).finally(()=>this.queuedBytes-=size);
  }
  async handle(data) {
    const signal=this.controller.signal;
    check(!signal.aborted);
    if(typeof data!=='string') {
      this.touch();
      const r=this.receiving; check(r && r.expected,'Unexpected binary chunk');
      const expectedLength=Math.min(CHUNK,r.file.size-r.offset);
      check(data.byteLength===expectedLength && expectedLength>0,'Invalid chunk size');
      const hash=await bounded(chain(r.hash,data),r.controller.signal,this.timeout);
      await bounded(r.sink.write(data),r.controller.signal,this.timeout);
      // checkpoint must finish before acknowledging; never acknowledge pending disk writes.
      await bounded(r.sink.checkpoint(r.offset+data.byteLength,hash),r.controller.signal,this.timeout);
      r.offset+=data.byteLength; r.hash=hash;
      this.cb.progress?.(r.file.index,r.offset,r.file.size);
      this.emit({type:'ack',id:r.file.id,offset:r.offset});
      return;
    }
    check(data.length<=CHUNK,'Control message too large');
    const m=JSON.parse(data); check(m?.v===3,'Unsupported transfer protocol; refresh both devices');
    if(['ack','ready','complete'].includes(m.type)) {
      check(this.sending && m.id===this.sending.file.id,'Unexpected acknowledgement');
      this.waiters.get(m.type)?.resolve(m); return;
    }
    if(m.type==='manifest') { this.cb.manifest?.(manifest(m.files)); return; }
    if(m.type==='queue') {this.cb.queue?.(m);return;}
    if(m.type==='request') {
      check(!this.sending,'Another transfer is active');
      // Sending runs separately so ACK messages can be processed while it waits.
      this.cb.request?.(m); return;
    }
    if(m.type==='cancel') {
      if(this.sending?.file.id===m.id) { this.sending.controller.abort(); this.cb.cancel?.(); }
      if(this.receiving?.file.id===m.id) { await this.finishReceive(false); this.cb.cancel?.(); }
      return;
    }
    if(m.type==='pause' || m.type==='resume') {
      this.remotePaused=m.type==='pause';
      if(this.remotePaused) clearTimeout(this.idleTimer); else this.touch();
      this.cb.pause?.(m.type==='pause'); return; }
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
    check(!this.sending && !this.receiving);
    const controller=new AbortController(), signal=controller.signal;
    const abort=()=>controller.abort(); this.controller.signal.addEventListener('abort',abort,{once:true});
    this.sending={file,controller};
    try {
      check(request.id===file.id && request.index===file.index && Number.isSafeInteger(request.offset)
        && request.offset>=0 && request.offset<=file.size
        && (request.offset%CHUNK===0 || request.offset===file.size));
      let hash=ZERO, prefix=ZERO;
      // Hash the original file in bounded chunks; also validate the receiver's resume prefix.
      let lastPreparing=0;
      for(let n=0;n<blob.size;n+=CHUNK) {
        if(Date.now()-lastPreparing>5000){this.emit({type:'preparing',id:file.id});lastPreparing=Date.now();}
        hash=await bounded(chain(hash,await bounded(blob.slice(n,n+CHUNK).arrayBuffer(),signal,this.timeout)),signal,this.timeout);
        if(n+Math.min(CHUNK,blob.size-n)===request.offset) prefix=hash;
      }
      check(request.hash===prefix,'Resume checkpoint does not match source');
      await bounded(this.wait('ready',()=>this.emit({type:'metadata',id:file.id,name:file.name,size:file.size,
        offset:request.offset,algorithm:'sha256-chain-64k-v1',checksum:hash})),signal,this.timeout);
      for(let offset=request.offset;offset<blob.size;) {
        while(paused()) await bounded(new Promise(resolve=>setTimeout(resolve,100)),signal,this.timeout);
        const bytes=await bounded(blob.slice(offset,offset+CHUNK).arrayBuffer(),signal,this.timeout);
        const next=offset+bytes.byteLength;
        const ack=await bounded(this.wait('ack',()=>this.send(bytes)),signal,this.timeout);
        check(ack.offset===next,'Invalid acknowledged offset'); offset=next;
        this.cb.progress?.(file.index,offset,file.size);
      }
      const complete=await bounded(this.wait('complete',()=>this.emit({type:'eof',id:file.id})),signal,this.timeout);
      check(complete.offset===file.size);
      this.cb.sent?.(file);
    } finally {
      this.controller.signal.removeEventListener('abort',abort);
      for(const w of this.waiters.values()) w.reject(new Error('Transfer ended'));
      this.waiters.clear(); this.sending=null;
    }
  }
}
