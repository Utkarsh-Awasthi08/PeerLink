import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

const source=readFileSync(new URL('../src/lib/roomCode.ts',import.meta.url),'utf8');
const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.ES2020}}).outputText;
const {generateCode,isRoomCode,generateTransferId,ROOM_CODE_LENGTH}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));

test('invite generation produces exactly ten valid Base32 characters',()=>{
 assert.equal(ROOM_CODE_LENGTH,10);
 for(let i=0;i<100;i++){
   const code=generateCode();
   assert.equal(code.length,10);assert.equal(isRoomCode(code),true);
 }
 assert.equal(isRoomCode('a'.repeat(32)),false);
 assert.equal(isRoomCode('abcdefghij'),false);
 assert.equal(isRoomCode('123456789'),false);
});
test('transfer IDs remain 32-character hexadecimal identifiers',()=>{
 for(let i=0;i<20;i++)assert.match(generateTransferId(),/^[a-f0-9]{32}$/);
});
