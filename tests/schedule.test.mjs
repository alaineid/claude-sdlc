import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdirSync,symlinkSync,writeFileSync,utimesSync,readdirSync,readFileSync} from 'node:fs'
import {spawn,spawnSync} from 'node:child_process'
import {weight} from '../plugins/delivery/scripts/schedule.mjs'
import {fixture,session,plugin} from './delivery-fixture.mjs'

test('scheduler accounts for runner concurrency and serial checks',()=>{
  assert.equal(weight('node --test --test-concurrency=3'),3)
  assert.equal(weight('npx jest --runInBand'),1)
  assert.equal(weight('vitest run --maxWorkers 6'),6)
  assert.equal(weight('npm run check'),1)
})

function competing(t,kind,home,limit=2,cmd='node --test --test-concurrency=2',prepare){
  const f=fixture(t,kind,{slash:true,tier:'simple'})
  f.run('implement','Check the change',cmd)
  prepare?.(f)
  f.stop('developer',{model:'claude-sonnet',effort:'high'})
  const {candidate}=f.run('verify','none')
  f.run('coverage',candidate.token,'R1|test|tests/guard.js checks access')
  f.run('final',candidate.token,'reviewer',cmd)
  const opts={cwd:f.cwd,encoding:'utf8',env:{HOME:home,PATH:process.env.PATH,DELIVERY_TEST_SLOTS:String(limit)}}
  function invoke(hook,event={},async=false){
    const e={cwd:f.cwd,session_id:session,hook_event_name:hook==='preflight'?'PreToolUse':'PostToolUse',
      tool_name:'Bash',agent_id:'tester-'+kind,agent_type:'delivery:tester',tool_use_id:f.start.id,tool_input:{command:cmd,run_in_background:true},...event}
    const args=[plugin+'hooks/'+hook+'.mjs']
    const parse=out=>JSON.parse(out||'{}').hookSpecificOutput?.permissionDecisionReason
    if(async)return new Promise((ok,fail)=>{
      const child=spawn(process.execPath,args,opts)
      let data=''
      child.stdout.on('data',s=>data+=s)
      child.once('close',code=>code?fail(Error(String(code))):ok(parse(data)))
      child.stdin.end(JSON.stringify(e))
    })
    const res=spawnSync(process.execPath,args,{...opts,input:JSON.stringify(e)})
    assert.equal(res.status,0,res.stderr)
    return parse(res.stdout)
  }
  function wait(){
    const res=spawnSync(process.execPath,[plugin+'scripts/schedule.mjs',f.start.id,session,'G1'],opts)
    assert.equal(res.status,0,res.stderr)
    return res
  }
  function schedule(...keys){
    return new Promise((resolve,reject)=>{
      const proc=spawn(process.execPath,[plugin+'scripts/schedule.mjs',f.start.id,session,...keys],opts)
      let output=''
      proc.stdout.on('data',s=>output+=s)
      proc.once('close',code=>code?reject(Error('scheduler exit '+code)):resolve(JSON.parse(output)))
    })
  }
  return {...f,candidate,invoke,wait,schedule}
}
test('two different commands and worktrees atomically share one capacity pool without sharing gate evidence',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const entries=['build-feature','fix-bug'].map(kind=>competing(t,kind,home))
  const decisions=await Promise.all(entries.map(e=>e.invoke('preflight',{},true)))
  assert.equal(decisions.filter(Boolean).length,1)
  const win=entries[decisions.findIndex(d=>!d)],other=entries.find(e=>e!==win)
  assert.match(decisions.find(Boolean),/capacity|schedule/i)
  const schedule='node "'+plugin+'scripts/schedule.mjs" '+other.start.id+' '+session+' G1 --wait'
  const probe=command=>other.invoke('preflight',{tool_input:{command}})
  assert.equal(probe(schedule),undefined)
  assert.ok(probe(schedule+' && true'))
  assert.ok(probe(schedule.replace('G1','G2')))
  assert.equal(other.run('report').checks.gates[0].attempts,0)
  const log=join(home,'test-task.output')
  writeFileSync(log,'working\n')
  win.invoke('gate-output',{tool_response:{backgroundTaskId:'test-task',backgroundOutputPath:log}})
  assert.equal(JSON.parse(other.wait().stdout).ready,false)
  writeFileSync(log,'failed test\n[exited with code 1]\n')
  assert.equal(JSON.parse(other.wait().stdout).ready,true)
  assert.equal(other.invoke('preflight'),undefined)
  assert.equal(win.run('report').checks.gates[0].status,'RESERVED')
  assert.equal(other.run('report').checks.gates[0].attempts,1)
  assert.match(other.invoke('preflight'),/reserved/)
})
test('missing launches expire, failed tools release slots and unrelated work never inherits a result',t=>{
  const home=fixture(t,'fix-bug').cwd
  const a=competing(t,'build-feature',home),b=competing(t,'fix-bug',home)
  assert.equal(a.invoke('preflight'),undefined)
  a.invoke('gate-output',{hook_event_name:'PostToolUseFailure',error:'denied'})
  assert.equal(b.invoke('preflight'),undefined)
  const dir=join(home,'.claude','delivery-v1','test-slots')
  for(const name of readdirSync(dir))utimesSync(join(dir,name),new Date(0),new Date(0))
  assert.equal(JSON.parse(a.wait().stdout).ready,true)
  assert.equal(a.run('report').checks.gates[0].status,'RESERVED')
})
test('standalone review never schedules suites or opens an implementation run',t=>{
  const f=fixture(t,'fix-bug')
  const ref=f.git('rev-parse','HEAD').trim()
  f.write('README','new')
  f.git('add','README')
  f.git('commit','-qm','new')
  const head=f.git('rev-parse','HEAD').trim()
  const names=()=>readdirSync(join(f.cwd,'.git/delivery-v1')).sort()
  const before=names()
  const result=spawnSync(process.execPath,[plugin+'scripts/review-pr.mjs',ref,head,'standard','none','--criterion=Read access'],{cwd:f.cwd,encoding:'utf8',env:{HOME:f.cwd,PATH:process.env.PATH}})
  assert.equal(result.status,0,result.stderr)
  assert.match(JSON.parse(result.stdout).reviewers[0].prompt,/coverage/i)
  assert.deepEqual(names(),before)
  assert.equal(f.git('status','--porcelain'),'')
})

