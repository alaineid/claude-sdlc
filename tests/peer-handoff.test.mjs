import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {exampleTask,peerFixture} from './peer-fixture.mjs'

const hook=fileURLToPath(new URL('../plugins/delivery/hooks/invocation.mjs',import.meta.url))
function fixture(t,kind='build-feature',args='2608'){
  const home=mkdtempSync(join(tmpdir(),'delivery-handoff-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const config=join(home,'.claude'),dir=join(config,'projects','project')
  mkdirSync(dir,{recursive:true})
  const session=randomUUID(),path=join(dir,session+'.jsonl')
  const write=(body,modify=()=>{})=>{
    const f=peerFixture(home,session,body)
    const rows=[f.launch,f.bridge,{type:'attachment',content:'x'.repeat(600000)},f.row,
      {type:'assistant',sessionId:session,message:{role:'assistant',content:[{type:'tool_use',name:'plan'}]}},
      {type:'user',sessionId:session,isSidechain:false,message:{role:'user',content:[{type:'tool_result',content:'plan set'}]}}]
    modify(f,rows)
    writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
  }
  const input={skill:'delivery:'+kind,args}
  const dispatch=(edits={})=>{
    const event={session_id:session,transcript_path:path,cwd:home,hook_event_name:'PreToolUse',tool_name:'Skill',
      tool_use_id:randomUUID(),tool_input:input,...edits}
    const out=execFileSync(process.execPath,[hook],{input:JSON.stringify(event),cwd:home,encoding:'utf8',
      env:{PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:config}})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  return {home,config,path,write,dispatch}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' accepts a genuine Desktop follow-up once without UserPromptSubmit, after a planning tool',t=>{
    const {write,dispatch,config}=fixture(t,kind)
    write(exampleTask(kind))
    const other=kind==='build-feature'?'fix-bug':'build-feature'
    for(const edits of [{agent_id:'subagent'},{agent_type:'delivery:developer'},{cwd:tmpdir()},
      {session_id:randomUUID()},{tool_input:{skill:'delivery:'+other,args:'2608'}},
      {tool_input:{skill:'delivery:'+kind,args:'2609'}},{tool_input:{skill:kind,args:'2608'}}])
      assert.equal(dispatch(edits)?.permissionDecision,'deny')
    assert.equal(dispatch(),undefined)
    assert.equal(dispatch()?.permissionDecision,'deny')
    const dir=join(config,'delivery-v1','intake')
    assert.equal(readdirSync(dir).filter(n=>n.startsWith('scope-')).length,1)
    for(const name of readdirSync(dir))assert.doesNotMatch(name+readFileSync(join(dir,name),'utf8'),/remaining fields|Run it with/)
  })
  test(kind+' accepts an exact Task line and respects local scope',t=>{
    const args='--local APP-702 fix "a | b" and $HOME'
    const {write,dispatch,config}=fixture(t,kind,args)
    write('Task:\n/delivery:'+kind+' '+args+'\n\nUse only local files.')
    assert.equal(dispatch({tool_input:{skill:'delivery:'+kind,args:args.slice(8)}})?.permissionDecision,'deny')
    assert.equal(dispatch(),undefined)
    assert.ok(!readdirSync(join(config,'delivery-v1','intake')).some(n=>n.startsWith('scope-')))
  })
}

test('review-pr supports a verified Desktop task without enabling tracker capture',t=>{
  const {write,dispatch,config}=fixture(t,'review-pr','123')
  write('Task:\n/delivery:review-pr 123')
  assert.equal(dispatch(),undefined)
  assert.equal(dispatch()?.permissionDecision,'deny')
  assert.ok(!readdirSync(join(config,'delivery-v1','intake')).some(n=>n.startsWith('scope-')))
  write(exampleTask('review-pr','123'))
  assert.equal(dispatch()?.permissionDecision,'deny')
})

test('a free-standing mention, ambiguous assignment or conflicting ticket cannot initiate Delivery',t=>{
  const {write,dispatch}=fixture(t)
  for(const body of ['Run /delivery:build-feature 2608','Here is an example:\nTask:\n/delivery:build-feature 2608',
    'Next task for you: Do not run /delivery:build-feature 2608','Task:\n/build-feature 2608',
    'Task:\n/delivery:build-feature 2608\n\nSee also /fix-bug 19',exampleTask('build-feature').replace('Task 2608','Task 9999'),
    'Task:\n/delivery:build-feature 2608\nTask:\nWait', 'Task:\n/delivery:build-feature 2608\n/delivery:build-feature 2608']){
    write(body)
    assert.equal(dispatch()?.permissionDecision,'deny',body)
  }
})

test('untrusted, stale, malformed, superseded or unrelated peer messages are rejected',t=>{
  const {write,dispatch,path,home}=fixture(t)
  for(const change of [
    ({row})=>delete row.origin, ({row})=>row.isMeta=false, ({row})=>row.origin.hostInjected=false,
    ({row})=>row.turnOrigin='user',({row})=>row.origin.kind='tool',({row})=>row.isSidechain=true,
    ({row})=>row.origin.from='local_'+randomUUID(),({row})=>row.sessionId=randomUUID(),
    ({row})=>row.timestamp=new Date(Date.now()-301000).toISOString(),
    ({row})=>row.timestamp='unknown',({row})=>row.timestamp=new Date(Date.now()+60000).toISOString(),
    ({row})=>row.message.content='quoted example',({row})=>row.origin.body='Task:\n/delivery:build-feature 2608',
    ({file})=>rmSync(file),({launch})=>launch.sessions[0].id=randomUUID(),
    ({launch})=>launch.sessions[0].via='compact',({bridge})=>bridge.ownerAccountUuid='..',
    ({row},rows)=>rows.push({...row,message:{role:'user',content:'Stop.'},isMeta:false}),
    ({row},rows)=>rows.push({...row,origin:{...row.origin,body:'Pause now.'}}),
    (_,rows)=>rows.push({type:'system',subtype:'compact_boundary'})
  ]){
    write(exampleTask('build-feature'),change)
    assert.equal(dispatch()?.permissionDecision,'deny',String(change))
  }
  write(exampleTask('build-feature'))
  const outside=join(home,'copied.jsonl')
  writeFileSync(outside,readFileSync(path))
  assert.equal(dispatch({transcript_path:outside})?.permissionDecision,'deny')
  writeFileSync(path,'{broken')
  assert.equal(dispatch()?.permissionDecision,'deny')
})

test('a second assignment in the same session gets its own receipt and command scope',t=>{
  const {write,dispatch}=fixture(t)
  write('Task:\n/delivery:build-feature 2608')
  assert.equal(dispatch(),undefined)
  const input={skill:'delivery:fix-bug',args:'APP-123'}
  write('Next task for you: Jira Bug APP-123. Run it with the delivery plugin: /delivery:fix-bug APP-123')
  assert.equal(dispatch()?.permissionDecision,'deny')
  assert.equal(dispatch({tool_input:input}),undefined)
  const denied=dispatch({tool_input:input})
  assert.equal(denied.permissionDecision,'deny')
  assert.match(denied.permissionDecisionReason,/Do not continue manually/)
})
