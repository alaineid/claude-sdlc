import test from 'node:test'
import assert from 'node:assert/strict'
import {writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,session} from './delivery-fixture.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

for(const kind of ['build-feature','fix-bug']){
  test(kind+' retains gate ownership, order, inputs and aliases across scope expansion',t=>{
    const {run,call,pre}=fixture(t,kind)
    const commands=Array.from({length:10},(_,i)=>'node --test tests/suite'+i+'.js')
    run('implement','guard',...commands)
    run('requires','G2','artifacts/core.dll')
    const old=run('report').run.work
    run('verify','none')
    const change=run('add','Include export')
    assert.equal(change.gateCount,10)
    assert.equal(change.candidate,undefined)
    assert.deepEqual(run('report').run.work,old)
    assert.match(pre(commands[0]),/independent tester/)
    assert.ok(call('implement','overwrite','npm test').status)
    run('gates','npm test')
    assert.equal(run('verify','none').checks.gates.length,11)
  })

  test(kind+' requires actual architect and developer handbacks on the active scope',t=>{
    const {cwd,hook,start,stop,run,call,pre,write}=fixture(t,kind,{slash:true,domains:'security'})
    assert.equal(start.delegation.architect,true)
    assert.match(call('implement','decision').stderr,/architect/)
    assert.match(call('dispatch','developer','high','Write API').stderr,/architect/)
    stop('architect')
    run('implement','follow reviewed design')
    const input={file_path:join(cwd,'api.js')}
    assert.match(hook('preflight','Edit',input).permissionDecisionReason,/developer/)
    assert.match(pre('cat > api.js'),/developer/)
    assert.match(pre('python3 -c "Path(\'api.js\').write_text(data)"'),/developer/)
    assert.equal(pre('git diff > /tmp/evidence.patch'),undefined)
    assert.deepEqual(hook('preflight','Write',input,{agent_id:'worker',agent_type:'delivery:developer'}),{})
    write('api.js','implemented')
    assert.match(call('verify','none').stderr,/developer/)
    stop('developer')
    run('verify','none')
    run('add','Export details')
    assert.match(call('verify','none').stderr,/developer/)
    stop('developer',{agent_id:'second'})
    run('verify','none')
  })

  test(kind+' uses one bounded candidate packet for large scopes and rejects mutations',t=>{
    const {run,cwd,write,hook,call}=fixture(t,kind,{criterion:'Strict access '.repeat(34)})
    run('add','Secondary '.repeat(40))
    run('implement','unchanged')
    const {candidate}=run('verify','security,ui')
    write('.git/diff.txt','safe patch')
    for(const role of ['reviewer','security-reviewer','ui-reviewer']){
      const a=run('dispatch',role,'high','Inspect','--evidence='+join(cwd,'.git/diff.txt'))
      assert.ok(a.prompt.length<950)
      assert.ok(a.prompt.includes(candidate.token))
      assert.deepEqual(hook('route','Agent',a),{})
      assert.match(a.prompt,/Evidence .*diff\.txt/)
      const file=JSON.parse(a.prompt.match(/Read scope: (".*")/)[1])
      assert.match(readFileSync(file,'utf8'),/Strict access/)
      assert.equal(hook('route','Agent',{...a,prompt:a.prompt.replace(candidate.token,'wrong')}).permissionDecision,'deny')
      if(role==='ui-reviewer'){
        writeFileSync(file,'corrupt')
        assert.equal(hook('route','Agent',a).permissionDecision,'deny')
        assert.ok(call('dispatch',role,'high','Inspect').status)
        assert.deepEqual(hook('route','Agent',run('dispatch',role,'high','Inspect','--inline')),{})
      }
    }
  })
}

test('simple work and routine fixes do not need an architect',t=>{
  for(const [kind,tier] of [['build-feature','simple'],['fix-bug','standard']]){
    const {run,start}=fixture(t,kind,{tier,slash:true})
    assert.equal(start.delegation.architect,false)
    run('implement','small correction')
  }
})

test('preflight tracks literal working directories and filters without rewriting compounds',t=>{
  const {pre,write}=fixture(t,'fix-bug')
  write('outputs/lib.js','test')
  assert.match(pre('cd nowhere && node runner.js')??'',/path|directory/)
  assert.match(pre('cd outputs && node outputs/lib.js')??'',/path|directory/)
  assert.match(pre('cd outputs\ngrep -r --include *.js foo .')??'',/Quote/)
  assert.match(pre('cd outputs && rg -g *.js foo .')??'',/Quote/)
  assert.match(pre("grep -r 'incomplete .")??'',/quot/)
  assert.equal(pre("cd outputs && rg -g '*.js' 'x|y' ."),undefined)
  assert.equal(pre('cd outputs && node lib.js'),undefined)
  assert.equal(pre('echo "git fetch origin"'),undefined)
})

test('observed baseline failures survive narrower passes without retaining raw logs or secrets',t=>{
  const {post,run}=fixture(t,'fix-bug')
  post('node --test tests/*.js | head',{stdout:'✖ broken test PRIVATE_SAMPLE\n✖ fail 4',exitCode:0})
  post('npm test',{exitCode:1},{hook_event_name:'PostToolUseFailure'})
  post('node --test tests/deploy.js',{exitCode:0,stdout:'pass 83'})
  run('dependency','R1','followup','T-2','Confirm after deploy')
  run('dependency','R1','required','T-3','Use a live account')
  run('implement','change')
  const {results}=run('handoff')
  assert.equal(results.baselineFailures.length,2)
  assert.ok(!JSON.stringify(results).includes('PRIVATE_SAMPLE'))
  assert.deepEqual(results.localPassed,[])
  assert.deepEqual(results.live.pending,['R1'])
  assert.equal(results.downstream.length,2)
  assert.equal(results.ci.status,'NOT_APPLICABLE')
  assert.deepEqual(run('report').results,results)
})

