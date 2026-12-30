import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fixture,plugin} from './delivery-fixture.mjs'
import {hash,project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {inspectBody,section} from '../plugins/delivery/scripts/pr-state.mjs'

const url='https://dev.azure.com/org/project/_git/repo/pullrequest/47'
const gate='node --version'
function publish(t,kind){
  const f=fixture(t,kind),p=project(f.cwd),id=f.start.id
  const read=()=>load(p,id)
  save(p,{...read(),scope:'pr'})
  f.run('policy','ci-only','Project policy','Required build')
  f.run('implement','Guard input',gate)
  f.write('guard.mjs','export const guard=true')
  const {candidate:{token}}=f.run('verify','none')
  const final=f.run('final',token,'reviewer',gate)
  const tester=(step,status)=>f.stop('tester',{last_assistant_message:
    'DELIVERY '+step.checks.checkId+' R1='+status+' G1=PASS SCOPE=PASS'})
  assert.equal(f.pre(gate,{agent_type:'delivery:tester',agent_id:'tester1'}),undefined)
  tester(final,'CI')
  const pre=f.run('prepublish',token,'reviewer,tester','CI|guard|Waiting for build')
  f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:pre.prPreparation.order})
  f.git('add','guard.mjs')
  f.git('commit','-qm','add guard')
  const head=f.git('rev-parse','HEAD').trim()
  const path=join(p.dir,'live.json')
  const body=f.run('pr-text','--agent').body
  assert.match(body,/PR checks: PENDING/)
  const facts={url,head,base:'main',status:'active',isDraft:false,body}
  const write=patch=>writeFileSync(path,JSON.stringify({...facts,...patch}))
  write({})
  assert.equal(f.run('link',url,'main',head,'--pr-facts='+path).prSync.status,'verified')
  const ci=(status='PASS')=>f.run('ci-result',head,url,'main','Required build|'+status+'|run 44')
  const finish=(step,check='Build 44 succeeded')=>{
    tester(step,'PASS')
    return f.run('finish',head,'reviewer,tester','PASS|guard|'+check)
  }
  const sync=patch=>{write(patch);return f.run('pr-sync',path)}
  return {f,read,path,write,body,head,ci,finish,sync}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' refreshes a linked pending PR after CI and final tester acceptance without dispatching again',t=>{
    const {f,read,path,write,body,head,ci,finish,sync}=publish(t,kind)
    const signed=finish(ci())
    const intro='Human intro\r\n',after='\nHuman notes $& and $\'\n'
    const live=intro+body.replaceAll('\n','\r\n')+after
    const result=sync({body:live})
    assert.equal(result.status,'update')
    assert.match(signed.prRefresh,/pr-sync/)
    assert.equal(signed.prPreparation,undefined)
    assert.equal(read().publicationText.confirmed,undefined)
    assert.equal(result.before,hash(live))
    assert.ok(result.body.startsWith(intro) && result.body.endsWith(after))
    assert.equal(inspectBody(result.body,head).status,'current')
    assert.match(result.body,/PASS \| guard \| Build 44 succeeded/)
    assert.match(result.body,/PR checks: PASS/)
    assert.match(result.body,/PASS \| Required build/)
    assert.doesNotMatch(result.body,/PENDING|Waiting for build/)
    assert.equal(readFileSync(result.bodyFile,'utf8'),result.body)
    assert.equal(sync({body:live}).bodyFile,result.bodyFile)
    assert.match(f.run('report').run.prDescription,/pending/)
    assert.ok(f.call('pr-agent').status)
    assert.ok(f.call('pr-text','--agent').status)
    const edit='az repos pr update --id 47 --description "$(cat \''+result.bodyFile+'\')"'
    assert.equal(f.pre(edit),undefined)
    assert.equal(sync({body:result.body}).status,'verified')
    assert.equal(f.run('report').run.prDescription,'verified')
    assert.match(f.pre(edit),/bodyFile/)
    assert.equal(read().publicationText.payload,undefined)
    assert.equal(JSON.stringify(read()).includes('Human intro'),false)
    assert.equal(sync({body:live}).status,'manual')
    for(const patch of [{url:url+'9'},{base:'other'},{head:'f'.repeat(40)},{status:'completed'},{isDraft:true},{status:undefined},{isDraft:undefined}]){
      write({...patch,body:result.body})
      assert.ok(f.call('pr-sync',path).status,JSON.stringify(patch))
    }
  })
}
test('review-pr cannot refresh a linked delivery checkpoint or apply a prepared update',t=>{
  const f=fixture(t,'fix-bug'),other={session_id:'review-pr-alone'}
  f.hook('approval','',{}, {...other,hook_event_name:'UserPromptSubmit',prompt:'/review-pr '+url})
  assert.match(f.pre('node "'+plugin+'scripts/run.mjs" pr-sync '+f.start.id+' /tmp/live.json',other),/read-only/)
  assert.match(f.pre('az repos pr update --id 47 --description example',other),/read-only/)
  assert.equal(f.pre('az repos pr show --id 47',other),undefined)
})

test('build verdicts do not promote unsigned rows, and only confirmed blocks can be refreshed',t=>{
  const {f,read,path,write,body,head,ci,finish,sync}=publish(t,'build-feature')
  ci('FAIL')
  const failed=sync({})
  assert.match(failed.body,/PR checks: FAIL/)
  assert.match(failed.body,/R1 \| CI \| guard/)
  assert.equal(sync({body:failed.body}).status,'verified')
  const green=ci()
  assert.match(green.prRefresh,/After tester signoff/)
  assert.match(f.run('report').run.prDescription,/pending/)
  const early=sync({body:failed.body})
  assert.match(early.body,/PR checks: PASS/)
  assert.match(early.body,/R1 \| CI \| guard/)
  assert.equal(sync({body:early.body}).status,'verified')
  assert.equal(finish(green).next,'verify-pr-description')
  const readback=inspectBody(early.body,head).block
  for(const old of [body,'No section',early.body+early.body,early.body.replace('guard','edit'),
    section('Handwritten',head),section('Older facts','f'.repeat(40)),'x'.repeat(4000)+readback]){
    const result=sync({body:old})
    assert.equal(result.status,'manual')
    assert.equal(result.bodyFile,undefined)
    assert.equal(read().publicationText.payload,undefined)
  }
  assert.equal(sync({body:early.body}).status,'update')
  const p=project(f.cwd),snapshot=read()
  write({body:early.body})
  for(const change of [r=>r.ci.results.head='f'.repeat(40),r=>r.ci.results.builds[0].status='PENDING',
    r=>r.ci.local.token='old',r=>r.ci.suites.push('More checks'),r=>r.evidence[0].check='Fixes #1',
    r=>r.publicationText.token='old',r=>r.mergedAt=new Date().toISOString()]){
    const stale=structuredClone(snapshot)
    change(stale)
    save(p,stale)
    assert.ok(f.call('pr-sync',path).status)
  }
  save(p,snapshot)
  f.write('guard.mjs','different')
  assert.ok(f.call('pr-sync',path).status)
})
