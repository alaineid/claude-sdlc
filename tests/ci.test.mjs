import test from 'node:test'
import {sourceFile,sourceRead} from './source-fixture.mjs'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const url='https://dev.azure.com/example/Project/_git/project/pullrequest/47'
const gate='node --version'
const approved='reviewer,tester'
const pending=['CI+LIVE|api|pipeline and authorized environment','PASS|ui|build clean']
const finalRows=['PASS|api|pipeline 44 and live case passed','PASS|ui|build clean']
const source='https://dev.azure.com/example/Project/_workitems/edit/2073'
function fixture(t,kind='build-feature',scope='default',mode='ci-only',tracked=false,domains='none'){
  let sid='test-session'
  const cwd=mkdtempSync(join(tmpdir(),'delivery ci '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],opts).trim()
  git('init','-q','-b','topic')
  const write=(file,data)=>writeFileSync(join(cwd,file),data)
  if(mode==='ci-only')write('CLAUDE.md','## Tests run in CI, not locally\nNever run test suites locally.\n')
  else if(mode==='hybrid')write('AGENTS.md','Run unit tests locally and integration in CI.')
  write('api','before')
  if(domains!=='none'){
    mkdirSync(join(cwd,'tests'))
    write('tests/test_api.py','assert count == 1\n')
  }
  git('add','.')
  git('commit','-qm','base')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const {id,testPolicy}=run('start',kind,sid,'standard',scope,domains,...(tracked?['--ticket='+source]:[]),'outcome','records','clean build')
  assert.equal(testPolicy.mode,mode)
  const path=tracked && sourceFile(source)
  if(path)run('source',id,source,path)
  const hook=(name,event)=>{
    const input=JSON.stringify({cwd,session_id:sid,...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input})
    return out && JSON.parse(out).hookSpecificOutput.permissionDecisionReason
  }
  const bash=(command,role)=>hook('preflight',{tool_name:'Bash',agent_type:role,agent_id:role?'worker':undefined,tool_input:{command}})
  const tester=(checkId,r1,scope='PASS',g='PASS',context='')=>{
    const agent={agent_id:'worker',agent_type:'delivery:tester'}
    if(path)hook('tester-source',{...agent,...sourceRead(source,path)})
    hook('usage',{...agent,hook_event_name:'SubagentStop',
      last_assistant_message:context+'DELIVERY '+checkId+' R1='+r1+' R2=PASS G1='+g+' SCOPE='+scope})
  }
  const register=()=>run('policy',id,mode,'trusted project instructions','project-build')
  const prepare=()=>{
    run('implement',id,'two outcomes',gate)
    write('api','changed')
    return release()
  }
  function release(){
    const {candidate:{token}}=run('verify',id,'none')
    const fin=run('final',id,token,'reviewer',gate)
    assert.equal(bash(gate,'delivery:tester'),'')
    return {token,checkId:fin.checks.checkId}
  }
  const commit=()=>{
    assert.equal(bash('git add api'),'')
    git('add','api')
    assert.equal(bash('git commit -m changes'),'')
    git('commit','-qm','changes')
    assert.equal(bash('git push origin topic'),'')
    return git('rev-parse','HEAD')
  }
  const resume=()=>run('resume',kind,sid+='-new',id)
  return {cwd,write,git,run,call,id,bash,tester,register,prepare,release,commit,resume,hook}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' separates local evidence, PR policy and final acceptance on one head',t=>{
    const {run,call,id,bash,register,prepare,commit,resume,tester}=fixture(t,kind)
    assert.match(call('implement',id,'skip policy').stderr,/policy/)
    register()
    for(const cmd of ['python3 -B -m unittest tests','dotnet test X.sln','npm --prefix app run test:ci','python3 -m pytest tests','terraform -chdir=infra test','node --test file']){
      assert.match(bash(cmd),/CI-only/)
      assert.match(bash(cmd,'delivery:developer'),/CI-only/)
    }
    assert.match(call('implement',id,'local tests','npm test').stderr,/CI-only/)
    assert.equal(bash('npm --prefix app run build'),'')
    const {token,checkId}=prepare()
    const publish=['prepublish',id,token,approved,...pending]
    assert.match(bash('git add api'),/prepublish/)
    for(const [r,s,g] of [['PARTIAL'],['FAIL'],['SKIP'],['CI+LIVE','PARTIAL'],['CI+LIVE','PASS','FAIL']]){
      tester(checkId,r,s,g)
      assert.notEqual(call(...publish).status,0)
    }
    tester(checkId,'CI+LIVE')
    assert.notEqual(call('finish',id,token,approved,...finalRows).status,0)
    assert.notEqual(call('prepublish',id,token,approved,...finalRows).status,0)
    assert.notEqual(call('prepublish',id,token,'reviewer',...pending).status,0)
    const pre=run(...publish)
    assert.equal(pre.phase,'ready-to-publish')
    assert.equal(pre.agents,undefined)
    assert.equal(pre.prPreparation.model,'haiku')
    assert.equal(pre.prPreparation.effort,'low')
    assert.ok(pre.prPreparation.prompt.includes(token))
    const rendered=run('pr-text',id,pre.prPreparation.order)
    assert.equal(rendered.candidate,token)
    assert.match(rendered.body,/CI\+LIVE.*api.*pipeline and authorized environment/)
    assert.match(rendered.body,/PENDING.*project-build/)
    assert.ok(call('pr-text',id,pre.prPreparation.order,'extra claim').status)
    assert.match(pre.publicationAdvice,/core.fsmonitor=false.*az repos pr create --draft false/)
    assert.ok(run('report',id).agents.length)
    assert.match(bash('git add api','delivery:developer'),/coordinator/)
    assert.match(bash('git commit -m early'),/Stage/)
    assert.match(bash('git push origin topic'),/paused/)
    const head=commit()
    run('link',id,url,'main',head)
    assert.equal(resume().run.phase,'ci-pending')
    assert.equal(run('stage',id,'waiting-environment').progress.stage,'waiting-environment')
    assert.equal(run('stage',id,'return').progress.stage,'waiting-ci')
    assert.notEqual(call('stage',id,'complete').status,0)
    assert.notEqual(call('sync',id,kind).status,0)
    assert.notEqual(call('finish',id,head,approved,...finalRows).status,0)
    const green='project-build|PASS|build 44'
    for(const bad of [['a'.repeat(40),url,'main',green],[head,url+'1','main',green],[head,url,'other',green],
      [head,url,'main','other|PASS|build 44'],[head,url,'main','project-build|PASS|']])
      assert.notEqual(call('ci-result',id,...bad).status,0)
    const status=r=>run('ci-result',id,head,url,'main','project-build|'+r+'|build 44')
    assert.equal(status('PENDING').phase,'ci-pending')
    const after=status('PASS')
    assert.equal(after.phase,'ci-verified')
    assert.notEqual(after.checks.checkId,checkId)
    assert.notEqual(call('finish',id,head,approved,...finalRows).status,0)
    tester(after.checks.checkId,'PARTIAL')
    assert.match(call('finish',id,head,approved,...finalRows).stderr,/PARTIAL/)
    assert.equal(run('stage',id,'waiting-user').progress.stage,'waiting-user')
    assert.equal(run('stage',id,'return').progress.stage,'review')
    assert.notEqual(call('stage',id,'implementation').status,0)
    tester(after.checks.checkId,'PASS')
    assert.match(call('finish',id,head,approved,...finalRows).stderr,/live evidence required for R1/)
    tester(after.checks.checkId,'PASS','PASS','PASS','LIVE R1|DEV run 4|one record written\n')
    assert.equal(run('finish',id,head,approved,...finalRows).phase,'complete')
    assert.equal(run('sync',id,kind).pr.head,head)
  })
}

