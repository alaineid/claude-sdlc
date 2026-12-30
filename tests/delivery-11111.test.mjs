import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const kinds=['build-feature','fix-bug']
const criterion='The minimum is a positive integer. Keep matching entries.'
for(const kind of [...kinds,'review-pr']){
  test(kind+' suggests separate checkout and host reads before the first tool, without granting access',t=>{
    const f=fixture(t,'fix-bug')
    const ask=prompt=>f.hook('approval','',{}, {session_id:session+'-other',prompt,hook_event_name:'UserPromptSubmit'})
    const reply=ask('/delivery:'+kind+' check an existing change')
    assert.match(reply.additionalContext,/inspect\.mjs.*checkout/)
    assert.match(reply.additionalContext,/one command/i)
    assert.equal(reply.permissionDecision,undefined)
    const probe=(command,more={})=>f.hook('preflight','Bash',{command,description:'Inspect status'},{
      session_id:session+'-other',permission_mode:'acceptEdits',...more})
    const local='git -c core.fsmonitor=false -C "'+f.cwd+'" status --porcelain'
    assert.deepEqual(probe(local).updatedInput,{command:'git -c core.fsmonitor=false status --porcelain',description:'Inspect status'})
    assert.equal(probe(local).permissionDecision,undefined)
    for(const command of [local+'; git add .',local+' >file',local.replace(f.cwd,'/'),local.replace(f.cwd,'$PWD'),local.replace('status','add')])
      assert.equal(probe(command).updatedInput,undefined)
    assert.equal(probe(local,{permission_mode:'auto'}).updatedInput,undefined)
    assert.equal(ask('ordinary text').additionalContext,undefined)
    assert.equal(probe(local).updatedInput,undefined)
    const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/inspect.mjs','checkout',...args],{cwd:f.cwd}))
    const initial=run()
    assert.equal(initial.branch,'task')
    assert.equal(initial.head,f.git('rev-parse','HEAD').trim())
    const index=join(f.cwd,'.git/index')
    f.write('new file.txt','not for output')
    f.write('outputs/core.xml','changed')
    f.git('remote','add','origin','https://example.invalid/do-not-print')
    const before=readFileSync(index)
    const current=run()
    assert.equal(current.dirty,true)
    assert.equal(current.changes.length,2)
    assert.doesNotMatch(JSON.stringify(current),/do-not-print|not for output/)
    assert.deepEqual(readFileSync(index),before)
    assert.ok(spawnSync(process.execPath,[plugin+'scripts/inspect.mjs','checkout','--git-dir=/other'],{cwd:f.cwd}).status)
    f.git('switch','--detach','-q')
    assert.equal(run().branch,null)
  })
}
for(const kind of kinds){
  test(kind+' keeps small developer tasks inside valid inputs and hands off a single complete edit',t=>{
    const f=fixture(t,kind,{slash:true,tier:'simple',criterion})
    const imp=f.run('implement','Support the contract','node --test')
    assert.match(imp.followupAdvice,/optional/i)
    const a=f.run('dispatch','developer','low','Implement the threshold')
    assert.match(a.prompt,/positive integer/)
    assert.match(a.prompt,/valid inputs/i)
    assert.match(a.prompt,/Edit.*Write/)
    assert.match(a.prompt,/same checkout/i)
    assert.deepEqual(f.hook('route','Agent',a),{})
    f.stop('developer',{model:'claude-sonnet',effort:'low'})
    const follow=task=>f.run('dispatch','developer','low',task,'--to=developer1')
    assert.match(follow('Fix wrong result for the minimum valid input').message,/valid inputs/i)
    const review=f.run('verify','none')
    const r=f.run('dispatch','reviewer','standard','Review the change')
    assert.match(r.prompt,/valid inputs/i)
    assert.ok(review.candidate)
  })
  test(kind+' normalizes a bare PR fingerprint from the assigned agent only, while rejecting stale or incomplete claims',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
    const sha=f.git('rev-parse','HEAD').trim()
    Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'abcd1234',branch:'task',head:sha},
      evidence:[{status:'PASS',implementation:'guard',check:'Tests passed'},{status:'PASS',implementation:'edge',check:'Edge verified'}]})
    save(p,run)
    const input=f.run('pr-agent')
    const order=input.prompt.match(/^PR-ORDER .+$/m)[0]
    const bare=order.slice(9).replace('R1 R2','R2 R1')
    const answer=(last_assistant_message,extra={})=>f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message,...extra})
    const rejected=()=>assert.ok(f.call('pr-text','--agent').status)
    assert.ok(f.call('pr-text',bare).status)
    answer(bare,{effort:'high'})
    rejected()
    for(const bad of [bare+' prose',bare+' R3',bare.slice(0,-3),bare.replace('R2','R1'),'0'.repeat(16)+bare.slice(16),'Prefix '+bare,bare+'\nR3']){
      answer(bad)
      rejected()
    }
    answer(bare)
    const valid=f.run('pr-text','--agent')
    assert.equal(valid.normalizedPrefix,true)
    assert.equal(valid.via,'pr-assistant1')
    assert.ok(valid.body.indexOf('R2 |')<valid.body.indexOf('R1 |'))
    assert.equal(readFileSync(valid.bodyFile,'utf8'),valid.body)
    answer(order)
    assert.equal(f.run('pr-text','--agent').normalizedPrefix,undefined)
  })
}
test('review-pr keeps unsupported input suggestions separate and cannot publish PR text',t=>{
  const f=fixture(t,'build-feature')
  const extra={session_id:'standalone-review'}
  f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 17'})
  const plan=reviewPlan('1'.repeat(40),'2'.repeat(40),'standard','api','--criterion='+criterion)
  for(const r of plan.reviewers){
    assert.match(r.prompt,/valid inputs/i)
    assert.match(r.prompt,/read-only/)
  }
  assert.match(f.pre('ghp pr create --body unsafe',extra),/read-only/)
  assert.equal(f.hook('route','Agent',{subagent_type:'delivery:pr-assistant',model:'haiku',effort:'low',prompt:'Risk: low\nRead this guide first using Read: "'+plugin+'superpowers/pr.md"\nOrder'},extra).permissionDecision,'deny')
})
