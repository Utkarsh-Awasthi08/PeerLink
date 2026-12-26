export const CHUNK:number, MAX_RAM:number, ZERO:string;
export function check(ok:unknown,message?:string):asserts ok;
export function safeName(name:string):string;
export function manifest(items:unknown):TransferFile[];
export function chain(previous:string,bytes:ArrayBuffer):Promise<string>;
export function bounded<T>(promise:Promise<T>,signal?:AbortSignal|null,ms?:number):Promise<T>;
export function checksum(file:Blob,signal?:AbortSignal,progress?:(n:number)=>void):Promise<string>;
export interface TransferFile {id:string;index:number;name:string;size:number}
export interface Request {id:string;index:number;offset:number;hash:string}
export interface Sink {
 offset:number;hash:string;write(data:ArrayBuffer):Promise<void>;
 checkpoint(offset:number,hash:string):Promise<void>;close():Promise<void>;abort(preserve?:boolean):Promise<void>;
}
export class Transfer {
 constructor(send:(data:string|ArrayBuffer)=>void,callbacks?:{
 manifest?:(files:TransferFile[])=>void;queue?:(request:Request)=>void;request?:(request:Request)=>void;
 preparing?:()=>void;end?:(reason:string)=>void;error?:(error:Error)=>void;cancel?:()=>void;pause?:(paused:boolean)=>void;
 complete?:(file:TransferFile)=>void;sent?:(file:TransferFile)=>void;
 progress?:(index:number,bytes:number,total:number)=>void;
 },timeout?:number);
 receiving:{file:TransferFile;sink:Sink;offset:number}|null;
 sending:{file:TransferFile;controller:AbortController}|null;
 emit(message:Record<string,unknown>):void;
 input(data:string|ArrayBuffer):void;
 receive(file:TransferFile,sink:Sink):Promise<void>;
 sendFile(file:TransferFile,blob:Blob,request:Request,paused?:()=>boolean):Promise<void>;
 finishReceive(success:boolean,preserve?:boolean):Promise<void>;
 endSession(reason?:string):Promise<void>;
 cancel():Promise<void>;
 close():void;
}