test('two smaller suites share capacity, a third waits for the first terminal job',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const a=competing(t,'build-feature',home,4), b=competing(t,'fix-bug',home,4), c=competing(t,'build-feature',home,4)
  assert.equal(a.invoke('preflight'),undefined)
  assert.equal(b.invoke('preflight'),undefined)
  const path=join(home,'job.output')
  writeFileSync(path,'running\n')
  a.invoke('gate-output',{tool_response:{backgroundTaskId:'job',backgroundOutputPath:path}})
  assert.equal(JSON.parse(c.wait().stdout).free,0)
  const output=await new Promise((resolve,reject)=>{
    const waiter=spawn(process.execPath,[plugin+'scripts/schedule.mjs',c.start.id,session,'G1','--wait'],
      {cwd:c.cwd,env:{PATH:process.env.PATH,HOME:home,DELIVERY_TEST_SLOTS:'4'}})
    let text=''
    waiter.stdout.on('data',data=>text+=data)
    waiter.once('close',code=>code?reject(Error('waiter exit '+code)):resolve(text))
    setTimeout(()=>writeFileSync(path,'done\n[exited with code 0]\n'),350)
  })
  assert.deepEqual(JSON.parse(output),{capacity:4,free:2,batch:['G1'],waiting:[],ready:true})
  assert.equal(c.run('report').checks.gates[0].attempts,0)
  assert.equal(c.invoke('preflight'),undefined)
  assert.equal(JSON.parse(b.wait().stdout).batch.length,0)
})

test('simultaneous testers cannot both acquire the same batch between scheduling and launch',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const pair=['build-feature','fix-bug'].map(kind=>competing(t,kind,home))
  const result=await Promise.all(pair.map(f=>f.schedule('G1')))
  assert.equal(result.filter(x=>x.ready).length,1)
  const winner=pair[result.findIndex(x=>x.ready)],other=pair.find(f=>f!==winner)
  assert.match(other.invoke('preflight'),/capacity busy/)
  assert.equal(winner.run('report').checks.gates[0].attempts,0)
  assert.equal(other.run('report').checks.gates[0].attempts,0)
  assert.deepEqual((await winner.schedule('G1','G1')).batch,['G1'])
  assert.equal(winner.invoke('preflight'),undefined)
  assert.deepEqual((await winner.schedule('G1')).batch,[])
  assert.equal((await other.schedule('G1')).free,0)
  const path=join(home,'held-job.output')
  writeFileSync(path,'running\n')
  winner.invoke('gate-output',{tool_response:{backgroundTaskId:'held-job',backgroundOutputPath:path}})
  const waiting=other.schedule('G1','--wait')
  setTimeout(()=>writeFileSync(path,'done\n[exited with code 0]\n'),400)
  assert.deepEqual((await waiting).batch,['G1'])
  assert.equal(other.invoke('preflight'),undefined)
  for(const f of pair)assert.equal(f.run('report').checks.gates[0].attempts,1)
})