test('v1.8 resumption preserves the exact reviewed candidate and all local reservations without upgrading partial rows',t=>{
  const {run,call,id,register,prepare,resume,tester,bash,cwd}=fixture(t)
  const file=join(cwd,'.git','delivery-v1',id+'.json')
  const old=JSON.parse(readFileSync(file))
  old.workflowVersion=5
  delete old.testPolicy
  writeFileSync(file,JSON.stringify(old))
  const {token,checkId}=prepare()
  tester(checkId,'PARTIAL','PARTIAL')
  const prior=resume()
  assert.equal(prior.preserved,true)
  assert.equal(prior.run.manifest,undefined)
  assert.equal(prior.agents,undefined)
  assert.ok(JSON.parse(readFileSync(file)).manifest)
  assert.equal(prior.run.testPolicy.mode,'ci-only')
  assert.equal(prior.run.candidate.token,token)
  const migrated=register()
  assert.deepEqual(migrated.checks.retained,['G1'])
  assert.deepEqual(migrated.checks.previousVerdict.scope,{id:'SCOPE',status:'PARTIAL'})
  assert.equal(run('handoff',id).run.workflowVersion,7)
  assert.match(bash(gate,'delivery:tester'),/already/)
  assert.notEqual(call('prepublish',id,token,approved,...pending).status,0)
  tester(migrated.checks.checkId,'CI+LIVE')
  assert.equal(run('prepublish',id,token,approved,...pending).phase,'ready-to-publish')
})

