import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {project,save,load} from '../plugins/delivery/scripts/store.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const id='8b57e3e7f4',head='a'.repeat(40),merge='b'.repeat(40),session='resumed-session'
const ticket='https://dev.azure.com/example/One/_workitems/edit/2072'
const pr='https://dev.azure.com/example/One/_git/example/pullrequest/1963'
const iso=new Date(Date.now()-80000).toISOString()
const update='az boards work-item update --id 2072 --org https://dev.azure.com/example --state Delivered'
function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'followup-test-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH}}
  execFileSync('git',['init','-q','-b','main'],opts)
  const p=project(cwd)
  const before=new Date(Date.parse(iso)-100000).toISOString()
  const old={id,session,kind,workflowVersion:6,scope:'default',root:p.root,phase:'complete',started:before,completed:before,
    pr:{url:pr,base:'main',head,host:'azure',linkedAt:before},criteria:['automatic filing','officer'],
    evidence:[{requirement:'automatic filing',implementation:'api',status:'PASS',check:'Live tests written, not run'},
      {requirement:'officer',implementation:'api',status:'PASS',check:'6 passed'}],
    ticketScope:[ticket],tickets:[{url:ticket,category:'InProgress',action:'preserve',access:'both',mergeState:'Delivered'}]}
  save(p,old)
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const hook=(file,event)=>{
    const input=JSON.stringify({cwd,session_id:session,...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+file+'.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  const denied=(sid=session)=>hook('ticket-guard',{hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:update},session_id:sid})?.permissionDecision
  const facts=['sync',id,kind,pr,'main',head,'completed',merge,iso]
  const plan=['postcheck',id,kind,'resubmit','R1','DEV Web API for resubmitted filings']
  const release=[...facts,'--release']
  return {old,call,run,hook,denied,facts,plan,release,read:()=>load(p,id)}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' saves real follow-up status on an older completed handoff and gates ticket updates',t=>{
    const {old,call,run,hook,denied,facts,plan,release,read}=fixture(t,kind)
    assert.equal(denied(),'deny')
    assert.equal(run(...facts).merged,true)
    assert.equal(denied(),'deny')
    const prompt='merged, check the tickets and run the BO Lite tests'
    const event={hook_event_name:'UserPromptSubmit',prompt}
    assert.match(hook('approval',event).additionalContext,/postcheck/)
    assert.equal(JSON.stringify(read()).includes(prompt),false)
    assert.deepEqual(run(...release).tickets,[])
    const {attempt}=run(...plan).item
    assert.equal(run(...plan).item.attempt,attempt)
    const result=['postresult',id,kind,attempt,head,merge]
    assert.equal(run('handoff',id).postMerge.status,'PENDING')
    assert.equal(run('report',id).run.evidence[0].status,'PENDING')
    assert.deepEqual(run(...release).tickets,[])
    assert.equal(denied(),'deny')
    for(const i of [4,5]){
      const wrong=[...result]
      wrong[i]='f'.repeat(40)
      assert.notEqual(call(...wrong,'PASS','DEV probe','5 passed').status,0)
    }
    assert.notEqual(call(...result,'PASS','DEV','not run').status,0)
    run(...result,'FAIL','DEV attempt 1','2 assertions failed')
    assert.equal(run('report',id).postMerge.status,'FAIL')
    assert.notEqual(call(...result,'PASS','DEV probe','5 passed').status,0)
    assert.deepEqual(run(...release).tickets,[])
    assert.equal(denied(),'deny')
    const retry=run(...plan,'--retry').item
    assert.notEqual(retry.attempt,attempt)
    const cleanup=run('postcheck',id,kind,'cleanup','R1','cleanup check').item
    run('postresult',id,kind,retry.attempt,head,merge,'PASS','DEV run 2','5 passed, zero failures')
    assert.deepEqual(run(...release).tickets,[])
    assert.equal(denied(),'deny')
    run('postresult',id,kind,cleanup.attempt,head,merge,'PASS','DEV snapshot','24 existing cases unchanged')
    assert.equal(denied(),'deny')
    const report=run('report',id)
    assert.equal(report.postMerge.status,'PASS')
    assert.match(report.run.evidence[0].check,/5 passed.*24 existing cases unchanged/)
    assert.equal(report.run.evidence[0].atCompletion.check,old.evidence[0].check)
    assert.deepEqual(read().evidence,report.run.evidence)
    assert.deepEqual(report.run.evidence[1],old.evidence[1])
    assert.equal(report.run.completed,old.completed)
    assert.equal(report.run.postChecks[0].status,'FAIL')
    assert.equal(run('handoff',id).postMerge.checks.length,2)
    assert.deepEqual(run(...release).tickets,[ticket])
    assert.equal(denied(),undefined)
    assert.equal(read().release.session,session)
    assert.equal(run(...facts).merged,true)
    assert.equal(denied(),'deny')
    assert.deepEqual(run(...release,'--session=new-session').tickets,[ticket])
    assert.equal(denied('new-session'),undefined)
    assert.equal(denied(),'deny')
    run(...plan,'--retry','--session=new-session')
    assert.equal(denied('new-session'),'deny')
  })
}

test('stale host facts, early results, missing timestamps and wrong commands cannot release a ticket',t=>{
  const {call,run,denied,plan,facts,release}=fixture(t,'build-feature')
  assert.notEqual(call('postcheck',id,'fix-bug',...plan.slice(3)).status,0)
  assert.notEqual(call('postcheck',id,'build-feature','bad','R3','outside scope').status,0)
  assert.deepEqual(run(...facts.slice(0,-1),'--release').tickets,[])
  assert.deepEqual(run(...facts.slice(0,6),'active','--release').tickets,[])
  assert.equal(denied(),'deny')
  const item=run(...plan).item
  const result=['postresult',id,'build-feature',item.attempt,head,merge,'PASS','DEV','5 passed']
  assert.notEqual(call(...result).status,0)
  run(...facts)
  run(...result)
  assert.deepEqual(run(...release).tickets,[ticket])
  assert.equal(denied(),undefined)
  const wrong=release.map(x=>x===head?'c'.repeat(40):x)
  assert.notEqual(call(...wrong).status,0)
  assert.equal(denied(),'deny')
  assert.notEqual(call(...release.map(x=>x===merge?'d'.repeat(40):x)).status,0)
  assert.equal(denied(),'deny')
})
