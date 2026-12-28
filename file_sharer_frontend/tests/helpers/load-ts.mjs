import ts from 'typescript';
import vm from 'node:vm';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync,existsSync} from 'node:fs';
import {createRequire} from 'node:module';

const root=fileURLToPath(new URL('../../src/',import.meta.url));
const nativeRequire=createRequire(import.meta.url);

/** Load the actual TypeScript module graph, not extracted snippets. Each test gets isolated browser globals. */
export function createLoader(globals={},mocks={}){
 const modules=new Map();
 const context=vm.createContext({
  console,Promise,Date,Set,Map,WeakMap,Error,Blob,File,Event,AbortController,DOMException,URL,URLSearchParams,
  crypto:globalThis.crypto,performance:globalThis.performance,setTimeout,clearTimeout,setInterval,clearInterval,process:{env:{}},
  ...globals,
 });
 function load(specifier,from=root){
  if(Object.hasOwn(mocks,specifier))return mocks[specifier];
  let base;
  if(specifier.startsWith('@/'))base=path.join(root,specifier.slice(2));
  else if(specifier.startsWith('.')||path.isAbsolute(specifier))base=path.resolve(from,specifier);
  else return nativeRequire(specifier);
  const file=[base,base+'.ts',base+'.tsx',path.join(base,'index.ts')].find(p=>existsSync(p));
  if(!file)throw new Error('Cannot resolve '+specifier);
  if(modules.has(file))return modules.get(file).exports;
  if(file.endsWith('.mjs'))return nativeRequire(file);
  const module={exports:{}}; modules.set(file,module);
  const js=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{
   module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.ReactJSX,
  }}).outputText;
  const run=vm.runInContext('(function(require,module,exports){'+js+'\n})',context,{filename:file});
  run(name=>load(name,path.dirname(file)),module,module.exports);
  return module.exports;
 }
 return {load,context};
}
