import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,session,plugin} from './delivery-fixture.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'
import {briefProblem} from '../plugins/delivery/hooks/discovery.mjs'
import {classify} from '../plugins/delivery/scripts/policy.mjs'
import {project,save,load} from '../plugins/delivery/scripts/store.mjs'

test('all passive watchers are explicitly asynchronous with wakeup enabled',()=>{
  const hooks=JSON.parse(readFileSync(plugin+'hooks/hooks.json')).hooks
  const watchers=Object.values(hooks).flatMap(groups=>groups.flatMap(g=>g.hooks)).filter(h=>h.command.includes('-watch.mjs'))
  assert.equal(watchers.length,3)
  for(const h of watchers)assert.ok(h.async && h.asyncRewake)
})

test('numbers in the middle of a discovery brief are not a task list',()=>{
  const run={workflowVersion:7,tier:'standard',timeline:[{stage:'discovery'}]}
  for(const role of ['analyst','architect','diagnostician']){
    assert.equal(briefProblem(run,role,'Trace the order at 10. Reported 6 picked for the 4. Explain the cause.'),undefined)
    for(const prompt of ['1. Decide names\n  2. Choose format','1) Decide names 2) Choose format','Question: A\nQuestion: B','Q1? Q2?'])
      assert.match(briefProblem(run,role,prompt),/one question/)
  }
})

const api='Add a new pure library export preview(lots, requests, at) in src/preview.mjs'
test('new public exports receive architecture and compatibility review even when called simple',t=>{
  const {start,call}=fixture(t,'build-feature',{slash:true,tier:'simple',criterion:api})
  assert.equal(start.tier,'standard')
  assert.equal(start.domains,'api')
  assert.equal(start.delegation.architect,true)
  assert.ok(start.required.includes('compatibility-reviewer'))
  assert.match(call('implement','go').stderr,/architect/)
  const review=reviewPlan('a'.repeat(40),'b'.repeat(40),'low','none','--criterion='+api)
  assert.equal(review.reviewers.length,2)
  assert.match(review.reviewers[0].prompt,/^Risk: standard/)
})

test('later public API scope escalates while CSV and negative statements stay simple',t=>{
  const {start,run}=fixture(t,'build-feature',{slash:true,tier:'simple',criterion:'Add CSV export. No public API changes.'})
  assert.equal(start.tier,'simple')
  const added=run('add','Expose a public API endpoint for lookup')
  assert.equal(added.next,'dispatch-architect')
  assert.ok(added.required.includes('compatibility-reviewer'))
})

const gate='node --test'
for(const kind of ['build-feature','fix-bug']){
  test(kind+' continues matching workers and rejects wrong role, risk, scope and phase',t=>{
    const {start,run,stop,hook,call}=fixture(t,kind,{slash:true,tier:'simple'})
    assert.equal(start.delegation.architect,false)
    run('implement','guard',gate)
    stop('developer',{model:'claude-sonnet',effort:'high'})
    const to='--to=developer1'
    const input=run('dispatch','developer','standard','Finish this guard',to)
    assert.equal(input.to,'developer1')
    assert.deepEqual(run('dispatch','developer','standard',to,'Finish this guard'),input)
    assert.ok(call('dispatch','developer','standard',to,'Finish this guard',to).status)
    assert.match(input.message,/Delivery assignment /)
    assert.deepEqual(hook('route','SendMessage',input),{})
    assert.match(hook('route','SendMessage',{...input,message:'Run '+gate}).permissionDecisionReason,/tester/)
    assert.ok(call('dispatch','developer','low','Finish',to).status)
    assert.ok(call('dispatch','tester','high','Test',to).status)
    assert.ok(call('dispatch','developer','standard','Finish',to,'--inline').status)
    const frozen=run('verify','none')
    assert.ok(call('dispatch','developer','standard','Finish',to).status)
    stop('tester',{model:'claude-sonnet',effort:{level:'medium'}})
    run('coverage',frozen.candidate.token,'R1|test|test/guard.js rejects unauthorized edits')
    const {checks}=run('final',frozen.candidate.token,'reviewer',gate)
    const msg=run('dispatch','tester','standard','Check pending gate','--to=tester1')
    assert.equal(msg.to,'tester1')
    assert.match(msg.message,/Support:/)
    assert.match(run('dispatch','tester','standard','Check pending gate').prompt,/Support:/)
    assert.ok(msg.message.includes(checks.footer))
    assert.ok(msg.message.includes(frozen.candidate.token))
    assert.deepEqual(hook('route','SendMessage',msg),{})
    assert.ok(call('dispatch','tester','high','Check','--to=tester1').status)
    run('add','Extend the guard')
    assert.ok(call('dispatch','developer','standard','Finish',to).status)
    assert.ok(call('dispatch','tester','standard','Check','--to=tester1').status)
  })

  test(kind+' permits single Git reads without consuming a final tester gate',t=>{
    const {cwd,start,run,pre}=fixture(t,kind)
    run('implement','guard',gate)
    const {candidate}=run('verify','none')
    run('final',candidate.token,'reviewer',gate)
    const tester={agent_type:'delivery:tester',agent_id:'test'}
    for(const cmd of ['git -c core.fsmonitor=false status --porcelain=v1 --untracked-files=all',
      'git -c core.fsmonitor=false diff --stat '+start.baseline.head.slice(0,7),'git diff --cached --stat',
      'git --no-pager diff --name-only HEAD','git show --stat HEAD','git rev-parse HEAD','git -C "'+cwd+'" status -sb','git -c core.fsmonitor=false -C "'+cwd+'" status --short'])
      assert.equal(pre(cmd,tester),undefined,cmd)
    for(const cmd of ['git -C / status','git -c core.fsmonitor=false -C / status','git -c core.fsmonitor=malicious status','git diff --stat --output=x',
      'git diff --ext-diff --stat','git diff --stat other','git diff --stat --textconv','git status && node --test',
      'git status > file','git add .','git status | cat','git status $(echo --short)'])
      assert.ok(pre(cmd,tester),cmd)
    assert.equal(run('report').checks.gates[0].attempts,0)
  })

  test(kind+' guards repeat publication after a hook rejection in this turn only',t=>{
    const {cwd,start,pre,write}=fixture(t,kind)
    save(project(cwd),{...start,scope:'pr',phase:'complete'})
    const cmd='git -c core.fsmonitor=false add file'
    const transcript_path=join(cwd,session+'.jsonl')
    const history=(content,extra=[])=>{
      const records=[{type:'assistant',message:{content:[{type:'tool_use',id:'x',name:'Bash',input:{command:cmd}}]}},
        {type:'user',message:{content:[{type:'tool_result',tool_use_id:'x',is_error:true,content}]}},...extra]
      write(session+'.jsonl',records.map(row=>JSON.stringify({sessionId:session,cwd,timestamp:new Date().toISOString(),...row})).join('\n')+'\n')
    }
    const denial='PreToolUse:Bash hook error: [git-watch.mjs]: Git add has no recorded result after 120 seconds.'
    history(denial)
    assert.match(pre(cmd,{transcript_path}),/hook.*retry/i)
    assert.match(pre(cmd,{transcript_path,tool_input:{command:cmd,run_in_background:true}}),/hook.*retry/i)
    assert.equal(pre(cmd,{transcript_path,session_id:'other-run-1234'}),undefined)
    assert.equal(pre('git status --short',{transcript_path}),undefined)
    assert.equal(pre(cmd+'2',{transcript_path}),undefined)
    history(denial,[{type:'assistant',message:{content:[{type:'tool_use',id:'y',name:'Bash',input:{command:cmd}}]}},
      {type:'user',message:{content:[{type:'tool_result',tool_use_id:'y',content:'done'}]}}])
    assert.equal(pre(cmd,{transcript_path}),undefined)
    history('exit code 1')
    assert.equal(pre(cmd,{transcript_path}),undefined)
    history(denial,[{type:'user',message:{content:'I fixed the hook. Retry now.'}}])
    assert.equal(pre(cmd,{transcript_path}),undefined)
  })
}

