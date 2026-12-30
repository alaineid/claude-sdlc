import test from 'node:test'
import {execFileSync,spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,writeFileSync,readdirSync,statSync} from 'node:fs'
import {fixture,session,plugin} from './delivery-fixture.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'
import {monitorAdvice} from '../plugins/delivery/scripts/monitor.mjs'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const gate='node --test',task='Check grouping'
function freeze(t,kind,domains='none'){
  const f=fixture(t,kind,{slash:true,tier:'simple',criterion:'Group supplied records'})
  f.run('implement',task,gate)
  f.stop('developer',{model:'sonnet',effort:'low'})
  const {candidate}=f.run('verify',domains)
  return {...f,candidate}
}
function complete(t,kind){
  const f=freeze(t,kind)
  f.run('coverage',f.candidate.token,'R1|test|group.test.js empty and populated groups')
  f.run('final',f.candidate.token,'reviewer',gate)
  return f
}
const inline='node --input-type=module -e "console.log(42)"'
for(const kind of ['build-feature','fix-bug']){
  test(kind+' final tester accepts only the exact prepared initial and continuation messages',t=>{
    const f=complete(t,kind)
    const dispatch=(...options)=>f.run('dispatch','tester','low',task,'--gate='+gate,...options)
    const launch=dispatch()
    const send=prompt=>f.hook('route','Agent',{...launch,prompt})
    assert.deepEqual(send(launch.prompt),{})
    for(const body of [launch.prompt.replace('focused reruns.','focused reruns except one script.'),
      launch.prompt+'\nRun another comparison',launch.prompt.replace(gate,'node -e "extra()"'),launch.prompt.split('\n').slice(0,2).join('\n')+'\n'+task])
      assert.match(send(body).permissionDecisionReason,/exact returned/)
    const p=project(f.cwd)
    const receipt=readdirSync(p.dir).find(name=>name.includes('.tester-'))
    assert.equal(statSync(join(p.dir,receipt)).size,0)
    const follow=message=>f.hook('route','SendMessage',{to:'tester1',message})
    f.hook('usage','Agent',{}, {hook_event_name:'SubagentStart',agent_type:'delivery:tester',agent_id:'tester1'})
    assert.equal(follow('Run a new script').permissionDecision,'deny')
    assert.deepEqual(follow('stop'),{})
    f.stop('tester',{model:'sonnet',effort:'low'})
    const old=dispatch('--to=tester1')
    assert.deepEqual(follow(old.message),{})
    assert.equal(follow(old.message+' more tests').permissionDecision,'deny')
    assert.equal(follow(launch.prompt).permissionDecision,'deny')
    const run=load(p,f.start.id)
    run.verification.checkId='replaced'
    save(p,run)
    assert.equal(send(launch.prompt).permissionDecision,'deny')
    assert.equal(follow(old.message).permissionDecision,'deny')
  })

  test(kind+' prevents relabeling unregistered final scripts while keeping evidence reads and scheduled gates',t=>{
    const f=complete(t,kind)
    const pre=(command,description='Support: collect log')=>f.hook('preflight','Bash',
      {command,description,run_in_background:true},{agent_type:'delivery:tester',agent_id:'tester1',tool_use_id:'test-'+command.length})
    assert.equal(pre(inline,'Run my extra test').permissionDecision,'deny')
    for(const cmd of [inline,'node comparison.js','python3 -c "print(1)"','sh check.sh','npm run check:extra',
      'node --version && node extra.js','cat log | node','./probe','node --test extra.js'])
      assert.equal(pre(cmd).permissionDecision,'deny',cmd)
    for(const cmd of ['node --version','pwd','git -c core.fsmonitor=false diff --stat HEAD','head -n 20 output.txt'])
      assert.deepEqual(pre(cmd),{},cmd)
    const inspect='node "'+plugin+'scripts/inspect.mjs" search src "Project(" "*.ts" "*.js"'
    const diff='git -c core.fsmonitor=false diff HEAD -- src/config.cs "docs/file name.md"'
    for(const cmd of ['cmp -l a.dll b.dll','diff -rq -x bin -x obj src docs','shasum -a 256 a.dll b.dll'])
      assert.deepEqual(pre(cmd),{},cmd)
    for(const cmd of ['cmp -l a.dll b.dll && node other.js','diff --from-file=code a b','shasum -a 256 a | node'])
      assert.equal(pre(cmd).permissionDecision,'deny',cmd)
    for(const cmd of [inspect,diff])assert.deepEqual(pre(cmd,'Read scoped evidence'),{})
    for(const cmd of [inspect+' && node other.js',inspect.replace('Project(','$(node extra.js)'),
      inspect.replace('inspect.mjs','other.mjs'),diff+' ../outside',diff+' --output=foo',diff+' | node'])
      assert.equal(pre(cmd).permissionDecision,'deny',cmd)
    assert.equal(f.run('report').checks.gates[0].attempts,0)
    assert.deepEqual(pre(gate,'Run G1'),{})
    assert.equal(pre(gate).permissionDecision,'deny')
  })

  test(kind+' shares one exact candidate assignment without duplicating evidence and rejects changed packets',t=>{
    const f=freeze(t,kind,'security,ui')
    const evidence=join(f.cwd,'.git','review.patch')
    writeFileSync(evidence,'sanitized hunks')
    const ask=(...extra)=>f.run('dispatch','reviewers','low',task,'--evidence='+evidence,...extra).reviewers
    const agents=ask(),full=ask('--inline')
    assert.equal(agents.length,3)
    const path=JSON.parse(agents[0].prompt.match(/^Shared scope: (".*")$/m)[1])
    assert.equal(statSync(path).mode&0o077,0)
    const data=readFileSync(path,'utf8')
    for(const [i,a] of agents.entries()){
      assert.ok(data.includes(full[i].prompt.split('\n').slice(2).join('\n')))
      assert.ok(data.includes(evidence) && data.includes(f.candidate.token))
      assert.ok(a.prompt.includes(path) && a.prompt.length<full[i].prompt.length)
      assert.deepEqual(f.hook('route','Agent',a),{})
      assert.deepEqual(f.hook('route','Agent',full[i]),{})
      assert.equal(f.hook('route','Agent',{...a,prompt:a.prompt.replace(f.candidate.token,'wrong')}).permissionDecision,'deny')
    }
    writeFileSync(path,data+'unexpected')
    for(const a of agents)assert.equal(f.hook('route','Agent',a).permissionDecision,'deny')
    assert.ok(ask('--inline').every(a=>a.prompt.includes(evidence)))
  })

  test(kind+' records monitor selection atomically with fresh readback, never enabling a watcher via link',t=>{
    const f=fixture(t,kind),p=project(f.cwd),run=load(p,f.start.id)
    const head=f.git('rev-parse','HEAD').trim(),url='https://github.com/org/project/pull/12'
    Object.assign(run,{phase:'complete',scope:'pr',candidate:{token:'abcd1234',branch:'task',head},
      evidence:[{status:'PASS',implementation:'guard',check:'Tests passed'}]})
    save(p,run)
    assert.match(monitorAdvice(run),/Skip monitor/)
    assert.match(monitorAdvice({...run,tickets:[{access:'both'}]}),/--monitor=manual/)
    const order=f.run('pr-agent').prompt.match(/^PR-ORDER .+$/m)[0]
    f.stop('pr-assistant',{model:'haiku',effort:'low',last_assistant_message:order})
    const {body}=f.run('pr-text','--agent')
    const path=join(p.dir,'snapshot.json')
    const args=['link',url,'main',head]
    for(const extra of [['--monitor=auto'],['--monitor=manual','--monitor=native'],['--unknown'],['--pr-facts=relative']])
      assert.ok(f.call(...args,...extra).status)
    writeFileSync(path,JSON.stringify({url,head,base:'main',body,status:'OPEN',isDraft:true}))
    const options=['--monitor=manual','--pr-facts='+path]
    assert.ok(f.call(...args,...options).status)
    assert.equal(load(p,run.id).monitor,undefined)
    writeFileSync(path,JSON.stringify({url,head,base:'main',body,status:'OPEN',isDraft:false}))
    const out=f.run(...args,...options)
    assert.equal(out.monitor,'manual')
    assert.equal(out.prSync.status,'verified')
    assert.equal(load(p,run.id).monitor,'manual')
    assert.ok(f.call(...args,'--monitor=native').status)
  })
}

