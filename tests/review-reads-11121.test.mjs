import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {plugin,fixture} from './delivery-fixture.mjs'
import {reviewRead} from '../plugins/delivery/hooks/review-read.mjs'

const first=1100,count=1050
const lines=Array.from({length:2230},(_,i)=>i<first-1?'+short':'+💡'.repeat(35+i%30))
const patch=lines.join('\r\n')
const role={agent_type:'delivery:correctness-reviewer',agent_id:'reviewer1'}
function standalone(t){
  const cwd=mkdtempSync(join(tmpdir(),'delivery-review-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const hook=(name,tool_name,tool_input,extra)=>{
    const event={cwd,session_id:'standalone',hook_event_name:'PreToolUse',tool_name,tool_input,permission_mode:'auto',...extra}
    const output=execFileSync(process.execPath,[plugin+'hooks/'+name+'.mjs'],{
      input:JSON.stringify(event),cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH}})
    return JSON.parse(output||'{}').hookSpecificOutput??{}
  }
  hook('approval','',{}, {hook_event_name:'UserPromptSubmit',prompt:'/review-pr https://github.com/example/orders/pull/42'})
  return {cwd,hook}
}
for(const kind of ['build-feature','fix-bug','review-pr']){
  test(kind+' narrows an oversized patch Read without authorizing access or skipping lines',t=>{
    const {cwd,hook}=kind==='review-pr'?standalone(t):fixture(t,kind)
    const file_path=join(cwd,'huge patch.diff')
    writeFileSync(file_path,patch)
    const original={file_path,offset:first,limit:count}
    for(const agent_type of ['delivery:reviewer','delivery:correctness-reviewer',...(kind==='review-pr'?[]:['delivery:developer'])]){
      const out=hook('preflight','Read',original,{...role,agent_type})
      assert.equal(out.permissionDecision,undefined)
      const limit=out.updatedInput?.limit
      assert.ok(limit>0 && limit<count)
      assert.deepEqual(out.updatedInput,{...original,limit})
      assert.match(out.additionalContext,new RegExp('offset='+ (first+limit)+'\\b'))
      assert.match(out.additionalContext,new RegExp('limit='+(count-limit)+'\\b'))
      assert.doesNotMatch(JSON.stringify(out),/short|💡/)
      assert.deepEqual(hook('preflight','Read',out.updatedInput,{...role,agent_type}),{})
    }
    const initial=hook('preflight','Read',{file_path},{...role,permission_mode:'default'})
    assert.equal(initial.permissionDecision,undefined)
    assert.ok(initial.updatedInput.limit>0)
    assert.match(initial.additionalContext,/EOF/)
    for(const agent_type of ['delivery:tester','Explore','other:reviewer','delivery:unknown',undefined])
      assert.deepEqual(hook('preflight','Read',original,{...role,agent_type}),{})
    assert.equal(readFileSync(file_path,'utf8'),patch)
  })
}
test('dense UTF-8 chunks cover exactly the requested interval with valid consecutive offsets',t=>{
  const {cwd}=standalone(t)
  writeFileSync(join(cwd,'review.patch'),patch)
  let offset=first,limit=count,chunks=0
  const seen=[]
  while(limit){
    const input={file_path:'review.patch',offset,limit}
    const result=reviewRead(cwd,input)
    const length=result?.updatedInput.limit??limit
    assert.ok(length>=1 && length<=limit)
    const chunk=lines.slice(offset-1,offset-1+length)
    assert.ok(Buffer.byteLength(chunk.join('\r\n'))<=22*1024)
    seen.push(...chunk)
    chunks++
    offset+=length
    limit-=length
  }
  assert.ok(chunks>1 && chunks<30)
  assert.deepEqual(seen,lines.slice(first-1,first-1+count))
})
test('skip links, special files, binary data, invalid inputs and ranges that already fit',t=>{
  const {cwd}=standalone(t)
  const file_path=join(cwd,'test.patch')
  writeFileSync(file_path,patch)
  writeFileSync(file_path+'.diff',Buffer.alloc(60000))
  symlinkSync(file_path,file_path+'.link.patch')
  execFileSync('mkfifo',[file_path+'.pipe.patch'])
  for(const extra of [{limit:1},{offset:2200,limit:500},{offset:3000},{offset:-1},{limit:'1000'},
    {limit:0},{pages:'1-5'},{file_path:file_path+'.link.patch'},{file_path:file_path+'.pipe.patch'},
    {file_path:file_path+'.diff'},{file_path:cwd},{file_path:'no-such-path.patch'}])
    assert.equal(reviewRead(cwd,{file_path,...extra}),undefined)
  const outside=standalone(t).cwd
  writeFileSync(join(outside,'external.patch'),patch)
  symlinkSync(outside,join(cwd,'external'))
  assert.equal(reviewRead(cwd,{file_path:join(outside,'external.patch')}),undefined)
  assert.equal(reviewRead(cwd,{file_path:join(cwd,'external/external.patch')}),undefined)
})