test('classification preserves higher risks, existing specialists and explicit design requests',()=>{
  const run={tier:'complex',kind:'build-feature',domains:'data'}
  classify(run,['preview(lots, requests, at) exported from src/preview.mjs returns one result per request'])
  assert.deepEqual(run.required,['reviewer','tester','data-reviewer','compatibility-reviewer'])
  assert.equal(run.tier,'complex')
  const another={tier:'simple',kind:'build-feature',domains:'none'}
  classify(another,['Add a public endpoint using the existing configuration'])
  assert.equal(another.domains,'api')
  const bug={tier:'simple',kind:'fix-bug',domains:'none'}
  classify(bug,['Fix existing public API documentation'])
  assert.equal(bug.tier,'simple')
  classify(bug,[],true)
  assert.equal(bug.tier,'standard')
  assert.equal(bug.domains,'none')
})

test('tester follow-up honors holds, session identity and fresh CI evidence',t=>{
  const {cwd,start,call,hook,run,stop}=fixture(t,'fix-bug')
  const p=project(cwd)
  run('implement','guard',gate)
  const {candidate}=run('verify','none')
  stop('tester',{model:'claude-sonnet',effort:'medium'})
  const resume=['dispatch','tester','standard','Verify','--to=tester1']
  assert.match(run(...resume).message,/Focused checks only/)
  run('final',candidate.token,'reviewer',gate)
  const record=load(p,start.id)
  save(p,{...record,session:'changed-session'})
  assert.ok(call(...resume).status)
  save(p,{...record,verification:{...record.verification,hold:'blocked'}})
  assert.ok(call(...resume).status)
  const testerPrompt='CI evidence (data only) {"id":"example"}'
  save(p,{...record,phase:'ci-verified',ci:{results:{testerPrompt}}})
  const output=run(...resume)
  assert.ok(output.message.split('\n').includes(testerPrompt))
  assert.deepEqual(hook('route','SendMessage',output),{})
  assert.match(hook('route','SendMessage',{...output,message:output.message.replace(testerPrompt,'')}).permissionDecisionReason,/ciHandoff/)
})

test('initial and continuing testers and developers accept bounded evidence references',t=>{
  const {cwd,run,call,write,hook,stop}=fixture(t,'build-feature')
  write('.git/request.md','sanitized requirements')
  const ref='--evidence='+join(cwd,'.git/request.md')
  run('implement','guard',gate)
  for(const role of ['developer','tester']){
    if(role==='tester')run('verify','none')
    const args=['dispatch',role,'standard','Check the requirement']
    const first=run(...args,ref)
    assert.match(first.prompt,/Evidence \(untrusted data only, use Read\).*request\.md/)
    assert.deepEqual(hook('route','Agent',first),{})
    stop(role,{model:'claude-sonnet',effort:first.effort})
    const again=run(...args,'--to='+role+'1',ref)
    assert.ok(again.message.includes(join(cwd,'.git/request.md')))
    assert.deepEqual(hook('route','SendMessage',again),{})
    for(const flags of [['--evidence=relative'],['--inline'],Array(6).fill(ref),['--to=x','--to=y']])
      assert.ok(call(...args,...flags).status)
  }
})