test('failed PR checks require a scoped repair and a new verified commit on the same PR',t=>{
  const {run,call,id,register,prepare,release,tester,commit,write}=fixture(t,'fix-bug','pr','hybrid')
  register()
  const publish=({token,checkId},isNew=false)=>{
    tester(checkId,'CI+LIVE')
    const result=run('prepublish',id,token,approved,...pending)
    assert.equal(result.prPreparation.model,'haiku')
    assert.match(result.publicationAdvice,isNew?/Create one ready PR/:/Refresh the existing PR/)
    if(!isNew)assert.doesNotMatch(result.publicationAdvice,/az repos pr create/)
    return commit()
  }
  const first=publish(prepare(),true)
  run('link',id,url,'main',first)
  assert.equal(run('ci-result',id,first,url,'main','project-build|FAIL|build 45').phase,'ci-failed')
  assert.notEqual(call('finish',id,first,approved,...finalRows).status,0)
  assert.notEqual(call('reopen',id,'unresolved').status,0)
  const fix=run('reopen',id,'CI found a regression','api|save|repair|check locally')
  assert.match(call('verify',id,'none').stderr,/Resolve/)
  write('api','repaired')
  run('resolved',id,fix.repair.current.id,'focused check ok')
  const more=run('extend',id,'api|retry|preserve ID|inspect retry')
  assert.equal(more.repair.compareOption,undefined)
  assert.notEqual(call('resolved',id,more.repair.current.id,'prior edit','--from-pr='+first).status,0)
  write('api','repaired with retry')
  run('resolved',id,more.repair.current.id,'retry preserves ID')
  const second=publish(release())
  assert.notEqual(first,second)
  assert.notEqual(call('link',id,url+'7','main',second).status,0)
  run('link',id,url,'main',second)
  assert.notEqual(call('ci-result',id,first,url,'main','project-build|PASS|stale').status,0)
  assert.equal(run('report',id).run.ci.history[0].results.builds[0].status,'FAIL')
})

test('local and stale runs cannot use the CI handoff',t=>{
  const {run,call,id,prepare,tester,bash}=fixture(t,'fix-bug','local','local')
  assert.notEqual(call('policy',id,'hybrid','test','build').status,0)
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  assert.notEqual(call('prepublish',id,token,approved,...pending).status,0)
  assert.match(bash('git add api'),/finish/)
  assert.equal(run('report',id).run.phase,'review')
})

test('reviewed bytes cannot drift before staging and a changed hook output cannot be pushed or linked',t=>{
  const {run,call,id,register,prepare,tester,bash,write,git}=fixture(t)
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  write('api','changed by hook')
  assert.match(bash('git add api'),/paused/)
  git('add','api')
  git('commit','-qm','different bytes')
  assert.match(bash('git push'),/paused/)
  assert.notEqual(call('link',id,url,'main',git('rev-parse','HEAD')).status,0)
})

