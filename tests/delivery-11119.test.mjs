import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {load,project,save} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'
import {section} from '../plugins/delivery/scripts/pr-state.mjs'

const url='https://dev.azure.com/example/app/_git/repo/pullrequest/3'
const ticket='https://dev.azure.com/example/app/_workitems/edit/42'
const merge='4'.repeat(40)
function setup(t,kind){
  const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
  const head=f.git('rev-parse','HEAD').trim()
  Object.assign(run,{phase:'complete',scope:'pr',pr:{url,host:'azure',head,base:'main'},
    tickets:[{url:ticket,category:'InProgress',access:'both'}],ticketScope:[ticket],
    evidence:[{status:'PASS',implementation:'guard.mjs',check:'Local guard checked'}]})
  save(p,run)
  function reply(message,extra={}){
    const input=JSON.stringify({session_id:session,cwd:f.cwd,hook_event_name:'Stop',
      stop_hook_active:false,last_assistant_message:message,...extra})
    return JSON.parse(execFileSync(process.execPath,[plugin+'hooks/timing.mjs'],
      {input,cwd:f.cwd,encoding:'utf8',env:{...process.env,HOME:f.cwd}})||'{}')
  }
  return {f,p,run,head,reply}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' gives the exact live result instruction, keeps failures and leaves unrun checks pending',t=>{
    const {f,head}=setup(t,kind)
    const attempt=f.run('postcheck',kind,'config','R1','Read the deployed setting').item.attempt
    f.run('postcheck',kind,'delivery','R1','Inspect queue delivery')
    const sync=f.run('sync',kind,url,'main',head,'completed',merge,new Date().toISOString(),'--session='+session)
    const next=sync.postMerge.record
    assert.ok(next?.includes(['postresult',f.start.id,kind,'<attempt>',head,merge].join(' ')))
    assert.match(next,/FAIL.*before/i)
    assert.match(next,/--session=run-fixture-1234/)
    const result=f.run('postresult',kind,attempt,head,merge,'FAIL','DEV readback','Switch was off','--session='+session)
    assert.equal(result.postMerge.status,'FAIL')
    assert.deepEqual(result.postMerge.checks.map(x=>x.status),['FAIL','PENDING'])
    assert.equal(f.run('report').run.evidence[0].status,'FAIL')
    assert.notEqual(f.call('postresult',kind,attempt,head,merge,'PASS','DEV','Switch enabled').status,0)
    const retry=f.run('postcheck',kind,'config','R1','Read the deployed setting','--retry')
    assert.notEqual(retry.item.attempt,attempt)
    assert.equal(f.run('report').run.postChecks[0].observed,'Switch was off')
  })
  test(kind+' stops once on a missing observation, without inventing evidence, approvals or actions',t=>{
    const {f,p,run,head,reply}=setup(t,kind)
    const check=f.run('postcheck',kind,'config','R1','Read the deployed setting').item
    f.run('postcheck',kind,'delivery','R1','Inspect queue delivery')
    f.run('sync',kind,url,'main',head,'completed',merge,new Date().toISOString(),'--session='+session)
    const message='The deployment succeeded but step 1 failed. The setting is off. May I repair it?'
    const before=load(p,run.id)
    const action=reply(message)
    assert.equal(action.decision,'block')
    assert.match(action.reason,/postresult/)
    assert.ok(action.reason.includes(check.attempt))
    assert.deepEqual(load(p,run.id),before)
    for(const extra of [{stop_hook_active:true},{session_id:'other-session'},{agent_id:'worker'},{agent_type:'tester'}])
      assert.deepEqual(reply(message,extra),{})
    assert.deepEqual(reply('Deployment succeeded. The live checks are waiting for permission.'),{})
    assert.deepEqual(reply('I have not run the live checks yet.'),{})
    f.run('postresult',kind,check.attempt,head,merge,'FAIL','DEV readback','Switch was off')
    assert.deepEqual(reply(message),{})
    assert.equal(reply('All live checks passed.').decision,'block')
  })
  test(kind+' warns before a green handoff if CI or the current PR readback is missing',t=>{
    const {p,run,reply}=setup(t,kind)
    run.phase='ci-pending'
    run.ci={deploymentOnly:true,suites:[]}
    run.publicationText={confirmed:true}
    save(p,run)
    const claim='All required policies passed. Ready to merge.'
    assert.match(reply(claim).reason??'',/ci-result/)
    assert.match(reply(claim).reason,/Complete associated work items/)
    assert.deepEqual(reply('Required checks are pending. Waiting for the build.'),{})
    run.phase='ci-verified'
    run.publicationText.needsSync=true
    save(p,run)
    assert.match(reply(claim).reason,/pr-sync/)
    assert.deepEqual(reply('PR description update blocked. Waiting for permission.'),{})
    run.publicationText.needsSync=false
    save(p,run)
    assert.deepEqual(reply(claim+' Leave “Complete associated work items” unchecked.'),{})
    run.mergedAt=new Date().toISOString()
    save(p,run)
    assert.deepEqual(reply(claim),{})
  })
}

test('review-pr checks unverified CI, live evidence and Azure transition risks without editing anything',t=>{
  const {f,p,head,reply,run}=setup(t,'build-feature')
  f.hook('approval','',{}, {prompt:'/review-pr 3',hook_event_name:'UserPromptSubmit'})
  const file=join(p.dir,'facts.json'),target='1'.repeat(40)
  const facts={url,head,target,base:'main',completionOptions:{transitionWorkItems:true},
    body:section('- PR checks: UNVERIFIED\n- Live check pending: R1\n- PENDING | config | DEV readback',head)}
  writeFileSync(file,JSON.stringify(facts))
  const plan=reviewPlan(target,head,'standard','none','--compact','--pr-facts='+file)
  const flags=plan.flags.join(' ')
  assert.match(flags,/UNVERIFIED/)
  assert.match(flags,/post-merge/i)
  assert.match(flags,/transitionWorkItems/)
  assert.equal(readFileSync(file,'utf8'),JSON.stringify(facts))
  assert.deepEqual(reply('Ready to merge. All checks passed.'),{})
  for(const op of ['postcheck','postresult','ticket-recovery','sync','monitor','receipt'])
    assert.match(f.pre('node "'+plugin+'scripts/run.mjs" '+op+' '+run.id)??'',/read.only/i)
  facts.completionOptions.transitionWorkItems=false
  facts.body=section('- PR checks: PASS\n- PASS | config | Verified on DEV',head)
  writeFileSync(file,JSON.stringify(facts))
  assert.doesNotMatch(reviewPlan(target,head,'standard','none','--pr-facts='+file).flags.join(' '),/transitionWorkItems|still reports UNVERIFIED|post-merge/i)
})
