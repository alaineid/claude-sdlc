import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fixture,plugin} from './delivery-fixture.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {reconcileObservation} from '../plugins/delivery/scripts/ci-watch.mjs'

const url='https://dev.azure.com/org/project/_git/repo/pullrequest/47'
function deployment(t,kind){
  const f=fixture(t,kind),p=project(f.cwd),id=f.start.id,gate='node --version'
  const read=()=>load(p,id)
  save(p,{...read(),scope:'pr'})
  f.run('acceptance','request','R1|live|Guard rejects edits on DEV')
  f.run('implement','Guard input',gate)
  f.write('guard.mjs','export const guard=true')
  const {candidate:{token}}=f.run('verify','none')
  const {checks}=f.run('final',token,'reviewer',gate)
  assert.equal(f.pre(gate,{agent_type:'delivery:tester',agent_id:'tester1'}),undefined)
  f.stop('tester',{last_assistant_message:'DELIVERY '+checks.checkId+' R1=LIVE G1=PASS SCOPE=PASS'})
  f.run('postcheck',kind,'deployment','R1','Check rejection on DEV after release')
  const pre=f.run('prepublish',token,'reviewer,tester','LIVE|guard|Verify after deployment')
  f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:pre.prPreparation.order})
  f.git('add','guard.mjs')
  f.git('commit','-qm','add guard')
  const head=f.git('rev-parse','HEAD').trim()
  const body='Human introduction\n'+f.run('pr-text','--agent').body+'\nHuman notes'
  assert.match(body,/PR checks: UNVERIFIED/)
  const facts={url,head,base:'main',status:'active',isDraft:false,body}
  const path=join(p.dir,'live.json')
  const write=patch=>writeFileSync(path,JSON.stringify({...facts,...patch}))
  write()
  const linked=f.run('link',url,'main',head,'--pr-facts='+path)
  assert.equal(linked.prSync.status,'verified')
  assert.equal(linked.phase,'ci-pending')
  assert.equal(linked.deploymentOnly,true)
  const sync=patch=>{write(patch);return f.run('pr-sync',path)}
  const projectResult=row=>f.run('ci-result',head,url,'main',row)
  const builtIn=status=>reconcileObservation(p,read(),{url,head,base:'main',status,suites:[
    {name:'Required build',status,reference:'run 44'}]})
  return {f,read,head,write,path,body,linked,sync,projectResult,builtIn}
}

for(const kind of ['build-feature','fix-bug']){
  for(const source of ['project','built-in','no required builds']){
    test(kind+' refreshes the open PR before merge with live acceptance outstanding via '+source,t=>{
      const {f,read,body,linked,sync,projectResult,builtIn}=deployment(t,kind)
      if(source==='project'){
        assert.match(linked.ciAdvice,/project watcher.*ci-result.*--required=.*pr-sync/)
        assert.equal(f.run('handoff').ciAdvice,linked.ciAdvice)
      }
      const none=source==='no required builds'
      const result=source==='built-in'?builtIn('PASS'):projectResult(none?
        '--no-required-builds=verified target policy list for this revision':'--required=Required build|PASS|run 44')
      assert.equal(result.phase,none?'deployment-pending':'ci-verified')
      assert.equal(result.next,'verify-pr-description')
      assert.match(result.prRefresh,/before .*merge/i)
      assert.match(result.prRefresh,/pr-sync/)
      assert.equal(read().publicationText.needsSync,true)
      assert.match(f.run('report').run.prDescription,/pending/)
      const resume=f.run('handoff')
      assert.equal(resume.next,result.next)
      assert.equal(resume.prRefresh,result.prRefresh)
      assert.equal(resume.ciAdvice,undefined)
      assert.equal(resume.ciReconcile,undefined)
      assert.equal(resume.postMerge.status,'PENDING')
      assert.equal(sync({body:body.replace('guard','human edit')}).status,'manual')
      const updated=sync()
      assert.equal(updated.status,'update')
      assert.match(updated.body,none?/PR checks: NOT_APPLICABLE/:/PR checks: PASS/)
      if(!none)assert.match(updated.body,/PASS \| Required build/)
      assert.doesNotMatch(updated.body,/UNVERIFIED|R1 \| PASS/)
      assert.match(updated.body,/R1 \| LIVE \| guard/)
      assert.match(updated.body,/PENDING \| deployment/)
      assert.ok(updated.body.startsWith('Human introduction') && updated.body.endsWith('Human notes'))
      assert.equal(readFileSync(updated.bodyFile,'utf8'),updated.body)
      const confirmed=sync({body:updated.body})
      assert.equal(confirmed.status,'verified')
      assert.equal(confirmed.next,'verify-merge-then-deployment')
      assert.equal(f.run('report').run.prDescription,'verified')
      assert.equal(f.run('handoff').prRefresh,undefined)
      assert.equal(read().publicationText.payload,undefined)
    })
  }
}

test('a pending observation leaves the checkpoint alone and failure cannot recommend a merge',t=>{
  const {read,builtIn}=deployment(t,'build-feature')
  const before=read()
  assert.equal(builtIn('PENDING').prRefresh,undefined)
  assert.deepEqual(read(),before)
  const failed=builtIn('FAIL')
  assert.equal(failed.next,'diagnose-failed-checks')
  assert.match(failed.prRefresh,/pr-sync/)
  assert.equal(read().publicationText.needsSync,true)
})

test('an externally completed PR cannot be edited or prompt for another description update',t=>{
  const {f,head,write,path,projectResult,sync,read}=deployment(t,'fix-bug')
  projectResult('--required=Required build|PASS|run 44')
  const update=sync({})
  assert.equal(update.status,'update')
  assert.ok(read().publicationText.payload)
  write({status:'completed'})
  assert.ok(f.call('pr-sync',path).status)
  f.run('sync','fix-bug',url,'main',head,'completed','a'.repeat(40),new Date().toISOString())
  assert.equal(read().publicationText.payload,undefined)
  assert.match(f.pre("az repos pr update --id 47 --description stale")??'',/merged before refresh/)
  write({status:'active'})
  assert.ok(f.call('pr-sync',path).status)
  assert.equal(f.run('handoff').prRefresh,undefined)
})

test('review-pr cannot make a built-in watcher record a result on a delivery run',t=>{
  const f=fixture(t,'fix-bug'),other={session_id:'review-pr-alone'}
  f.hook('approval','',{}, {...other,hook_event_name:'UserPromptSubmit',prompt:'/review-pr '+url})
  const watch='node "'+plugin+'scripts/ci-watch.mjs" fix-bug '+f.start.id+' '+url
  assert.match(f.pre(watch+" '--reconcile' run-fixture-1234 "+'a'.repeat(40),other),/read-only/)
})