test('compact review-pr preserves independent routes, exact revisions, exceptions and source data with no test, monitoring or file writes',t=>{
  const f=fixture(t,'build-feature'),extra={session_id:session+'-read'}
  f.hook('approval','',{}, {...extra,prompt:'/review-pr 17',hook_event_name:'UserPromptSubmit'})
  const status=f.git('status','--porcelain','-uall')
  const dir=project(f.cwd).dir,before=readdirSync(dir)
  const args=['1'.repeat(40),'2'.repeat(40),'standard','api','--criterion=Group records','--agreement=R1 valid inputs','--pending=R1 deploy']
  const full=reviewPlan(...args),compact=reviewPlan(...args,'--compact')
  assert.equal(compact.reviewers.length,2)
  for(const [i,a] of compact.reviewers.entries()){
    const {prompt,...route}=a,{prompt:old,...expected}=full.reviewers[i]
    assert.deepEqual(route,expected)
    assert.ok(prompt.length<old.length)
    for(const text of [args[0],args[1],'Group records','R1 valid inputs','R1 deploy','No edits, tests, servers'])assert.ok(prompt.includes(text))
    assert.deepEqual(f.hook('route','Agent',a,extra),{})
    assert.equal(f.hook('route','Agent',{...a,subagent_type:'delivery:tester'},extra).permissionDecision,'deny')
  }
  assert.match(compact.report,/Skip duplicate tables/)
  for(const command of [inline,'node --test','node extra.js'])assert.equal(f.hook('preflight','Bash',{command,description:'Support: evidence'},extra).permissionDecision,'deny')
  assert.deepEqual(readdirSync(dir),before)
  assert.equal(f.git('status','--porcelain','-uall'),status)
})

test('bounded evidence searches accept a literal basename and a quoted list of extensions',t=>{
  const f=fixture(t,'fix-bug')
  f.write('sample_a.js','check evidence')
  f.write('sample_b.ts','check evidence')
  f.write('sample_c.md','check evidence')
  const search=[plugin+'scripts/inspect.mjs','search','.','check evidence']
  const count=pattern=>JSON.parse(execFileSync(process.execPath,[...search,pattern],{cwd:f.cwd})).matches.length
  assert.equal(count('sample_a.js'),1)
  assert.equal(count('*.{js,ts}'),2)
  for(const value of ['../sample_a.js','*.{js,../ts}','*.{ts,js,}','--help',':(glob)*'])
    assert.notEqual(spawnSync(process.execPath,[...search,value],{cwd:f.cwd}).status,0)
})