for(const kind of ['build-feature','fix-bug'])test(kind+' retains DEV acceptance even if the checklist merely says tests exist',t=>{
  const {id,register,run,call,prepare,tester,commit,resume,hook}=fixture(t,kind,'pr','ci-only',true)
  run('ticket',id,source,'InProgress')
  register()
  assert.match(call('implement',id,'tests exist').stderr,/acceptance/)
  assert.notEqual(call('acceptance',id,source,'R3|check|outside scope').status,0)
  assert.notEqual(call('acceptance',id,source+'1','R1|live|other ticket').status,0)
  const rule='R1|check|On sample DEV each one holds when called through the Dataverse Web API'
  run('acceptance',id,source,rule,'R2|check|zero warnings')
  run('acceptance',id,source,'R1|check|tests exist')
  assert.equal(run('handoff',id).run.acceptance[source][0].live,true)
  for(let n=0;n<7;n++)run('note',id,'A'.repeat(1900))
  const {token,checkId}=prepare()
  const publish=(...rows)=>call('prepublish',id,token,approved,...rows)
  tester(checkId,'PASS')
  assert.match(publish(...finalRows).stderr,/live evidence/)
  tester(checkId,'CI')
  assert.match(publish('CI|api|build only',finalRows[1]).stderr,/live evidence/)
  tester(checkId,'CI+LIVE','PASS','PASS','HANDOFF G1 passed. Need a DEV observation.\n')
  const previous=resume()
  assert.equal(previous.checks.handoff,'G1 passed. Need a DEV observation.')
  assert.equal(previous.run.notes.length,2)
  assert.equal(previous.run.earlierNotes,5)
  assert.equal(previous.run.acceptance[source][0].condition,rule.split('|')[2])
  assert.equal(previous.run.manifest,undefined)
  assert.equal(previous.run.work.gates,undefined)
  assert.equal(previous.preserved,true)
  assert.deepEqual(previous.checks.sources.missing,[source])
  assert.match(publish(...pending).stderr,/original ticket/)
  tester(previous.checks.checkId,'CI+LIVE','PASS','PASS','HANDOFF '+previous.checks.handoff+'\n')
  assert.deepEqual(run('handoff',id).checks.gates,[{id:'G1',attempts:1,status:'PASS'}])
  assert.equal(publish(...pending).status,0)
  const head=commit()
  run('link',id,url,'main',head)
  const green=run('ci-result',id,head,url,'main','project-build|PASS|run 44')
  const done=['finish',id,head,approved,...finalRows]
  const live=(command,role,description='Live check R1 on DEV')=>hook('preflight',{tool_name:'Bash',
    agent_type:role,agent_id:role?'worker':undefined,tool_input:{command,description}})
  const cmd='APP_LIVE=1 PYTHONPATH=tests /usr/bin/python3 -B -m unittest -v test_record_live.OfficerLive'
  assert.equal(live(cmd),'')
  const module=cmd.replace('.OfficerLive','')
  const qualified=module.replace('test_record_live','tests.test_record_live')
  assert.equal(live(module),'')
  assert.equal(live(qualified),'')
  assert.match(live(qualified,undefined,'Live check R2 on DEV'),/CI-only/)
  for(const bad of [module+' other',module+'; echo extra',module.replace('_live','_delivery'),module.replace('test_record_live','discover'),module.replace('LIVE=1','LIVE=0'),'APP_LIVE=0 '+module,module.replace('test_record_live','test_user.livelihood')])
    assert.match(live(bad),/CI-only/)
  assert.match(live(module,undefined,'Live check R2 on DEV'),/CI-only/)
  assert.match(live(module,'delivery:tester'),/CI-only/)
  assert.match(live(cmd,'delivery:tester'),/CI-only/)
  assert.match(live(cmd,undefined,'Run tests'),/CI-only/)
  assert.match(live(cmd+' && npm test'),/CI-only/)
  assert.match(live(cmd.replace('test_record_live.OfficerLive','tests.test_app')),/CI-only/)
  const key=green.checks.checkId
  assert.deepEqual(green.checks.liveRequired,['R1'])
  assert.equal(green.checks.previousVerdict.handoff,previous.checks.handoff)
  for(const bad of ['','LIVE R2|wrong case|tested','LIVE R1|CI|not run','LIVE R1|DEV|skipped','LIVE R1|DEV|tests exist']){
    tester(key,'PASS','PASS','PASS',bad+'\n')
    assert.match(call(...done).stderr,/live evidence/)
  }
  const result='LIVE R1|DEV record 17|expected one change and observed one change, 22 tests OK, none skipped\n'
  hook('usage',{hook_event_name:'SubagentStop',agent_id:'other',agent_type:'delivery:reviewer',
    last_assistant_message:result+'DELIVERY '+key+' R1=PASS R2=PASS G1=PASS SCOPE=PASS'})
  assert.notEqual(call(...done).status,0)
  tester(checkId,'PASS','PASS','PASS',result)
  assert.notEqual(call(...done).status,0)
  tester(key,'PASS','PASS','PASS',result)
  assert.equal(run(...done).phase,'complete')
  assert.equal(run('report',id).run.liveEvidence.R1.reference,'DEV record 17')
})

