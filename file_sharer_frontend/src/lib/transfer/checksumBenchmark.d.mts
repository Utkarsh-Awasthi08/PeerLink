export interface BenchmarkProgress {method:string;round:number;rounds:number;bytes:number;total:number}
export interface BenchmarkResult {
  size:number;rounds:number;wasmInitMs:number;matching:boolean;
  results:{id:string;name:string;blockSize:number;times:number[];medianMs:number;mibPerSecond:number}[];
}
export function runChecksumBenchmark(file:Blob,options?:{
  rounds?:1|3|5;signal?:AbortSignal;onProgress?:(value:BenchmarkProgress)=>void;
}):Promise<BenchmarkResult>;
