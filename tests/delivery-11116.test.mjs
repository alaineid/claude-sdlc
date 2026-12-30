import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const gate='node --test',task='Check grouping'
const url='https://dev.azure.com/org/project/_git/repo/pullrequest/47'
const routes=JSON.parse(readFileSync(join(plugin,'routes.json')))
function routed(f,a,extra){
  const role=a.subagent_type.slice('delivery:'.length)
  assert.equal(a.model+'/'+a.effort,routes[role].low)
  assert.deepEqual(f.hook('route','Agent',a,extra),{})
  assert.equal(f.hook('route','Agent',{...a,effort:'max'},extra).permissionDecision,'deny')
}
function publish(t,kind){
  const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
  const head=f.git('rev-parse','HEAD').trim()
  Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'abcd1234',branch:'task',head},
    evidence:[{status:'PASS',implementation:'guard',check:'Tests passed'}]})
  save(p,run)
  const order=f.run('pr-agent').prompt.match(/^PR-ORDER .+$/m)[0]
  f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:order})
  const formatted=f.run('pr-text','--agent')
  assert.equal(formatted.checkout.branch,'task')
  assert.equal(formatted.checkout.head,head)
  assert.equal(formatted.checkout.dirty,false)
  const path=join(p.dir,'snapshot.json')
  const facts={url,head,base:'main',status:'active',isDraft:false,body:formatted.body}
  const args=['link',url,'main',head,'--pr-facts='+path]
  const write=patch=>writeFileSync(path,JSON.stringify({...facts,...patch}))
  return {f,path,args,facts,write,read:()=>load(p,run.id)}
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' prepares the same independent reviewer routes together and includes exactly one final tester footer',t=>{
    const f=fixture(t,kind,{slash:true,tier:'simple',criterion:'Group supplied records.'})
    const group=['dispatch','reviewers','low',task]
    assert.ok(f.call(...group).status)
    f.run('implement','Group records',gate)
    const developer=f.run('dispatch','developer','low',task,'--gate='+gate)
    assert.match(developer.prompt,/Read known paths directly/)
    assert.ok(developer.prompt.length<1550)
    f.stop('developer',{model:'claude-sonnet',effort:'low'})
    const {candidate}=f.run('verify','security,ui')
    const {reviewers,reviewLaunch}=f.run(...group)
    assert.match(reviewLaunch,/one turn/)
    const roles=['reviewer','security-reviewer','ui-reviewer']
    assert.deepEqual(reviewers,roles.map(role=>f.run('dispatch',role,'low',task)))
    for(const a of reviewers)routed(f,a)
    assert.ok(f.call(...group,'--to=old').status)
    assert.ok(f.call(...group,'--browser').status)
    f.run('coverage',candidate.token,'R1|test|group.test.js empty and populated groups')
    const final=f.run('final',candidate.token,roles.join(','),gate)
    const tester=f.run('dispatch','tester','low',task,'--gate='+gate)
    assert.equal(tester.prompt.split(final.checks.footer).length,2)
    assert.equal(tester.prompt.split('G1 launch:').length,2)
    routed(f,tester)
  })
  test(kind+' excludes reused roles and rejects held candidates in batch preparation',t=>{
    const f=fixture(t,kind,{tier:'simple'}),p=project(f.cwd)
    f.run('implement','Check guard',gate)
    f.run('verify','security,ui')
    const run=load(p,f.start.id)
    run.verification.reviewNow=['security-reviewer']
    save(p,run)
    const group=['dispatch','reviewers','low',task]
    assert.deepEqual(f.run(...group).reviewers.map(a=>a.subagent_type),['delivery:security-reviewer'])
    run.verification.hold={reason:'blocker'}
    save(p,run)
    assert.match(f.call(...group).stderr,/hold/)
  })
  test(kind+' checks fresh PR identity and draft state before persisting a combined link',t=>{
    const {f,args,write,read,facts}=publish(t,kind)
    for(const invalid of [{url:url+'8'},{base:'other'},{head:'9'.repeat(40)},{isDraft:true},{isDraft:undefined},
        {status:'closed'},{status:'merged'},{status:undefined},{body:null}]){
      write(invalid)
      assert.ok(f.call(...args).status)
      assert.equal(read().pr,undefined)
      assert.equal(read().publicationText.confirmed,undefined)
      assert.ok(read().publicationText.payload)
    }
    write({body:'Private note outside the block\n'+facts.body})
    const result=f.run(...args)
    assert.equal(result.prSync.status,'verified')
    assert.ok(read().publicationText.confirmed)
    assert.equal(read().publicationText.payload,undefined)
    assert.doesNotMatch(JSON.stringify(read()),/Private note outside/)
    assert.deepEqual(result.agentTiming,[{role:'pr-assistant',model:'haiku',effort:'low'}])
    assert.ok(f.call(...args).status)
  })
  test(kind+' preserves manual edits and permits independent verification after reconciliation',t=>{
    const {f,args,write,read,path,facts}=publish(t,kind)
    write({body:facts.body.replace('<!-- /delivery:verification -->','human change\n<!-- /delivery:verification -->')})
    assert.equal(f.run(...args).prSync.status,'manual')
    assert.equal(read().publicationText.confirmed,undefined)
    assert.equal(read().pr.url,url)
    write({})
    assert.equal(f.run('pr-sync',path).status,'verified')
  })
}

test('standalone reviewers share launch and reporting guidance without local publications or test work',t=>{
  const f=fixture(t,'fix-bug'),extra={session_id:session+'-pr'}
  f.hook('approval','',{}, {...extra,prompt:'/review-pr 17',hook_event_name:'UserPromptSubmit'})
  const before=f.git('status','--porcelain','-uall')
  const result=reviewPlan('1'.repeat(40),'2'.repeat(40),'low','security,ui','--criterion=Group records')
  assert.match(result.reviewLaunch,/one turn.*location, impact, correction and regression check/)
  assert.equal(result.reviewers.length,3)
  for(const a of result.reviewers){
    routed(f,a,extra)
    assert.match(a.prompt,/Standalone read-only PR/)
    assert.match(a.prompt,/Group records/)
    assert.doesNotMatch(a.prompt,/pr-sync|schedule\.mjs|Read scope:/)
  }
  assert.equal(f.git('status','--porcelain','-uall'),before)
})