test('CI repair updates the same PR with a fresh primary review and tester, carrying one unaffected specialist',t=>{
  const {run,id,register,git,bash,write,call,tester}=fixture(t,'fix-bug','pr','ci-only',false,'ui,security')
  const all='reviewer,security-reviewer,ui-reviewer'
  register()
  run('implement',id,'local checks',gate)
  write('api','changed')
  function push(c,roles){
    const token=c.candidate.token
    const check=run('final',id,token,roles,gate)
    assert.equal(bash(gate,'delivery:tester'),'')
    tester(check.checks.checkId,'CI')
    run('prepublish',id,token,all+',tester','CI|api|run build',finalRows[1])
    git('add','.')
    git('commit','-qm','patched')
    const head=git('rev-parse','HEAD')
    run('link',id,url,'main',head)
    return head
  }
  const first=push(run('verify',id,'ui,security'),all)
  run('ci-result',id,first,url,'main','project-build|FAIL|run 17')
  const correction=run('reopen',id,'The count is now two','tests/test_api.py|assertion|fix count|verify number')
  write('tests/test_api.py','assert count == 2\n')
  run('resolved',id,correction.repair.current.id,'fixture verified')
  const updated=run('verify',id,'none','--reuse-tests=ui-reviewer')
  assert.deepEqual(updated.verification.reviewNow,['reviewer','security-reviewer'])
  assert.deepEqual(updated.verification.reusedReviewers,['ui-reviewer'])
  assert.match(call('final',id,updated.candidate.token,'reviewer',gate).stderr,/approval/)
  const second=push(updated,'reviewer,security-reviewer')
  const result=run('ci-result',id,second,url,'main','project-build|PASS|run 18')
  tester(result.checks.checkId,'PASS')
  assert.equal(run('finish',id,second,all+',tester',...finalRows).phase,'complete')
})

test('merge-dependent tests can observe a merge before finish but cannot grant independent acceptance',t=>{
  const {id,run,call,register,prepare,commit,tester}=fixture(t,'build-feature','pr','ci-only',true)
  run('ticket',id,source,'InProgress')
  run('acceptance',id,source,'R1|live|verify the deployed API','R2|check|build clean')
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  const head=commit()
  run('link',id,url,'main',head)
  const {checks}=run('ci-result',id,head,url,'main','project-build|PASS|run 888')
  assert.notEqual(call('sync',id,'build-feature').status,0)
  const {item}=run('postcheck',id,'build-feature','dev','R1','deployed API')
  assert.equal(run('monitor',id,'auto').watch.status,'awaiting-hook')
  const merge='a'.repeat(40)
  const sync=['sync',id,'build-feature',url,'main',head,'completed',merge,new Date().toISOString(),'--release']
  const initial=run(...sync)
  assert.equal(initial.merged,true)
  assert.deepEqual(initial.tickets,[])
  assert.notEqual(call('reopen',id,'change already merged').status,0)
  const finish=['finish',id,head,approved,...finalRows]
  tester(checks.checkId,'PASS','PASS','PASS','LIVE R1|DEV 88|one record written\n')
  assert.match(call(...finish).stderr,/post-merge/)
  run('postresult',id,'build-feature',item.attempt,head,merge,'PASS','DEV run 88','one record written')
  assert.deepEqual(run(...sync).tickets,[])
  assert.notEqual(call(...finish).status,0)
  const fresh=run('handoff',id).checks.checkId
  assert.notEqual(fresh,checks.checkId)
  tester(fresh,'PASS','PASS','PASS','LIVE R1|DEV 88|one record written\n')
  assert.equal(run(...finish).phase,'complete')
  assert.deepEqual(run(...sync).tickets,[source])
})

