import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {prPreparation,prText} from '../plugins/delivery/scripts/pr-assistant.mjs'
import {testInvocation} from '../plugins/delivery/scripts/test-policy.mjs'
import {needsOutput} from '../plugins/delivery/scripts/gate-output.mjs'
import {prepare,quote} from '../plugins/delivery/scripts/commands.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

for(const kind of ['build-feature','fix-bug']){
  test(kind+' groups the three related documentation blockers and queues an additional finding without crediting prior edits',t=>{
    const {run,call,write,hook}=fixture(t,kind)
    write('ops.md','one')
    write('design.md','two')
    run('implement','guard')
    const {candidate}=run('verify','none')
    const rows=['One','Two','Three'].map(name=>'ops.md|'+name+'|Correct '+name+' '+ 'x'.repeat(460)+'|Check '+name)
    const revision=run('revise',candidate.token,'blocker','operational changes',...rows,'design.md|Access|Describe permission|check scope')
    assert.deepEqual(revision.repair.batch,['F1.1','F1.2','F1.3'])
    const worker=run('dispatch','developer','standard','Fix the assigned documentation')
    assert.deepEqual(hook('route','Agent',worker),{})
    assert.ok(call('resolved','F1.1','one','two','three').status)
    write('ops.md','changes')
    assert.ok(call('resolved','F1.1','one','one','three').status)
    assert.equal(run('resolved','F1.1','one','two','three').repair.current.id,'F1.4')
    const extra='ops.md|Revert|Clarify rollback location|Check directory'
    assert.equal(run('extend',extra).repair.current.id,'F1.4')
    assert.ok(call('extend',extra).status)
    write('design.md','guard updated')
    assert.equal(run('resolved','F1.4','checked scope').repair.current.id,'F1.5')
    assert.ok(call('resolved','F1.5','old changes').status)
    write('ops.md','changes and rollback')
    assert.equal(run('resolved','F1.5','walked rollback').repair.completed,5)
  })
  test(kind+' names exact developer exclusions and only schedules outstanding captured tests',t=>{
    const {run,call,stop,start,cwd,hook}=fixture(t,kind,{slash:true,tier:'simple'})
    const gates=['node --version','node --test','node --check tests/guard.js']
    const result=run('implement','guard',...gates)
    assert.match(result.developerExclusions,/G2.*node --test/)
    const worker=run('dispatch','developer','standard','Fix the guard',...gates.map(c=>'--gate='+c))
    assert.ok(worker.prompt.includes(result.developerExclusions))
    assert.deepEqual(hook('route','Agent',worker),{})
    assert.ok(call('dispatch','developer','standard','Fix the guard','--gate=other').status)
    assert.ok(!readFileSync(join(cwd,'.git/delivery-v1',start.id+'.json'),'utf8').includes('node --test'))
    stop('developer',{model:'claude-sonnet',effort:'high'})
    const token=run('verify','none').candidate.token
    const focused=run('dispatch','tester','standard','Check guard','--gate=node --test')
    assert.match(focused.prompt,/Do not run G2 before final: node --test/)
    assert.doesNotMatch(focused.prompt,/G2 launch:|schedule\.mjs/)
    assert.deepEqual(hook('route','Agent',focused),{})
    assert.ok(call('dispatch','tester','standard','Check guard','--gate=unregistered').status)
    const early=hook('preflight','Bash',{command:'node --test',run_in_background:true},
       {agent_type:'delivery:tester',agent_id:'tester1',tool_use_id:'early'})
    assert.equal(early.permissionDecision,'deny')
    const progress=run('coverage',token,'R1|gate|G2 guard rejects a write')
    assert.deepEqual(progress.coverage.missing,[])
    assert.equal(progress.criteria,undefined)
    assert.equal(progress.checks,undefined)
    const {testerPlan}=run('final',token,'reviewer',...gates)
    const probe=testerPlan.schedule.command
    assert.match(probe,/ G2 --wait$/)
    assert.ok(!probe.includes('G1'))
    assert.ok(run('dispatch','tester','standard','Check guard').prompt.includes(probe))
    const tester=run('dispatch','tester','standard','Check guard','--gate=node --test')
    assert.match(tester.prompt,/G2 launch: .*node --test/)
    assert.deepEqual(hook('route','Agent',tester),{})
    assert.ok(call('dispatch','tester','standard','Check guard','--gate=unknown').status)
    const check=(...ids)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/schedule.mjs',start.id,session,...ids],
      {cwd,env:{HOME:cwd,PATH:process.env.PATH}}))
    assert.deepEqual(check('G1','G2','G3').batch,['G2'])
    assert.equal(check('G1','G3').batch.length,0)
  })
  test(kind+' validates PR claims against the signed change and separates prerequisites from verified work',()=>{
    const run={kind,workflowVersion:7,id:'abcdef1234',phase:'ready-to-publish',scope:'pr',goal:'Private runners',
      candidate:{token:'aabbccdd'},ci:{local:{evidence:[{implementation:'pool.tf',check:'Mocked tests passed',status:'PASS'},
        {implementation:'release.yml',check:'Live release after setup',status:'LIVE'}]}},
      agreements:[{id:'R1',summary:'Operator applies pool'}],postChecks:[{name:'release',scope:'Verify health',status:'PENDING'}]}
    const summary={localPassed:['G1'],live:{pending:['R2']},ci:{status:'PENDING'},baselineFailures:[]}
    const prepared=prPreparation(run,summary)
    assert.match(prepared.prompt,/Mocked tests passed/)
    assert.match(prepared.prompt,/Operator applies pool/)
    const verified=prText(run,summary,prepared.order)
    assert.match(verified.body,/LIVE.*release.yml/)
    assert.match(verified.body,/PENDING.*Verify health/)
    assert.throws(()=>prText(run,summary,prepared.order+' deployment succeeded'))
    assert.throws(()=>prText(run,summary,prepared.order.replace('R1','R2')))
    assert.throws(()=>prText({...run,candidate:{token:'changed'}},summary,prepared.order))
  })
}
test('helpers support safe syntax lookup, quoted Azure queries and standalone review coverage',t=>{
  const f=fixture(t,'build-feature',{slash:true,tier:'simple'})
  const opts={cwd:f.cwd,env:{HOME:f.cwd,PATH:process.env.PATH}}
  const help=(...args)=>execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],opts).toString()
  assert.match(help('--help'),/verify/)
  assert.match(help('verify','--help'),/domains/)
  assert.match(help('link','--help'),/link <id> <PR URL> <target branch> <full source commit SHA>/)
  assert.match(f.pre('az rest --method get --url https://dev.azure.com/example/_apis/projects?api-version=7.1'),/quote/i)
  assert.equal(f.pre('az rest --method get --url "https://dev.azure.com/example/_apis/projects?api-version=7.1"'),undefined)
  const sha=f.git('rev-parse','HEAD').trim()
  const plan=reviewPlan(sha,'a'.repeat(40),'standard','security','--criterion=Runs privately','--pending=R1 release')
  for(const reviewer of plan.reviewers){
    assert.match(reviewer.prompt,/required CI/)
    assert.match(reviewer.prompt,/claims/)
    assert.match(reviewer.prompt,/same file/)
  }
})


