import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {readFileSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {fixture,session,plugin} from './delivery-fixture.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'
import {section} from '../plugins/delivery/scripts/pr-state.mjs'
import {hash} from '../plugins/delivery/scripts/store.mjs'
import {progress} from '../plugins/delivery/scripts/rounds.mjs'
import {complexityAdvice} from '../plugins/delivery/scripts/policy.mjs'

const bound='Keep the existing API and O(n log n) time or better'
const base='a'.repeat(40),head='b'.repeat(40)
const url='https://github.com/example/project/pull/4'
for(const kind of ['build-feature','fix-bug']){
  test(kind+' hands the same checked PR file to retries and rejects losing the verification block',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
    const head=f.git('rev-parse','HEAD').trim()
    Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'abc',branch:'task',head},
      evidence:[{status:'PASS',implementation:'guard',check:'Passed all checks'}]})
    save(p,run)
    const render=()=>f.run('pr-text','--fallback=unavailable')
    const opt='--template='+join(p.dir,'template.md')
    f.write('.git/delivery-v1/template.md','Notes')
    assert.ok(f.call('pr-text','--fallback=unavailable',opt).status)
    f.write('.git/delivery-v1/template.md','Notes\n{{delivery}}')
    const template=f.run('pr-text','--fallback=unavailable',opt)
    const a=render()
    assert.equal(readFileSync(template.bodyFile,'utf8'),'Notes\n'+a.body)
    assert.equal(readFileSync(a.bodyFile,'utf8'),a.body)
    assert.equal(statSync(a.bodyFile).mode&0o777,0o600)
    assert.equal(render().bodyFile,a.bodyFile)
    assert.equal(f.pre('ghp pr create --title fix --body-file "'+a.bodyFile+'"'),undefined)
    assert.equal(f.pre('az repos pr create --draft false --description "$(cat \''+a.bodyFile+'\')"'),undefined)
    for(const cmd of ['ghp pr create --body lost','glab mr create --description lost','ghp pr create',
      'ghp pr create -F "'+a.bodyFile+'" --body bad'])assert.match(f.pre(cmd),/bodyFile/)
    writeFileSync(a.bodyFile,'altered')
    assert.match(f.pre('ghp pr create --body-file "'+a.bodyFile+'"'),/bodyFile/)
    assert.ok(f.call('pr-text','--fallback=unavailable').status)
    writeFileSync(a.bodyFile,a.body)
    f.run('link',url,'main',head)
    const facts=join(p.dir,'facts.json')
    const sync=body=>{
      writeFileSync(facts,JSON.stringify({url,head,base:'main',body}))
      return f.run('pr-sync',facts)
    }
    assert.equal(sync('lost').status,'manual')
    assert.match(f.run('report').run.prDescription,/pending/)
    assert.equal(sync('Notes\n'+a.body).status,'verified')
    assert.equal(f.run('report').run.prDescription,'verified')
    // A verified host description can include human notes outside the block.
    assert.match(f.pre('ghp pr edit 4 -F "'+a.bodyFile+'"'),/bodyFile/)
    assert.equal(sync('lost').status,'manual')
    const repaired=load(p,run.id)
    const earlier=section('previous facts',base)
    repaired.ci={previousPR:{head:base}}
    repaired.publicationText.previous=hash(earlier)
    save(p,repaired)
    const update=sync('Human notes\n'+earlier)
    assert.equal(update.status,'update')
    assert.equal(readFileSync(update.bodyFile,'utf8'),'Human notes\n'+a.body)
    assert.equal(f.pre('ghp pr edit 4 --body-file "'+update.bodyFile+'"'),undefined)
    assert.equal(sync(update.body).status,'verified')
  })
  test(kind+' gives every reviewer the same fallback while preserving checks on unsafe or stale inputs',t=>{
    const f=fixture(t,kind,{domains:'security'})
    f.run('implement','Add guard','node --version')
    f.write('guard.mjs','export const enabled=true')
    const freeze=f.run('verify','none')
    assert.deepEqual(freeze.reviewEvidence.paths,['guard.mjs'])
    const missing='--evidence='+join(f.cwd,'.git/no.patch')
    for(const role of ['reviewer','security-reviewer']){
      const a=f.run('dispatch',role,'standard','Check the guard',missing)
      assert.match(a.prompt,/missing.*guard\.mjs/i)
      assert.doesNotMatch(a.prompt,/no\.patch/)
      assert.deepEqual(f.hook('route','Agent',a),{})
    }
    assert.ok(f.call('dispatch','tester','standard','Check the guard',missing).status)
    symlinkSync('absent',join(f.cwd,'.git/no.patch'))
    const args=['dispatch','reviewer','standard','Check guard']
    assert.ok(f.call(...args,missing).status)
    f.write('guard.mjs','drift')
    assert.match(f.call(...args,missing+'2').stderr,/Stale candidate/)
  })
  test(kind+' keeps routine complexity checks with general review and honors material domains',t=>{
    const f=fixture(t,kind,{criterion:bound,tier:'simple'})
    assert.match(f.start.complexityAdvice,/general review/)
    assert.equal(f.start.tier,'simple')
    assert.deepEqual(f.start.required,['reviewer','tester'])
    f.run('implement','Add guard','node --version')
    assert.equal(f.run('verify','performance').domains,'performance')
  })
}

