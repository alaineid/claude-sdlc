import test from 'node:test'
import {sourceFile,sourceRead} from './source-fixture.mjs'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const ticket='https://dev.azure.com/example/Project/_workitems/edit/42'
const pr='https://dev.azure.com/example/Project/_git/repo/pullrequest/61'
const gate='node --version'
const approval='reviewer,tester'
const local='PASS|portal|local regression passed'
const live='LIVE|portal|verify after DEV deployment'
const verified='PASS|portal|DEV request cancelled as expected'

function fixture(t,kind,scope='default'){
  const cwd=mkdtempSync(join(tmpdir(),'delivery deployment '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:tmpdir()}}
  const git=(...args)=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
    '-c','core.hooksPath=/dev/null',...args],opts).trim()
  git('init','-q','-b','topic')
  git('commit','-qm','base','--allow-empty')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const out=call(...args)
    assert.equal(out.status,0,args[0]+' '+out.stderr)
    return JSON.parse(out.stdout)
  }
  const reject=(...args)=>assert.notEqual(call(...args).status,0,args[0]+' should remain blocked')
  let session='initial-session'
  const hook=(name,event)=>{
    const input=JSON.stringify({cwd,session_id:session,agent_id:'tester-id',agent_type:'delivery:tester',...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  const tracked=scope!=='local'
  const {id,testPolicy}=run('start',kind,session,'simple',scope,'none',...(tracked?['--ticket='+ticket]:[]),
    'Allow cancellation','cancellation works','verify after deployment')
  assert.equal(testPolicy.mode,'local')
  const path=tracked && sourceFile(ticket)
  if(tracked){
    run('source',id,ticket,path)
    run('ticket',id,ticket,'InProgress')
  }
  run('acceptance',id,tracked?ticket:'request','R1|check|Can cancel','R2|live|Check DEV after release')
  run('implement',id,'local verification',gate)
  writeFileSync(join(cwd,'portal'),'updated')
  const {candidate:{token}}=run('verify',id,'none')
  const {checks:{checkId}}=run('final',id,token,'reviewer',gate)
  const launch=(command=gate)=>hook('preflight',{hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command}})
  assert.equal(launch(),undefined)
  const tester=(key,status='LIVE',observation='',tail='G1=PASS SCOPE=PASS')=>{
    if(tracked)hook('tester-source',sourceRead(ticket,path))
    hook('usage',{hook_event_name:'SubagentStop',last_assistant_message:observation+'DELIVERY '+key+' R1=PASS R2='+status+' '+tail})
  }
  const plan=(row='R2')=>run('postcheck',id,kind,'deployment',row,'Check cancellation on DEV after release').item
  const publish=['prepublish',id,token,approval,local,live]
  const resume=()=>run('resume',kind,session+='-next',id)
  const approve=prompt=>hook('approval',{hook_event_name:'UserPromptSubmit',agent_id:undefined,agent_type:undefined,prompt})
  return {id,run,reject,git,plan,publish,token,checkId,launch,tester,resume,approve}
}

for(const kind of ['build-feature','fix-bug'])test(kind+' retains local passes through deployment, merge and fresh independent acceptance',t=>{
  const {id,run,reject,git,plan,publish,token,checkId,launch,tester,resume}=fixture(t,kind)
  tester(checkId)
  const initial=resume()
  assert.equal(initial.preserved,true)
  assert.deepEqual(initial.checks.sources.missing,[ticket])
  tester(initial.checks.checkId)
  assert.deepEqual(initial.checks.rows.map(r=>r.status),['PASS','LIVE'])
  assert.deepEqual(initial.checks.gates,[{id:'G1',attempts:1,status:'PASS'}])
  assert.equal(launch()?.permissionDecision,'deny')
  reject('retry',id,token,'G1','unnecessary repeat')
  reject('finish',id,token,approval,local,verified)
  reject(...publish)
  const deployment=run('handoff',id).deploymentPlan
  assert.deepEqual(deployment.rows.map(r=>r.id),['R2'])
  assert.match(deployment.rows[0].command,/'postcheck'.*'deploy-R2' 'R2'.*'--session=/)
  const {attempt}=plan()
  assert.equal(run('handoff',id).deploymentPlan,undefined)
  reject('prepublish',id,token,approval,local,verified)
  assert.equal(run(...publish).phase,'ready-to-publish')
  git('add','portal')
  git('commit','-qm','implement cancellation')
  const head=git('rev-parse','HEAD')
  reject('link',id,pr,'main','f'.repeat(40))
  const linked=run('link',id,pr,'main',head)
  assert.equal(linked.phase,'ci-pending')
  assert.equal(linked.results.ci.status,'UNVERIFIED')
  assert.match(linked.ciReconcile,/--reconcile/)
  reject('ci-result',id,head,pr,'main','made-up|PASS|run 1')
  reject('ci-result',id,head,pr,'main','--no-required-builds=')
  const checked=run('ci-result',id,head,pr,'main','--no-required-builds=verified branch policy list at this revision')
  assert.equal(checked.phase,'deployment-pending')
  assert.equal(checked.results.ci.status,'NOT_APPLICABLE')
  assert.equal(linked.deploymentOnly,true)
  assert.equal(launch('git status --short'),undefined)
  assert.equal(launch('az repos pr show --id 61 --org https://dev.azure.com/example'),undefined)
  for(const command of [gate,'az repos pr show --id 62 --org https://dev.azure.com/example',
    'az pipelines runs show --id 81 --org https://dev.azure.com/example --project Project'])
    assert.equal(launch(command)?.permissionDecision,'deny')
  assert.equal(linked.postMerge.status,'PENDING')
  const waiting=resume()
  assert.equal(waiting.run.phase,'deployment-pending')
  assert.equal(waiting.progress.stage,'waiting-environment')
  assert.equal(waiting.run.testPolicy.mode,'local')
  assert.deepEqual(waiting.run.ci.suites,[])
  assert.deepEqual(waiting.run.ci.results.builds,[])
  reject('ci-result',id,head,pr,'main','made-up|PASS|run 1')
  const finish=['finish',id,head,approval,local,verified]
  const merge='a'.repeat(40)
  const release=['sync',id,kind,pr,'main',head,'completed',merge,new Date().toISOString(),'--release']
  const result=['postresult',id,kind,attempt,head,merge,'PASS','DEV run 81','Request cancelled']
  const observation='LIVE R2|DEV run 81|Request cancelled\n'
  const before=run('handoff',id).checks
  tester(before.checkId,'PASS',observation)
  reject(...finish)
  reject(...result)
  assert.deepEqual(run(...release).tickets,[])
  reject(...finish)
  reject(...result.map(s=>s===merge?'b'.repeat(40):s))
  run(...result)
  const after=run('handoff',id).checks
  assert.notEqual(after.checkId,before.checkId)
  assert.ok(after.retained?.includes('G1'))
  assert.equal(after.gates[0].attempts,1)
  assert.deepEqual(run(...release).tickets,[])
  reject(...finish)
  tester(before.checkId,'PASS',observation)
  reject(...finish)
  tester(after.checkId,'PASS')
  reject(...finish)
  tester(after.checkId,'PASS',observation)
  assert.equal(run(...finish).phase,'complete')
  assert.deepEqual(run(...release).tickets,[ticket])
  assert.equal(run('report',id).checks.gates[0].attempts,1)
})

test('approved deferral rotates the verdict without losing any passing launches',t=>{
  const {id,run,token,reject,checkId,tester,approve}=fixture(t,'fix-bug')
  tester(checkId)
  const {approval:reply}=run('defer',id,'R2','await DEV release')
  const finish=['finish',id,token,approval,local,'DEFERRED|portal|await DEV release']
  reject('retry',id,token,'G1','already passed')
  reject(...finish)
  approve(reply)
  const {checks}=run('handoff',id)
  assert.deepEqual(checks.retained,['G1'])
  assert.equal(checks.previousVerdict.id,checkId)
  reject('retry',id,token,'G1','still passed')
  reject(...finish)
  tester(checks.checkId,'DEFERRED')
  assert.equal(run(...finish).phase,'complete')
  assert.equal(run('report',id).checks.gates[0].attempts,1)
})

test('reopening a deployment handoff allows approved deferral and preserves its mapped follow-up',t=>{
  const {id,run,token,reject,checkId,tester,approve,launch,plan,publish,git}=fixture(t,'fix-bug')
  plan()
  tester(checkId)
  run(...publish)
  git('add','portal')
  git('commit','-qm','reviewed fix')
  const head=git('rev-parse','HEAD')
  run('link',id,pr,'main',head)
  run('reopen',id,'reconsider scope on the PR')
  const {approval:reply}=run('defer',id,'R2','await DEV release')
  approve(reply)
  const candidate=run('verify',id,'none').candidate
  assert.notEqual(token,candidate.token)
  const {checks}=run('final',id,candidate.token,'reviewer',gate)
  assert.equal(launch(),undefined)
  tester(checks.checkId,'DEFERRED')
  const deferred=['prepublish',id,candidate.token,approval,local,'DEFERRED|portal|await DEV release']
  assert.equal(run(...deferred).phase,'ready-to-publish')
  reject('link',id,pr+'1','main',head)
  assert.equal(run('link',id,pr,'main',head).postMerge.status,'PENDING')
})

test('deployment cannot weaken scope, tester evidence or a user push condition',t=>{
  const {id,run,reject,plan,publish,checkId,tester}=fixture(t,'fix-bug')
  plan('R1')
  tester(checkId)
  reject(...publish)
  run('postcheck',id,'fix-bug','actual','R2','Confirm cancellation on DEV')
  for(const status of ['CI','CI+LIVE','BLOCKED']){
    tester(checkId,status)
    reject(...publish.slice(0,-1),live.replace('LIVE',status))
  }
  for(const tail of ['G1=PASS','G1=LIVE SCOPE=PASS','G1=PASS SCOPE=BLOCKED','G1=PASS G1=PASS SCOPE=PASS']){
    tester(checkId,'LIVE','',tail)
    reject(...publish)
  }
  tester(checkId)
  run('push-hold',id,'R2')
  reject(...publish)
})

test('explicit local scope cannot publish or convert a deployment dependency to PASS',t=>{
  const {id,token,checkId,tester,reject,publish}=fixture(t,'build-feature','local')
  tester(checkId)
  reject('postcheck',id,'build-feature','deploy','R2','DEV check')
  reject(...publish)
  reject('finish',id,token,approval,local,verified)
})

test('pre-deployment evidence cannot satisfy a scheduled live check or an unplanned replacement',t=>{
  const {id,run,token,checkId,tester,reject,plan,publish}=fixture(t,'build-feature')
  plan()
  tester(checkId,'PASS','LIVE R2|DEV earlier release|Request cancelled\n')
  reject('finish',id,token,approval,local,verified)
  reject(...publish.slice(0,-1),verified)
  tester(checkId,'LIVE')
  assert.equal(run(...publish).phase,'ready-to-publish')
})

test('the coordinator and tester share the same local deployment instructions',()=>{
  for(const kind of ['fix-bug','build-feature']){
    const doc=readFileSync(root+'skills/'+kind+'/SKILL.md','utf8')
    assert.match(doc,/deploymentOnly/)
    assert.match(doc,/LIVE.*postcheck/)
  }
  assert.match(readFileSync(root+'agents/tester.md','utf8'),/local test policy/)
  assert.match(readFileSync(root+'workflow.md','utf8'),/deploymentOnly/)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' reconciles discovered required builds without releasing deployment or rerunning tests',async t=>{
  const {id,run,token,reject,checkId,tester,launch,plan,publish,git}=fixture(t,kind)
  plan()
  tester(checkId)
  run(...publish)
  git('add','portal')
  git('commit','-qm','reviewed change')
  const head=git('rev-parse','HEAD')
  const linked=run('link',id,pr,'main',head)
  assert.equal(linked.phase,'ci-pending')
  assert.equal(linked.postMerge.status,'PENDING')
  const summary=run('report',id)
  assert.equal(summary.results.ci.status,'UNVERIFIED')
  const {observeCI,reconcileObservation}=await import('../plugins/delivery/scripts/ci-watch.mjs')
  const {project,load}=await import('../plugins/delivery/scripts/store.mjs')
  const p=project(summary.run.root)
  const remote='git@ssh.dev.azure.com:v3/example/Project/repo'
  const merge='b'.repeat(40)
  const fetch=(_,args)=>{
    if(args[2]==='policy')return [{configuration:{isBlocking:true,settings:{buildDefinitionId:3}},context:{buildId:71},status:'approved'}]
    if(args[0]==='pipelines')return {id:71,definition:{id:3,name:'Mandatory'},repository:{name:'repo'},project:{name:'Project'},
        reason:'pullRequest',sourceBranch:'refs/pull/61/merge',sourceVersion:merge,status:'completed',result:'succeeded'}
    return {pullRequestId:61,repository:{name:'repo',project:{name:'Project'}},status:'active',isDraft:false,mergeStatus:'succeeded',
      targetRefName:'refs/heads/main',lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:merge}}
  }
  const observed=observeCI(summary.run,kind,pr,remote,fetch)
  assert.equal(observed.status,'PASS')
  const initial=load(p,id)
  assert.throws(()=>reconcileObservation(p,initial,{...observed,head:'c'.repeat(40)}))
  assert.equal(run('handoff',id).ciReconcile,linked.ciReconcile)
  const none=observeCI(summary.run,kind,pr,remote,(cmd,args)=>args[2]==='policy'?[]:fetch(cmd,args))
  assert.ok(none.policyLookup)
  assert.equal(reconcileObservation(p,initial,none).phase,'ci-pending')
  const done=reconcileObservation(p,initial,observed)
  assert.equal(done.phase,'ci-verified')
  assert.equal(done.next,'verify-merge-then-deployment')
  assert.throws(()=>reconcileObservation(p,initial,observed))
  const current=run('report',id)
  assert.equal(current.results.ci.status,'PASS')
  assert.equal(current.results.ci.required[0].name,'Mandatory')
  assert.equal(current.postMerge.status,'PENDING')
  assert.equal(current.checks.gates[0].attempts,1)
  assert.equal(launch()?.permissionDecision,'deny')
  reject('finish',id,head,approval,local,verified)
  reject('ci-result',id,head,pr,'main','--no-required-builds=skip evidence')
})

for(const kind of ['build-feature','fix-bug'])test(kind+' uses the literal reconcile command on an older empty CI result and keeps a failure blocking',t=>{
  const {id,run,reject,checkId,tester,plan,publish,git}=fixture(t,kind)
  plan()
  tester(checkId)
  run(...publish)
  git('add','portal')
  git('commit','-qm','reviewed change')
  const head=git('rev-parse','HEAD')
  const linked=run('link',id,pr,'main',head)
  const cwd=run('report',id).run.root
  const data=join(cwd,'.git/delivery-v1')
  const file=join(data,id+'.json')
  const legacy=JSON.parse(readFileSync(file,'utf8'))
  legacy.phase='ci-verified'
  legacy.ci.results={head,builds:[],deploymentOnly:true}
  writeFileSync(file,JSON.stringify(legacy))
  const current=run('handoff',id)
  assert.equal(current.run.phase,'ci-pending')
  assert.equal(current.ciReconcile,linked.ciReconcile)
  git('remote','add','origin','git@ssh.dev.azure.com:v3/example/Project/repo')
  const merge='b'.repeat(40)
  const item={pullRequestId:61,repository:{name:'repo',project:{name:'Project'}},status:'active',isDraft:false,mergeStatus:'succeeded',
    targetRefName:'refs/heads/main',lastMergeSourceCommit:{commitId:head},lastMergeCommit:{commitId:merge}}
  const policies=[{configuration:{isBlocking:true,settings:{buildDefinitionId:3}},context:{buildId:72},status:'rejected'}]
  const build={id:72,definition:{id:3,name:'Required build'},repository:{name:'repo'},project:{name:'Project'},
    reason:'pullRequest',sourceBranch:'refs/pull/61/merge',sourceVersion:merge,status:'completed',result:'failed'}
  const reads={'repos pr show':item,'repos pr policy':policies,'pipelines build show':build}
  writeFileSync(join(data,'az'),['#!/usr/bin/env node','const reads='+JSON.stringify(reads),
    'const value=reads[process.argv.slice(2,5).join(" ")]','if(!value)process.exit(1)','console.log(JSON.stringify(value))'].join('\n'),{mode:0o700})
  const observe=command=>spawnSync('/bin/sh',['-c',command],{cwd,encoding:'utf8',timeout:8000,
    env:{PATH:data+':'+process.env.PATH,HOME:cwd,GIT_TERMINAL_PROMPT:'0'}})
  assert.equal(observe(linked.ciReconcile.replace('initial-session','other-session')).status,1)
  const result=observe(linked.ciReconcile)
  assert.equal(result.status,0,result.stderr)
  assert.equal(JSON.parse(result.stdout).phase,'ci-failed')
  const report=run('report',id)
  assert.equal(report.results.ci.status,'FAIL')
  assert.equal(report.postMerge.status,'PENDING')
  assert.equal(report.checks.gates[0].attempts,1)
  reject('finish',id,head,approval,local,verified)
  reject('ci-result',id,head,pr,'main','--no-required-builds=unverified policy')
})