test('capacity holds expire quickly, do not leak commands and cannot be reclaimed by a stale owner',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const a=competing(t,'fix-bug',home),b=competing(t,'build-feature',home)
  assert.equal((await a.schedule('G1')).ready,true)
  const slots=join(home,'.claude/delivery-v1/test-slots')
  const names=readdirSync(slots)
  assert.equal(names.length,1)
  const file=join(slots,names[0])
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{weight:2,hold:true})
  const old=new Date(Date.now()-35000)
  utimesSync(file,old,old)
  assert.equal((await b.schedule('G1')).ready,true)
  assert.match(a.invoke('preflight'),/capacity busy/)
  assert.equal(b.invoke('preflight'),undefined)
  b.invoke('gate-output',{hook_event_name:'PostToolUseFailure',error:'denied'})
  assert.equal((await a.schedule('G1')).ready,true)
  assert.equal(a.invoke('preflight'),undefined)
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' fits a plain one-file Node suite into a busy pool and keeps the exact launch',async t=>{
    const home=fixture(t,kind).cwd
    const other=competing(t,kind,home,3)
    const f=competing(t,kind,home,3,'node --test',f=>f.write('logic.test.mjs',''))
    assert.equal(other.invoke('preflight'),undefined)
    const plan=await f.schedule('G1')
    assert.deepEqual(plan,{capacity:3,free:1,batch:['G1'],waiting:[],ready:true})
    const launch=f.run('dispatch','tester','low','Check the gate','--gate=node --test').prompt
    assert.match(launch,/G1 launch: .* && node --test\n/)
    assert.match(launch,/foreground.*120000/)
    const slots=join(home,'.claude/delivery-v1/test-slots')
    const weights=()=>readdirSync(slots).map(n=>JSON.parse(readFileSync(join(slots,n)))).sort((a,b)=>a.weight-b.weight)
    assert.deepEqual(weights(),[{weight:1,hold:true},{weight:2}])
    assert.equal(f.invoke('preflight'),undefined)
    assert.deepEqual(weights(),[{weight:1},{weight:2}])
    assert.match(f.invoke('preflight'),/already reserved/)
    assert.equal(f.run('report').checks.gates[0].attempts,1)
    assert.deepEqual((await f.schedule('G1')).batch,[])
  })
}

test('growth after a hold, including ignored files, cannot overbook capacity or spend an attempt',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const f=competing(t,'fix-bug',home,3,'node --test',f=>{
    f.write('test-sample.js','')
    f.write('.gitignore','test/\n')
    mkdirSync(join(f.cwd,'test'))
  })
  const other=competing(t,'build-feature',home,3)
  assert.equal((await f.schedule('G1')).ready,true)
  assert.equal(other.invoke('preflight'),undefined)
  f.write('test/nested.mts','')
  assert.match(f.invoke('preflight'),/capacity busy/)
  const pending=await f.schedule('G1')
  assert.deepEqual(pending.needed,{G1:2})
  assert.deepEqual(pending.batch,[])
  assert.equal(f.run('report').checks.gates[0].attempts,0)
  other.invoke('gate-output',{hook_event_name:'PostToolUseFailure',error:'denied'})
  assert.equal((await f.schedule('G1')).ready,true)
  assert.equal(f.invoke('preflight'),undefined)
  const dir=join(home,'.claude/delivery-v1/test-slots')
  assert.deepEqual(readdirSync(dir).map(name=>JSON.parse(readFileSync(join(dir,name)))),[{weight:2}])
})

test('node file estimates fail closed on uncertain discovery and reset on rebind',async t=>{
  const home=fixture(t,'build-feature').cwd
  const other=competing(t,'fix-bug',home,4)
  const f=competing(t,'build-feature',home,4,'node --test',f=>f.write('.gitignore','scratch/\n'))
  assert.equal(other.invoke('preflight'),undefined)
  const full=async()=>assert.deepEqual((await f.schedule('G1')).needed,{G1:4})
  await full()
  mkdirSync(join(f.cwd,'scratch'))
  f.write('scratch/unit.test.cjs','')
  assert.equal((await f.schedule('G1')).ready,true)
  symlinkSync(home,join(f.cwd,'scratch/link'))
  await full()
  const {candidate}=f
  f.run('rebind',candidate.token,'G1','node --test --test-concurrency=1','Use a verified serial runner')
  assert.equal((await f.schedule('G1')).ready,true)
  f.run('rebind',candidate.token,'G1','node --test --test-name-pattern=smoke','Project selector')
  await full()
})

test('two small suites cannot claim the last slot together',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const large=competing(t,'fix-bug',home,3)
  const pair=['fix-bug','build-feature'].map(kind=>competing(t,kind,home,3,'node --test',f=>f.write('test.js','')))
  assert.equal(large.invoke('preflight'),undefined)
  const plans=await Promise.all(pair.map(f=>f.schedule('G1')))
  assert.equal(plans.filter(plan=>plan.ready).length,1)
  assert.deepEqual(plans.find(plan=>!plan.ready).needed,{G1:1})
  const results=await Promise.all(pair.map(f=>f.invoke('preflight',{},true)))
  assert.equal(results.filter(Boolean).length,1)
  assert.match(results.find(Boolean),/capacity busy/)
})