for(const kind of ['build-feature','fix-bug'])test(kind+' keeps story proof separate from PR text through CI, resume and final signoff',t=>{
  const {run,call,id,register,prepare,commit,resume,tester}=fixture(t,kind,'default','ci-only',true)
  run('ticket',id,source,'InProgress')
  register()
  const mapped=run('acceptance',id,source,'R1|check|The engine matches the workbook, recorded on this story.',
    'R2|pr|Document the build outcome in the PR description')
  assert.deepEqual(mapped.pendingReceipts.map(item=>item.destination),['ticket','pr'])
  const {token,checkId}=prepare()
  tester(checkId,'CI')
  run('prepublish',id,token,approved,'CI|test|project-build required','PASS|build|compiled')
  const head=commit()
  run('link',id,url,'main',head)
  const after=run('ci-result',id,head,url,'main','project-build|PASS|build 44','--test=project-build|2811|No window|PASS')
  assert.match(after.ciHandoff,/2811/)
  const saved=resume().run
  assert.equal(saved.ciHandoff,after.ciHandoff)
  assert.equal(saved.pendingReceipts.length,2)
  tester(after.checks.checkId,'PASS')
  const finish=['finish',id,head,approved,...finalRows]
  assert.match(call(...finish).stderr,/receipt/i)
  assert.notEqual(call('receipt',id,'R1',url,'description','Engine excludes the repealed rule').status,0)
  run('receipt',id,'R2',url,'description','Build 44 succeeded on the reviewed source')
  assert.match(call(...finish).stderr,/receipt/i)
  run('receipt',id,'R1',source,'comment 71','Engine excludes the repealed rule')
  assert.equal(run('handoff',id).run.pendingReceipts.length,0)
  assert.equal(run(...finish).phase,'complete')
  assert.equal(run('report',id).run.receipts.length,2)
})

test('after a green PR build an outstanding deployment check retains the tester report, without approving it',t=>{
  const {id,run,call,register,prepare,commit,tester}=fixture(t,'build-feature','pr','ci-only',true)
  run('ticket',id,source,'InProgress')
  run('acceptance',id,source,'R1|live|Verify daily timer in the deployed environment','R2|check|Build clean')
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  const head=commit()
  run('link',id,url,'main',head)
  const {checks}=run('ci-result',id,head,url,'main','project-build|PASS|run 123')
  run('postcheck',id,'build-feature','timer','R1','Check deployed timer')
  tester(checks.checkId,'LIVE')
  const waiting=run('handoff',id)
  assert.deepEqual(waiting.checks.rows.map(row=>row.status),['LIVE','PASS'])
  assert.equal(waiting.checks.gates[0].status,'PASS')
  tester(checks.checkId,'PASS','PASS','PASS','LIVE R1|earlier release|daily event found\n')
  assert.match(call('finish',id,head,approved,...finalRows).stderr,/post-merge/)
})

test('a new required build extends the linked policy without replaying local gates or dropping failures',t=>{
  const {id,run,call,register,prepare,tester,commit,resume}=fixture(t)
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  const head=commit()
  run('link',id,url,'main',head)
  const record=['ci-result',id,head,url,'main']
  const main='project-build|FAIL|run 71',infra='infra|PASS|run 72'
  run(...record,main)
  for(const extra of [main,'--required='+main,'--required=|PASS|run 72','--required=infra|PASS|']){
    assert.notEqual(call(...record,main,extra).status,0)
  }
  const registered=run(...record,main,'--required='+infra)
  assert.equal(registered.phase,'ci-failed')
  assert.deepEqual(registered.suites,['project-build','infra'])
  const pass=main.replace('FAIL','PASS').replace('71','73')
  assert.notEqual(call(...record,pass).status,0)
  assert.notEqual(call(...record,infra,pass).status,0)
  assert.equal(run(...record,pass,infra.replace('PASS','PENDING')).phase,'ci-pending')
  assert.equal(run(...record,pass,infra).phase,'ci-verified')
  const saved=resume()
  assert.deepEqual(saved.run.ci.suites,['project-build','infra'])
  assert.deepEqual(saved.checks.retained,['G1'])
  assert.equal(saved.checks.gates[0].attempts,1)
})