test('review-pr shares missing evidence warning and checks the exact revisions without an edit',t=>{
  const f=fixture(t,'fix-bug')
  const snapshot=join(f.cwd,'.git/pr.json')
  const facts=JSON.stringify({url,base:'main',target:base,head,body:'Legacy test claim'})
  writeFileSync(snapshot,facts)
  const plan=reviewPlan(base,head,'standard','security','--pr-facts='+snapshot,'--criterion='+bound,'--evidence='+snapshot+'-absent')
  assert.match(plan.flags.join(' '),/unmanaged/)
  assert.equal(plan.reviewers.length,2)
  for(const agent of plan.reviewers){
    assert.match(agent.prompt,/missing.*exact.*diff/i)
    assert.match(agent.prompt,/general review/)
    assert.ok(agent.prompt.includes(base) && agent.prompt.includes(head))
  }
  assert.equal(readFileSync(snapshot,'utf8'),facts)
  assert.throws(()=>reviewPlan(base,head,'standard','none','--pr-facts='+snapshot+'-absent'))
  assert.throws(()=>reviewPlan(base,head,'low','none','--evidence='+f.cwd))
})

test('routine hints never hide material performance or public API review',()=>{
  for(const item of ['p99 latency budget','high throughput','performance review','unbounded data',
    'avoid quadratic time','benchmark peak memory','Add a public endpoint','hot path','SLA','optimize runtime'])
    assert.equal(complexityAdvice([bound,item]),undefined,item)
  const plan=reviewPlan(base,head,'low','performance','--criterion='+bound,'--criterion=Add a public endpoint')
  assert.deepEqual(plan.reviewers.map(a=>a.subagent_type),['delivery:reviewer','delivery:performance-reviewer','delivery:compatibility-reviewer'])
})

for(const kind of ['build-feature','fix-bug','review-pr'])test(kind+' clocks only its own top-level command and labels timing boundaries',t=>{
  const f=fixture(t,'fix-bug')
  const prompt=prompt=>f.hook('approval','',{}, {hook_event_name:'UserPromptSubmit',prompt})
  const read=()=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/timing.mjs',session],{cwd:f.cwd,env:{HOME:f.cwd,PATH:process.env.PATH}}))
  assert.equal(read().status,'unavailable')
  prompt('/delivery:'+kind+' a private goal')
  assert.equal(read().command,kind)
  assert.ok(read().invocationToReportSeconds>=0)
  f.hook('timing','',{}, {hook_event_name:'Stop',agent_id:'worker'})
  assert.equal(read().invocationToStopSeconds,undefined)
  f.hook('timing','',{}, {hook_event_name:'Stop'})
  const stopped=read()
  assert.ok(stopped.invocationToStopSeconds>=0)
  assert.equal(stopped.invocationToReportSeconds,undefined)
  assert.ok(!JSON.stringify(stopped).includes('private'))
  f.hook('timing','',{}, {hook_event_name:'Stop'})
  assert.deepEqual(read(),stopped)
  prompt('<task-notification>\n<task-id>ab123</task-id>\n<summary>worker completed</summary>\n</task-notification>')
  assert.equal(read().submittedAt,stopped.submittedAt)
  assert.equal(read().status,'active')
  if(kind==='review-pr')assert.match(f.pre('ghp pr edit 4 --body edited'),/read-only/)
  f.hook('timing','',{}, {hook_event_name:'Stop'})
  assert.ok(read().invocationToStopSeconds>=stopped.invocationToStopSeconds)
  prompt('other request')
  assert.equal(read().status,'unavailable')
  const p=progress({started:new Date(2000),phase:'complete',completed:new Date(6000),pr:{linkedAt:new Date(11000)}},17000)
  assert.equal(p.checkpointToPrSeconds,9)
  assert.equal(p.checkpointToPrSeconds,p.toPrSeconds)
  assert.equal(p.elapsedSeconds,4)
})