// A second scheduler used to wait for the full timeout or race the first for
// its own hold. Synchronize with the actual waiting marker before releasing it.
async function queue(f){
  const dir=join(f.cwd,'.git','delivery-v1')
  const waiter=f.schedule('G1','--wait')
  const markers=()=>readdirSync(dir).filter(n=>n.startsWith(f.start.id+'.wait-'))
  for(let n=0;!markers().length && n<100;n++)await new Promise(resolve=>setTimeout(resolve,20))
  return {waiter,markers}
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' one tester wait per gate releases on capacity, no extra reservation or polls',async t=>{
    const home=fixture(t,kind).cwd
    const busy=competing(t,kind,home),f=competing(t,kind,home)
    assert.equal(busy.invoke('preflight'),undefined)
    const {waiter,markers}=await queue(f)
    const duplicate=f.schedule('G1','--wait')
    let file,data
    try{
      const preview=await f.schedule('G1')
      assert.equal(preview.waitInProgress,true)
      assert.equal(markers().length,1)
      file=join(f.cwd,'.git','delivery-v1',markers()[0])
      data=readFileSync(file)
      const repeated=await Promise.race([duplicate,new Promise(resolve=>setTimeout(resolve,2000).unref())])
      assert.deepEqual(repeated,preview)
      assert.deepEqual(repeated.batch,[])
      assert.deepEqual(repeated.waiting,['G1'])
      assert.match(repeated.next,/completion/i)
      assert.match(f.invoke('preflight'),/already waiting/i)
      assert.equal(f.run('report').checks.gates[0].attempts,0)
    }finally{
      busy.invoke('gate-output',{hook_event_name:'PostToolUseFailure',error:'denied'})
      await Promise.all([duplicate,waiter])
    }
    assert.deepEqual((await waiter).batch,['G1'])
    assert.equal(markers().length,0)
    // A stale receipt from a killed process cannot block a later launch.
    writeFileSync(file,data)
    utimesSync(file,new Date(0),new Date(0))
    assert.equal(f.invoke('preflight'),undefined)
    assert.equal(markers().length,0)
    assert.equal(f.run('report').checks.gates[0].attempts,1)
  })
  test(kind+' only the tester schedules and background is reserved for the actual suite',t=>{
    const home=fixture(t,kind).cwd
    const f=competing(t,kind,home)
    const cmd='node "'+plugin+'scripts/schedule.mjs" '+f.start.id+' '+session+' G1'
    const dispatch=f.run('dispatch','tester','low','Check the gate','--gate=node --test --test-concurrency=2')
    assert.ok(dispatch.prompt.includes(cmd+' --wait'))
    assert.match(dispatch.prompt,/foreground.*120000/)
    assert.deepEqual(f.hook('route','Agent',dispatch),{})
    const probe=opts=>f.invoke('preflight',{tool_input:{command:cmd+' --wait'},...opts})
    assert.equal(probe({}),undefined)
    assert.equal(probe({tool_input:{command:cmd}}),undefined)
    assert.match(probe({agent_type:undefined,agent_id:undefined}),/tester/)
    assert.match(probe({tool_input:{command:cmd+' --wait',run_in_background:true}}),/foreground/)
    assert.match(f.pre('ls -la ~/.claude/delivery-v1/test-slots'),/scheduler/)
    assert.match(f.hook('preflight','Read',{file_path:join(f.cwd,'.claude/delivery-v1/test-slots/example')}).permissionDecisionReason,/scheduler/)
    assert.equal(f.run('report').checks.gates[0].attempts,0)
  })
}

test('a live wait cannot reserve a changed gate',async t=>{
  const home=fixture(t,'fix-bug').cwd
  const busy=competing(t,'fix-bug',home,3),f=competing(t,'build-feature',home,3)
  assert.equal(busy.invoke('preflight'),undefined)
  const {waiter,markers}=await queue(f)
  f.run('rebind',f.candidate.token,'G1','node --test --test-concurrency=1','Use the approved serial runner')
  const changed=await waiter
  assert.equal(changed.stale,true)
  assert.deepEqual(changed.batch,[])
  assert.equal(markers().length,0)
  const slots=join(home,'.claude','delivery-v1','test-slots')
  assert.equal(readdirSync(slots).length,1)
  assert.equal(f.run('report').checks.gates[0].attempts,0)
  assert.deepEqual((await f.schedule('G1','--wait')).batch,['G1'])
})