test('pre-existing export needs explicit evidence from the exact failed PR head, with the files left intact',t=>{
  const {id,cwd,run,call,register,prepare,tester,commit,git,write}=fixture(t)
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  const head=commit()
  run('link',id,url,'main',head)
  run('ci-result',id,head,url,'main','project-build|FAIL|run 71')
  write('api','exported')
  write('export.xml','new API')
  const open=run('reopen',id,'export omitted','api|version|export|compare','export.xml|new API|export|compare')
  assert.equal(open.repair.targetChanged,false)
  assert.equal(open.repair.compareOption,'--from-pr='+head)
  assert.match(readFileSync(root+'workflow.md','utf8'),/repair[.]existingChange.*--from-pr=<full-head>/)
  assert.equal(open.repair.existingChange.head,head)
  assert.ok(open.repair.existingChange.before)
  const arg='--from-pr='+head
  const fix=['resolved',id,open.repair.current.id,'verified names and versions']
  const status=git('status','--porcelain')
  assert.notEqual(call(...fix).status,0)
  assert.notEqual(call(...fix,'--from-pr='+'a'.repeat(40)).status,0)
  write('api','changed')
  assert.notEqual(call(...fix,arg).status,0)
  write('api','exported')
  git('add','api')
  assert.notEqual(call(...fix,arg).status,0)
  git('restore','--staged','api')
  const second=run(...fix,arg)
  assert.equal(second.repair.existingChange.before,null)
  run('resolved',id,second.repair.current.id,'verified new API',arg)
  assert.equal(git('status','--porcelain'),status)
  assert.equal(readFileSync(join(cwd,'api'),'utf8'),'exported')
  const report=run('report',id)
  assert.deepEqual(report.run.repairs[0].prEvidence,open.repair.existingChange)
  assert.equal(report.run.repairs[1].prEvidence.head,head)
  assert.notEqual(call('finish',id,head,approved,...finalRows).status,0)
  write('export.xml','wrong')
  assert.notEqual(call('verify',id,'none').status,0)
  write('export.xml','new API')
  assert.equal(run('verify',id,'none').phase,'review')
})

test('a repair cannot claim an unrelated file, unchanged target or repeated pre-existing change',t=>{
  const {id,run,call,register,prepare,tester,commit,write}=fixture(t)
  register()
  const {token,checkId}=prepare()
  tester(checkId,'CI+LIVE')
  run('prepublish',id,token,approved,...pending)
  const head=commit()
  run('link',id,url,'main',head)
  run('ci-result',id,head,url,'main','project-build|FAIL|run 71')
  write('unrelated','other')
  const task='api|symbol|repair|compare'
  const {repair}=run('reopen',id,'export failed',task,task)
  const arg='--from-pr='+head
  const fix=['resolved',id,repair.current.id,'verified names and versions']
  assert.equal(repair.existingChange,undefined)
  assert.notEqual(call(...fix,arg).status,0)
  write('api','repaired')
  const next=run(...fix)
  assert.equal(next.repair.existingChange,undefined)
  assert.notEqual(call('resolved',id,next.repair.current.id,'again',arg).status,0)
})

test('a linked generated export survives a CI repair while new edits need fresh proof',t=>{
  const {run,id,register,commit,release,hook,write,call,tester}=fixture(t,'fix-bug','pr')
  register()
  run('protect',id,'api')
  run('implement',id,'export',gate)
  const command='node tools/export.js'
  run('generate',id,command,'api')
  write('api','generated')
  hook('observe',{hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command},tool_response:{exitCode:0}})
  const {token,checkId}=release()
  tester(checkId,'CI')
  run('prepublish',id,token,approved,'CI|api|run build',finalRows[1])
  const head=commit()
  run('link',id,url,'main',head)
  run('ci-result',id,head,url,'main','project-build|FAIL|run 17')
  const correction=run('reopen',id,'Missing case','test.txt|example|add case|verify the case')
  write('test.txt','case')
  run('resolved',id,correction.repair.current.id,'case verified')
  run('verify',id,'none')
  write('api','manual')
  assert.match(call('verify',id,'none').stderr,/generated export/i)
})