test('command builders preserve literal arguments and refuse ambiguous test targets',()=>{
  const literal=s=>execFileSync('/bin/sh',['-c','printf "%s\\n" '+s],{encoding:'utf8'}).trimEnd().split('\n')
  const url="https://example.org/a?name=O'Brien&api-version=1"
  assert.deepEqual(literal(prepare('url',url)),[url])
  assert.deepEqual(literal(quote("path /$HOME'first")) ,["path /$HOME'first"])
  assert.deepEqual(literal(prepare('unittest','python3','qa/test_launch.py','Check.test_ver')),
    ['python3','-m','unittest','discover','-s','qa','-p','test_launch.py','-k','Check.test_ver'])
  for(const python of ['python3','.venv/bin/python','/usr/bin/python3.13']){
    const suite=prepare('unittest',python,'tests/test_queue.py')
    assert.ok(testInvocation(suite))
    assert.ok(needsOutput(suite))
  }
  assert.deepEqual(literal(prepare('azure-versions','Microsoft.Network','virtualNetworks/subnets')),
    ['az','provider','show','--namespace','Microsoft.Network','--query',"resourceTypes[?resourceType=='virtualNetworks/subnets'].apiVersions[]",'-o','json'])
  for(const row of [['unittest','python3','../test.py'],['unittest','python3','test.py','x;id'],
    ['azure-versions','other','v'],['url','not a URL']])assert.throws(()=>prepare(...row))
})
test('both coordinator skills point at the actual workflow sections with a bounded first read',()=>{
  const lines=readFileSync(plugin+'workflow.md','utf8').split('\n')
  for(const kind of ['build-feature','fix-bug']){
    const skill=readFileSync(plugin+'skills/'+kind+'/SKILL.md','utf8')
    assert.match(skill,/offset 1 and limit 10 only/)
    const labels=['Start once','Preserve acceptance','Checkpoints','Discovery','Review repairs','Preparing assignments','Verification plan']
    const ranges=[...skill.split('\n').find(s=>s.startsWith('Use workflow.md ranges')).matchAll(/(\d+)-(\d+)/g)]
    assert.equal(ranges.length,labels.length)
    ranges.forEach(([,start,end],i)=>{
      assert.ok(lines[start-1].startsWith('## '+labels[i]))
      assert.ok(end-start<30)
    })
  }
})

for(const kind of ['build-feature','fix-bug'])test(kind+' permits one exact checkout-local list without widening or rewriting a native Glob',t=>{
  const {hook,cwd}=fixture(t,kind,{slash:true,tier:'simple'})
  const probe=(pattern,other={})=>hook('preflight','Glob',{pattern,...other},{agent_type:'delivery:analyst',agent_id:'analyst1'})
  assert.deepEqual(probe(cwd+'/{README.md,src/inventory.mjs,src/plan.mjs,src/preview.mjs,test/stock.test.mjs}'),{})
  for(const pattern of [cwd+'/{x,../outside}',cwd+'-sibling/{x,y}',cwd+'/{x,/etc}',cwd+'/{x,.git/config}',
    cwd+'/{src/*.js,test/*.js}',cwd+'/{'+Array.from({length:33},(_,i)=>i).join(',')+'}'])
    assert.equal(probe(pattern).permissionDecision,'deny',pattern)
  assert.equal(probe(cwd+'/{x,y}',{path:'/'}).permissionDecision,'deny')
})