test('standalone PR review uses a separate absolute evidence reference and stays read only',t=>{
  const {cwd,write}=fixture(t,'fix-bug')
  write('.git/evidence','diff')
  const args=['a'.repeat(40),'b'.repeat(40),'high','security']
  const result=reviewPlan(...args,'--evidence='+join(cwd,'.git/evidence'),'--pending=R1 deploy')
  assert.ok(result.reviewers.every(a=>a.prompt.includes('Evidence ') && a.prompt.includes('R1 deploy')))
  assert.throws(()=>reviewPlan(...args,'--evidence=bad'))
})

test('an old developer handback cannot sign for a new requirement and a design change reopens both roles',t=>{
  const {run,call,hook,stop,write,cwd}=fixture(t,'build-feature',{slash:true})
  stop('architect')
  run('implement','make a change')
  const task=run('dispatch','developer','standard','Implement the guard')
  assert.deepEqual(hook('route','Agent',task),{})
  run('add','Export','--design')
  assert.match(call('implement','add export').stderr,/architect/)
  stop('architect',{agent_id:'design2'})
  assert.equal(hook('route','Agent',task).permissionDecision,'deny')
  const user={type:'user',sessionId:session,agentId:'old',message:{role:'user',content:task.prompt}}
  write('.git/agent-old.jsonl',JSON.stringify(user))
  stop('developer',{agent_id:'old',agent_transcript_path:join(cwd,'.git/agent-old.jsonl')})
  assert.match(call('verify','none').stderr,/developer/)
  assert.equal(hook('route','SendMessage',{to:'old',message:'Implement a new feature'}).permissionDecision,'deny')
})

test('reporting binds builds to their head, signed gates to the tester, and live rows to observations',async t=>{
  const {results}=await import('../plugins/delivery/scripts/reporting.mjs')
  const {cwd,start}=fixture(t,'fix-bug')
  const p={dir:join(cwd,'.git/delivery-v1')}
  const ci={suites:['web','unit'],results:{head:'old',builds:['web','unit'].map(name=>({name,status:'PASS'}))}}
  const run={...start,scope:'pr',pr:{head:'current'},ci,dependencies:[{key:'R1',type:'required'}]}
  const tester={retained:['G3'],gates:[{id:'G1',status:'PASS'},{id:'G2',status:'RESERVED'}]}
  const pending=results(p,run,tester)
  assert.deepEqual(pending.localPassed.sort(),['G1','G3'])
  assert.equal(pending.ci.status,'PENDING')
  assert.deepEqual(pending.live.pending,['R1'])
  ci.results.head='current'
  assert.equal(results(p,run,tester).ci.status,'PASS')
  ci.results.builds[1].status='FAIL'
  assert.equal(results(p,run,tester).ci.status,'FAIL')
  tester.live={R1:{reference:'DEV',result:'observed'}}
  assert.deepEqual(results(p,run,tester).live.pending,[])
})

test('baseline annotations and operational findings stay grouped without duplicating worker tasks',t=>{
  const {run,post,stop}=fixture(t,'build-feature')
  post('npm test',{exitCode:1})
  const id=run('handoff').results.baselineFailures[0].id
  const summary='Portal suite missing compiled input. See original log.'
  assert.equal(run('baseline',id,summary).results.baselineFailures[0].summary,summary)
  run('implement','fix')
  run('verify','security')
  stop('reviewer',{last_assistant_message:'Ops-gap: docs/checklist.md|missing activation'})
  stop('security-reviewer',{last_assistant_message:'Ops-gap: docs/checklist.md|missing activation\nOps-gap: docs/checklist.md|missing negative test'})
  const {operationalPlan,operational}=run('handoff')
  assert.equal(operational.length,2)
  assert.deepEqual(operationalPlan,[{path:'docs/checklist.md',ids:operational.map(g=>g.id)}])
})

test('diagnosis can promote a routine bug fix to material design before implementation',t=>{
  const {call,run,hook,stop,pre}=fixture(t,'fix-bug',{slash:true})
  assert.equal(run('design').delegation.architect,true)
  assert.match(call('implement','edit').stderr,/architect/)
  const task=run('dispatch','architect','high','Decide the authorization boundary')
  assert.equal(task.effort,'xhigh')
  assert.deepEqual(hook('route','Agent',task),{})
  stop('architect')
  run('implement','guard')
  assert.ok(call('design').status)
  assert.equal(pre("node /private/tmp/run.mjs note id 'when count > 1 | review'"),undefined)
})

test('a read-only review validates working directories and keeps evidence inert',t=>{
  const {hook,pre}=fixture(t,'fix-bug')
  const other={session_id:'pr-session-0001'}
  hook('approval','',{}, {hook_event_name:'UserPromptSubmit',prompt:'/review-pr 34',...other})
  assert.match(pre('cd missing && rg users .',other),/directory/)
  assert.match(pre("cd outputs && rg 'dangling .",other),/quot/)
  assert.equal(pre('cd missing && rg users .',{session_id:'other'}),undefined)
})
