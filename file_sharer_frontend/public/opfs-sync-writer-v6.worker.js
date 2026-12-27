// Protocol v6: check disk contents in 4 MiB blocks, matching the sender.
// A serialized RPC queue and flush-before-ACK keep the worker queue bounded.
const CHECKSUM_BLOCK=4*1024*1024;
let handle=null, offset=0;
let queue=Promise.resolve();
async function storedHash(length) {
  let hash=new Uint8Array(32);
  for(let at=0;at<length;at+=CHECKSUM_BLOCK){
    const data=new Uint8Array(Math.min(CHECKSUM_BLOCK,length-at));
    let read=0;
    while(read<data.length){const n=handle.read(data.subarray(read),{at:at+read});if(!n)throw Error('Short read');read+=n;}
    const input=new Uint8Array(32+data.length);input.set(hash);input.set(data,32);
    hash=new Uint8Array(await crypto.subtle.digest('SHA-256',input));
  }
  return Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
}
self.onmessage=event=>{
  queue=queue.then(async()=>{
    const m=event.data;
    try {
      let result;
      if(!/^[a-f0-9]{32}$/.test(m.id))throw Error('Invalid storage identifier');
      if(m.type==='init') {
        const root=await navigator.storage.getDirectory();
        const dir=await root.getDirectoryHandle('peerlink-transfers',{create:true});
        const file=await dir.getFileHandle(m.id,{create:true});
        handle=await file.createSyncAccessHandle();
        offset=m.offset||0;
        if(handle.getSize()<offset) throw new Error('Partial file is shorter than checkpoint');
        handle.truncate(offset);
        if(await storedHash(offset)!==m.hash) throw new Error('Saved partial data failed verification');
      } else if(m.type==='write') {
        let written=0;
        const data=new Uint8Array(m.chunk);
        while(written<data.length) {
          const n=handle.write(data.subarray(written),{at:offset+written});
          if(!n) throw new Error('Short disk write');
          written+=n;
        }
        offset+=written; handle.flush();
      } else if(m.type==='verify') {
        handle.flush();
        if(handle.getSize()!==offset || await storedHash(offset)!==m.hash)throw Error('Saved file integrity check failed');
      } else if(m.type==='close') { handle?.flush(); handle?.close(); handle=null; }
      else if(m.type==='delete') {
        handle?.close(); handle=null;
        const root=await navigator.storage.getDirectory();
        const dir=await root.getDirectoryHandle('peerlink-transfers');
        await dir.removeEntry(m.id);
      }
      self.postMessage({rpc:m.rpc,result});
    } catch(error) { self.postMessage({rpc:m.rpc,error:String(error.message||error),errorName:String(error.name||'Error')}); }
  });
};
