import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {pushKeys} from '../plugins/delivery/scripts/push-condition.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const instruction='push the test fixes once the tester passes R3'
const session='push-session'
const releaseLine=/allow push for CI [a-f0-9]{10} R3 [a-f0-9]{16}/

function setup(t,kind,ci=true){
  const cwd=mkdtempSync(join(tmpdir(),'push guard '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],opts)
  git('init','-qb','topic')
  git('commit','--allow-empty','-qm','base')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const {id}=run('start',kind,session,'standard','default','none','repair','first','second','concurrency')
  if(ci)run('policy',id,'ci-only','project instructions','project-build')
  run('implement',id,'focused test repair')
  writeFileSync(join(cwd,'case'),'correction')
  const {candidate:{token}}=run('verify',id,'none')
  const {checks:{checkId}}=run('final',id,token,'reviewer')
  const hook=(name,event)=>{
    const input=JSON.stringify({cwd,session_id:session,...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input})
    if(out)return JSON.parse(out).hookSpecificOutput
  }
  const user=(prompt,extra={})=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt,...extra})?.additionalContext
  const push=(extra={})=>hook('preflight',{tool_name:'Bash',tool_input:{command:'git push -u origin topic'},...extra})?.permissionDecisionReason
  const tester=(status,stamp=checkId)=>hook('usage',{hook_event_name:'SubagentStop',agent_id:'worker',agent_type:'delivery:tester',
    last_assistant_message:'DELIVERY '+stamp+' R1=PASS R2=PASS R3='+status+' SCOPE=PASS'})
  const publish=status=>call(ci?'prepublish':'finish',id,token,'reviewer,tester','PASS|one|done','PASS|two|done',status+'|case|project-build')
  const commit=()=>{git('add','case');git('commit','-qm','changes')}
  return {run,id,user,push,tester,publish,commit,cwd}
}

test('only direct conditional push requests add numbered restrictions',()=>{
  assert.deepEqual(pushKeys(instruction),['R3'])
  assert.deepEqual(pushKeys('Please do not push until R3 and r4 pass.'),['R3','R4'])
  assert.deepEqual(pushKeys('Once R3 is approved, push.'),['R3'])
  for(const text of ['yes','What does push once R3 passes mean?','R3 passed','Push the updated R3 test','allow push for CI'])
    assert.deepEqual(pushKeys(text),[])
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' keeps an explicit tester PASS condition separate from approval to push for CI',t=>{
    const {user,tester,publish,push,commit,run,id}=setup(t,kind)
    assert.match(user(instruction),/tester PASS/)
    assert.match(push(),/MISSING/)
    tester('PASS','old-check')
    assert.match(push(),/MISSING/)
    for(const status of ['PARTIAL','CI+LIVE','LIVE','FAIL']){
      tester(status)
      assert.match(push(),/tester PASS/)
      assert.doesNotMatch(push(),releaseLine)
    }
    tester('CI')
    const blocked=publish('CI')
    assert.notEqual(blocked.status,0)
    const line=blocked.stderr.match(releaseLine)?.[0]
    assert.ok(line,blocked.stderr)
    for(const extra of [{agent_id:'agent'},{agent_type:'delivery:tester'},{session_id:'other'},{hook_event_name:'PreToolUse'}])
      assert.equal(user(line,extra),undefined)
    for(const text of ['yes','no '+line,line.replace('R3','R1')])assert.equal(user(text),undefined)
    assert.notEqual(publish('CI').status,0)
    assert.match(user(line),/still requires/)
    assert.equal(run('report',id).checks.rows[2].status,'CI')
    assert.equal(publish('CI').status,0)
    commit()
    assert.equal(push(),undefined)
    assert.match(push({agent_type:'delivery:developer',agent_id:'worker'}),/coordinator/)
    // A later restriction invalidates the old one-time approval, even after prepublish.
    user(instruction)
    assert.equal(user(line),undefined)
    assert.match(push(),/tester PASS/)
  })
}

test('a fresh tester PASS allows publication without a prompt exception',t=>{
  const {run,id,tester,publish,push,commit}=setup(t,'build-feature')
  run('push-hold',id,'R3')
  tester('PASS')
  assert.equal(publish('PASS').status,0)
  commit()
  assert.equal(push(),undefined)
})

test('local verification retains the exact user requirement and reviewed tree until push',t=>{
  const {user,tester,publish,push,commit,cwd}=setup(t,'fix-bug',false)
  user(instruction)
  tester('PASS')
  assert.match(push(),/finish/)
  assert.equal(publish('PASS').status,0)
  commit()
  assert.equal(push(),undefined)
  writeFileSync(join(cwd,'case'),'unreviewed')
  assert.match(push(),/paused/)
  assert.equal(push({session_id:'unrelated'}),undefined)
})
