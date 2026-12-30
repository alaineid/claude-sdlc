import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {project,save,load} from '../plugins/delivery/scripts/store.mjs'
import {track} from '../plugins/delivery/scripts/lifecycle.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const id='8b57e3e7f5',kind='fix-bug',session='merge-session',head='a'.repeat(40),merge='b'.repeat(40)
const board='https://dev.azure.com/example/One/_workitems/edit/'
const ticket=board+'2072',other=board+'2073'
const pr='https://dev.azure.com/example/One/_git/example/pullrequest/1963'
const iso=new Date(Date.now()-80000).toISOString()

// A PR whose local and CI results are accepted, with one check left for the deployment.
function fixture(t,changes={}){
  const cwd=mkdtempSync(join(tmpdir(),'on-merge-test-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH}}
  execFileSync('git',['init','-q','-b','main'],opts)
  execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',
    'commit','-qm','base','--allow-empty'],opts)
  const p=project(cwd)
  const before=new Date(Date.parse(iso)-100000).toISOString()
  save(p,{id,session,kind,workflowVersion:7,scope:'default',root:p.root,baseline:{branch:'main'},phase:'ci-verified',started:before,
    pr:{url:pr,base:'main',head,host:'azure',linkedAt:before},ci:{suites:['checks'],results:{head,builds:[{name:'checks',status:'PASS',ref:'run 123'}]}},
    criteria:['the fix works','the fix works on DEV'],ticketScope:[ticket,other],
    tickets:[{url:ticket,category:'InProgress',action:'preserve',access:'both',mergeState:'Developed',onMerge:true},
      {url:other,category:'InProgress',action:'preserve',access:'both',mergeState:'Developed'}],...changes})
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const out=call(...args)
    assert.equal(out.status,0,args[0]+' '+out.stderr)
    return JSON.parse(out.stdout)
  }
  const decision=(key,state='Developed',sid=session)=>{
    const input=JSON.stringify({cwd,session_id:sid,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{
      command:`az boards work-item update --id ${key} --org https://dev.azure.com/example --state ${state}`}})
    const out=execFileSync(process.execPath,[root+'hooks/ticket-guard.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput.permissionDecision:'none'
  }
  const command=changes.kind??kind
  const facts=['sync',id,command,pr,'main',head,'completed',merge,iso]
  const plan=()=>run('postcheck',id,command,'dev-check','R2','Check the fix on DEV').item
  const result=(attempt,status,observed)=>run('postresult',id,command,attempt,head,merge,status,'DEV run 1',observed)
  return {call,run,decision,facts,release:[...facts,'--release'],plan,result,read:()=>load(p,id),
    change:fields=>save(p,{...load(p,id),...fields})}
}

test('a ticket whose rule applies at the merge moves while its DEV check stays pending',t=>{
  const {run,decision,facts,release,plan,read}=fixture(t)
  plan()
  assert.equal(decision(2072),'deny')
  assert.deepEqual(run(...facts).tickets,[])
  assert.equal(decision(2072),'deny','a plain sync releases nothing')
  const released=run(...release)
  assert.deepEqual(released.tickets,[ticket])
  assert.deepEqual(released.projectTargets,[{url:ticket,state:'Developed'}])
  assert.equal(released.early,true)
  assert.equal(released.postMerge.status,'PENDING')
  assert.equal(released.phase,'ci-verified')
  assert.equal(read().postChecks[0].status,'PENDING')
  assert.equal(decision(2072),'none')
  assert.equal(decision(2072,'Closed'),'deny','only the recorded state')
  assert.equal(decision(2073),'deny','a ticket without the rule still waits')
  assert.deepEqual(run(...release,'--session=new-session').tickets,[ticket])
  assert.equal(decision(2072,'Developed','new-session'),'none')
  assert.equal(decision(2072),'deny','the release belongs to the session that asked last')
})

test('after publication a ticket may only gain the rule for its recorded state',t=>{
  const {call,run,decision,release,plan,read}=fixture(t)
  plan()
  const before=read().tickets
  for(const options of [[],['--merge-state=Closed'],['--merge-state=Closed','--on-merge'],['--access=both','--on-merge'],['--on-merge','Active']])
    assert.notEqual(call('ticket',id,other,'InProgress',...options).status,0,options.join(' '))
  assert.notEqual(call('ticket',id,board+'2074','InProgress','--on-merge').status,0,'an unregistered ticket')
  assert.notEqual(call('ticket',id,other,'Proposed','--on-merge').status,0)
  assert.deepEqual(read().tickets,before)
  assert.equal(run('ticket',id,other,'InProgress','--on-merge').mergeState,'Developed')
  assert.deepEqual(run(...release).tickets,[ticket,other])
  assert.equal(decision(2073),'none')
})

test('without the rule a pending check still holds every ticket',t=>{
  const {run,decision,release,plan,read,change}=fixture(t)
  plan()
  change({tickets:read().tickets.map(({onMerge,...rest})=>rest)})
  const held=run(...release)
  assert.deepEqual(held.tickets,[])
  assert.match(held.blocked,/dev-check/)
  assert.equal(decision(2072),'deny')
})

for(const status of ['FAIL','BLOCKED','SKIP'])test(`a ${status} check holds the ticket and withdraws an earlier release`,t=>{
  const {run,decision,release,plan,result}=fixture(t)
  const {attempt}=plan()
  run(...release)
  assert.equal(decision(2072),'none')
  result(attempt,status,'The certificate did not open')
  assert.equal(decision(2072),'deny')
  assert.deepEqual(run(...release).tickets,[])
  assert.equal(decision(2072),'deny')
})

test('missing merge facts, an open PR or an unmapped test request release nothing',t=>{
  const {run,decision,facts,release,plan,change}=fixture(t)
  plan()
  assert.deepEqual(run(...facts.slice(0,-1),'--release').tickets,[])
  assert.deepEqual(run(...facts.slice(0,6),'active','--release').tickets,[])
  assert.equal(decision(2072),'deny')
  change({postRequest:true})
  assert.deepEqual(run(...release).tickets,[])
  assert.equal(decision(2072),'deny')
})

test('the CI result for this exact head must be accepted first',t=>{
  const {call,plan,release,decision,change}=fixture(t)
  plan()
  for(const fields of [{phase:'ci-pending'},{phase:'ci-verified',ci:{results:{head:'c'.repeat(40)}}}]){
    change(fields)
    assert.notEqual(call(...release).status,0)
    assert.equal(decision(2072),'deny')
  }
})

test('once every check passed and the run is complete both tickets are released as before',t=>{
  const {run,decision,facts,release,plan,result,change}=fixture(t)
  const {attempt}=plan()
  run(...facts)
  result(attempt,'PASS','The new holder opened the certificate')
  change({phase:'complete'})
  const released=run(...release)
  assert.deepEqual(released.tickets,[ticket,other])
  assert.equal(released.early,undefined)
  assert.equal(decision(2072),'none')
  assert.equal(decision(2073),'none')
})

for(const flow of ['build-feature','fix-bug']){
  test(flow+' refuses early release on missing build proof or a pending retry of a failed check',t=>{
    const f=fixture(t,{kind:flow})
    const {attempt}=f.plan()
    const {ci}=f.read()
    f.change({ci:{results:{head}}})
    assert.deepEqual(f.run(...f.release).tickets,[])
    f.change({ci})
    assert.deepEqual(f.run(...f.release).tickets,[ticket])
    f.result(attempt,'FAIL','Denied opening the file')
    f.run('postcheck',id,flow,'dev-check','R2','Check the fix on DEV','--retry')
    assert.deepEqual(f.run(...f.release).tickets,[])
    assert.equal(f.decision(2072),'deny')
  })
  test(flow+' requires an outstanding first check and verified policy evidence for a deployment-only release',t=>{
    const f=fixture(t,{kind:flow,phase:'deployment-pending',ci:{deploymentOnly:true,suites:[],
      results:{head,deploymentOnly:true,noRequiredBuilds:'host policy list for this commit',builds:[]}}})
    const {attempt}=f.plan()
    assert.deepEqual(f.run(...f.release).tickets,[ticket])
    f.result(attempt,'PASS','Opened the certificate')
    assert.deepEqual(f.run(...f.release).tickets,[],'still needs final acceptance')
  })
}

test('the rule is recorded per ticket and needs its own authorized state',()=>{
  const run={}
  assert.throws(()=>track(run,ticket,'InProgress','--on-merge'),/--merge-state/)
  assert.throws(()=>track({},ticket,'InProgress','--access=start-only','--merge-state=Developed','--on-merge'),/--merge-state/)
  assert.equal(track(run,ticket,'InProgress','--merge-state=Developed','--on-merge').onMerge,true)
  assert.equal(track(run,ticket,'InProgress').onMerge,true,'kept when the ticket is read again')
  const changed=track(run,ticket,'InProgress','--merge-state=Closed')
  assert.equal(changed.onMerge,undefined,'a new state needs the rule again')
  assert.equal(changed.mergeState,'Closed')
  assert.equal(track(run,ticket,'InProgress','--on-merge').onMerge,true)
  const limited=track(run,ticket,'InProgress','--access=read-only')
  assert.equal(limited.onMerge,undefined)
  assert.equal(limited.mergeState,undefined)
})
