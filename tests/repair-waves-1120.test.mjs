import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,readdirSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {spawn,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {active,hold,project,save} from '../plugins/delivery/scripts/store.mjs'

// A file name does not need real content. Only identity and changes matter.
function review(t,kind,files,items,{coordinated=true,...options}={}){
  const f=fixture(t,kind,{slash:coordinated,tier:'simple',...options})
  for(const file of files){
    mkdirSync(join(f.cwd,file,'..'),{recursive:true})
    f.write(file,'initial')
  }
  f.run('implement','Guard edits','node --test')
  f.stop('developer',{model:'claude-sonnet',effort:'low'})
  const {candidate}=f.run('verify','none')
  const revise=(...more)=>f.run('revise',candidate.token,'blocker','Review findings',...items,...more)
  const launch=(input,extra)=>f.hook('route','Agent',input,extra)
  return {...f,candidate,revise,launch}
}
const fix=(file,anchor='save',n='')=>file+'|'+anchor+'|correct '+anchor+n+'|check '+anchor+n
const lines=prompt=>prompt.split('\n').filter(line=>line.startsWith('Repair: ')).map(line=>line.split(' | ')[0].slice(8))

for(const kind of ['build-feature','fix-bug']){
  test(kind+' groups up to three code corrections in one file and keeps one observation for each',t=>{
    const {revise,run,call,write,launch}=review(t,kind,['src/save.ts'],
      ['a','b','c','d'].map(anchor=>fix('src/save.ts',anchor)))
    const {repair,next}=revise()
    assert.deepEqual(repair.batch,['F1.1','F1.2','F1.3'])
    assert.equal(next,'dispatch-one-repair')
    assert.equal(repair.waiting,1)
    const worker=run('dispatch','developer','low','Correct the save path')
    assert.deepEqual(lines(worker.prompt),repair.batch)
    assert.match(worker.prompt,/one result per ID/)
    assert.deepEqual(launch(worker),{})
    assert.match(call('resolved','F1.1','a ok','b ok','c ok').stderr,/unchanged/)
    write('src/save.ts','three corrections')
    assert.match(call('resolved','F1.1','a ok').stderr,/one distinct/)
    assert.match(call('resolved','F1.1','same','F1.2','same','F1.3','c ok').stderr,/distinct/)
    // One failed check leaves only that correction open. It needs a new edit.
    const partial=run('resolved','F1.1','a ok','F1.3','c ok')
    assert.equal(partial.repair.completed,2)
    assert.equal(partial.repair.current.id,'F1.2')
    assert.match(call('resolved','F1.2','b ok').stderr,/unchanged/)
    write('src/save.ts','second attempt')
    assert.equal(run('resolved','F1.2','b ok').repair.current.id,'F1.4')
    assert.match(call('resolved','F1.4','d ok').stderr,/unchanged/)
    write('src/save.ts','last correction')
    assert.equal(run('resolved','F1.4','d ok').next,'refreeze-and-review')
    assert.equal(run('verify','none').progress.round,2)
  })

  test(kind+' lets developers repair different files at once and records them in any order',t=>{
    const {revise,run,call,write,launch}=review(t,kind,['a.ts','b.py','docs.md'],
      [fix('a.ts'),fix('b.py'),fix('docs.md')])
    const revision=revise()
    assert.equal(revision.next,'dispatch-ready-repairs')
    assert.deepEqual(revision.repair.ready.map(set=>set.path),['a.ts','b.py','docs.md'])
    const {developers,repairLaunch}=run('dispatch','developers','low','Correct the assigned file')
    assert.match(repairLaunch,/one turn/)
    assert.deepEqual(developers.map(({prompt})=>lines(prompt)),[['F1.1'],['F1.2'],['F1.3']])
    assert.match(developers[1].prompt,/Other developers own \["a\.ts","docs\.md"\]/)
    // Nobody was assigned F1.2, so an edit there cannot count yet.
    write('b.py','edited too early')
    assert.match(call('resolved','F1.2','b ok').stderr,/Current repair is F1\.1.*no developer/)
    for(const input of developers)assert.deepEqual(launch(input),{})
    assert.match(call('dispatch','developers','low','Correct the assigned file').stderr,/Already assigned: F1\.1, F1\.2, F1\.3/)
    write('docs.md','described')
    const first=run('resolved','F1.3','docs ok')
    assert.equal(first.next,'await-assigned-repairs')
    assert.equal(first.repair.completed,1)
    assert.match(call('verify','none').stderr,/F1\.1/)
    write('a.ts','corrected')
    // The edit made before F1.2 was launched never counts as its fix.
    assert.match(call('resolved','F1.1','a ok','F1.2','b ok').stderr,/F1\.2 target unchanged.*Nothing was recorded/)
    write('b.py','corrected')
    assert.equal(run('resolved','F1.1','a ok','F1.2','b ok').next,'refreeze-and-review')
    assert.equal(run('verify','none').progress.round,2)
  })

  test(kind+' records nothing when one repair in a joint result is unchanged',t=>{
    const {revise,run,call,write,launch}=review(t,kind,['a.ts','b.ts'],[fix('a.ts'),fix('b.ts')])
    revise()
    for(const input of run('dispatch','developers','low','Correct it').developers)launch(input)
    write('a.ts','corrected')
    assert.match(call('resolved','F1.1','a ok','F1.2','b ok').stderr,/F1\.2 target unchanged.*Nothing was recorded/)
    assert.equal(run('report').repair.completed,0)
    for(const bad of [['F1.1','a ok','F1.2'],['F1.1','F1.2','a ok','b ok'],['F1.1','a ok','F1.1','again'],['F1.1','a ok','F9.9','b ok']])
      assert.ok(call('resolved',...bad).status,bad.join(' '))
    assert.equal(run('report').repair.completed,0)
  })

  test(kind+' returns the next developer inputs with the step and keeps the step when preparation fails',t=>{
    const {revise,run,call,write,launch}=review(t,kind,['a.ts','b.ts'],[fix('a.ts'),fix('b.ts')])
    assert.match(call('revise','x','blocker','y','z','--next=urgent').stderr,/--next=low/)
    const revision=revise('--next=low','--task=Correct the assigned file','--gate=node --test')
    assert.equal(revision.launch.developers.length,2)
    for(const input of revision.launch.developers){
      assert.match(input.prompt,/G1: node --test|No registered G command/)
      assert.deepEqual(launch(input),{})
    }
    write('a.ts','corrected')
    // Both are assigned, so there is nobody to start yet.
    const waiting=run('resolved','F1.1','a ok','--next=low')
    assert.equal(waiting.next,'await-assigned-repairs')
    assert.equal(waiting.launch,undefined)
    const extended=run('extend',fix('c.ts'),fix('d.ts'),'--next=low','--evidence=relative.txt')
    assert.match(extended.launch.problem,/The extend step is saved/)
    assert.equal(extended.repair.total,4)
    assert.equal(run('dispatch','developers','low','Correct it').developers.length,2)
  })

  test(kind+' prepares focused testing beside review and keeps registered commands for final',t=>{
    const {run,call,hook,candidate,stop}=review(t,kind,['a.ts'],[])
    const {reviewers,tester}=run('dispatch','reviewers','low','Check the guard','--with-tester','--gate=node --test')
    assert.ok(reviewers.length)
    assert.equal(tester.subagent_type,'delivery:tester')
    assert.match(tester.prompt,/Do not run G1 before final: node --test/)
    assert.match(tester.prompt,/Do not sign off yet/)
    assert.doesNotMatch(tester.prompt,/G1 launch|schedule\.mjs/)
    for(const input of [...reviewers,tester])assert.deepEqual(hook('route','Agent',input),{})
    const early=command=>hook('preflight','Bash',{command,run_in_background:true},{agent_type:'delivery:tester',agent_id:'tester1',tool_use_id:'x'})
    assert.equal(early('node --test').permissionDecision,'deny')
    stop('tester',{model:'claude-sonnet',effort:'low'})
    run('coverage',candidate.token,'R1|gate|G1 guard rejects an edit')
    const approvers=reviewers.map(input=>input.subagent_type.slice(9)).join(',')
    const final=run('final',candidate.token,approvers,'node --test','--next=low','--to=tester1')
    assert.equal(final.launch.to,'tester1')
    assert.match(final.launch.message,/G1 launch: /)
    assert.deepEqual(hook('route','SendMessage',final.launch),{})
    assert.match(call('dispatch','reviewers','low','Check','--with-tester').stderr,/Review is complete/)
  })

  test(kind+' prepares reviewers and tester when freezing and stops both on a hold',t=>{
    const {run,call,write,revise,launch}=review(t,kind,['a.ts'],[fix('a.ts')])
    launch(revise('--next=low').launch.developers[0])
    write('a.ts','corrected')
    run('resolved','F1.1','a ok')
    const frozen=run('verify','none','--next=low','--with-tester','--gate=node --test')
    assert.ok(frozen.launch.reviewers.length && frozen.launch.tester)
    run('hold',frozen.candidate.token,'Guard still accepts edits')
    assert.match(call('dispatch','reviewers','low','Check','--with-tester').stderr,/hold/)
  })
}

test('compiled files in one area take turns while other files continue',t=>{
  const {revise,run,write,launch}=review(t,'build-feature',['plugins/A.cs','plugins/B.cs','workers/C.cs','web/d.ts'],
    ['plugins/A.cs','plugins/B.cs','workers/C.cs','web/d.ts'].map(file=>fix(file)))
  assert.deepEqual(revise().repair.ready.flatMap(set=>set.ids),['F1.1','F1.3','F1.4'])
  for(const input of run('dispatch','developers','low','Correct it').developers)launch(input)
  write('plugins/A.cs','corrected')
  const {repair,next}=run('resolved','F1.1','A ok')
  assert.equal(next,'dispatch-one-repair')
  assert.deepEqual(repair.ready,[{ids:['F1.2'],path:'plugins/B.cs'},{ids:['F1.3'],path:'workers/C.cs',assigned:true},{ids:['F1.4'],path:'web/d.ts',assigned:true}])
})

test('at most four developers repair at once',t=>{
  const files=Array.from({length:6},(_,i)=>'f'+i+'.ts')
  const {revise,run,call,write,launch}=review(t,'fix-bug',files,files.map(file=>fix(file)))
  revise()
  const {developers}=run('dispatch','developers','low','Correct it')
  assert.equal(developers.length,4)
  for(const input of developers)launch(input)
  assert.match(call('dispatch','developers','low','Correct it').stderr,/Already assigned/)
  write('f2.ts','corrected')
  run('resolved','F1.3','ok')
  assert.deepEqual(run('dispatch','developers','low','Correct it').developers.map(({prompt})=>lines(prompt)),[['F1.5']])
})

test('a developer launch must carry exactly one ready assignment',t=>{
  const {revise,run,launch,call}=review(t,'fix-bug',['a.ts','b.ts'],[fix('a.ts'),fix('b.ts'),fix('b.ts','save','2')])
  revise()
  const one=run('dispatch','developer','low','Correct it'),two=run('dispatch','developer','low','Correct it','--repair=F1.2')
  assert.deepEqual([lines(one.prompt),lines(two.prompt)],[['F1.1'],['F1.2']])
  assert.match(call('dispatch','developer','low','Correct it','--repair=F1.3').stderr,/F1\.1, F1\.2/)
  const reason=prompt=>launch({...one,prompt}).permissionDecisionReason
  assert.match(reason(one.prompt.replace('F1.1','F1.3')),/Assign only F1\.1 or F1\.2\. Copy/)
  assert.match(reason(one.prompt.replace('correct save','correct anything')),/Copy the prompt/)
  assert.match(reason(one.prompt+'\n'+two.prompt.split('\n')[2]),/one assignment/)
  assert.match(reason(one.prompt+'\n'+'x'.repeat(2400)),/characters\. Shorten/)
  // A refused launch leaves no receipt, so the repair is still offered.
  assert.equal(run('dispatch','developers','low','Correct it').developers.length,2)
})

test('parallel developers keep separate inspection limits',t=>{
  const {revise,run,write,launch,hook,cwd}=review(t,'build-feature',['a.ts','b.ts'],[fix('a.ts'),fix('b.ts')])
  revise()
  const {developers}=run('dispatch','developers','low','Correct it')
  const transcript=join(cwd,'session.jsonl')
  mkdirSync(join(cwd,'session','subagents'),{recursive:true})
  developers.forEach((input,i)=>{
    launch(input)
    writeFileSync(join(cwd,'session','subagents','agent-dev'+i+'.jsonl'),
      [{type:'attachment',agentId:'dev'+i},{type:'user',agentId:'dev'+i,message:{role:'user',content:input.prompt}}].map(row=>JSON.stringify(row)).join('\n')+'\n')
  })
  const read=(agent_id,more={})=>hook('preflight','Bash',{command:'cat a.ts'},{agent_type:'delivery:developer',agent_id,transcript_path:transcript,...more})
  write('a.ts','corrected')
  for(let i=0;i<16;i++)assert.notEqual(read('dev1').permissionDecision,'deny')
  // Another developer's edit does not hide that this one is stuck.
  assert.match(read('dev1').permissionDecisionReason,/F1\.2 reached 16/)
  for(let i=0;i<18;i++)assert.equal(read('dev0').permissionDecision,undefined)
  // Without a readable assignment, progress on any open target is enough.
  for(let i=0;i<18;i++)assert.equal(read('dev2',{transcript_path:undefined}).permissionDecision,undefined)
})

test('a delivery already in progress continues without launch receipts',t=>{
  const {revise,run,call,write,cwd,start}=review(t,'fix-bug',['a.md','b.ts'],
    [fix('a.md','one'),fix('a.md','two'),fix('b.ts')])
  revise()
  const path=join(cwd,'.git/delivery-v1',start.id+'.json')
  const old=JSON.parse(readFileSync(path))
  delete old.repairPlan
  writeFileSync(path,JSON.stringify(old))
  assert.equal(readdirSync(join(cwd,'.git/delivery-v1')).some(name=>name.includes('.repair-')),false)
  write('a.md','both')
  assert.equal(run('resolved','F1.1','one ok','two ok').repair.current.id,'F1.3')
  assert.match(call('resolved','F1.3','b ok').stderr,/unchanged/)
  write('b.ts','corrected')
  assert.equal(run('resolved','F1.3','b ok').next,'refreeze-and-review')
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' keeps finished parallel fixes through a resume and a corrected check',t=>{
    const {revise,run,call,write,launch,cwd}=review(t,kind,['a.ts','b.py','c.md'],[fix('a.ts'),fix('b.py'),fix('c.md')])
    const {launch:{developers}}=revise('--next=low')
    for(const input of developers)assert.deepEqual(launch(input),{})
    write('b.py','finished')
    // A corrected check on the same file keeps the edit that was already made.
    run('retarget','F1.2',fix('b.py','save',' again'))
    const id=run('report').run.id
    const resumed=JSON.parse(spawnSync(process.execPath,[plugin+'scripts/run.mjs','resume',kind,'another-session',id],{cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}).stdout)
    assert.equal(resumed.resume,true)
    const state=run('report').repair
    assert.equal(state.assigned,undefined)
    assert.match(state.inspect,/^F1\.2 changed since an earlier developer started/)
    // The finished one needs inspection, so only the untouched ones start again.
    const next=run('dispatch','developers','low','Correct the assigned file')
    assert.deepEqual(next.developers.map(({prompt})=>lines(prompt)),[['F1.1'],['F1.3']])
    assert.equal(next.inspect,'F1.2')
    assert.match(next.earlier,/F1\.1, F1\.3 had a developer before/)
    write('a.ts','finished')
    const both=run('resolved','F1.1','a ok','F1.2','b ok')
    assert.equal(both.repair.completed,2)
    write('c.md','finished')
    assert.equal(run('resolved','F1.3','c ok').next,'refreeze-and-review')
  })

  test(kind+' corrects an assignment before launch and never exceeds four developers',t=>{
    const files=['a.md','b.md','c.md','d.md','e.md','f.md']
    const {revise,run,call,write,launch}=review(t,kind,files,files.map(file=>fix(file)))
    revise()
    // The launch check refuses a registered command. Retarget can correct that first.
    run('retarget','F1.3','c.md|save|correct save|compare the example')
    const {developers}=run('dispatch','developers','low','Correct the assigned file')
    assert.equal(developers.length,4)
    const extra=run('dispatch','developer','low','Correct the assigned file','--repair=F1.5')
    for(const input of developers)assert.deepEqual(launch(input),{})
    assert.match(launch(extra).permissionDecisionReason,/4 developers already have repairs/)
    assert.match(call('dispatch','developer','low','Correct the assigned file','--repair=F1.6').stderr,/4 developers already have repairs/)
    assert.match(run('report').repair.assigned,/F1\.1, F1\.2, F1\.3, F1\.4.*--repair/)
    write('a.md','corrected')
    const first=run('resolved','F1.1','a ok')
    assert.equal(first.next,'dispatch-one-repair')
    assert.deepEqual(launch(extra),{})
    // Each recorded result describes its own check, also across calls.
    write('b.md','corrected')
    assert.match(call('resolved','F1.2','a ok').stderr,/already belongs to F1\.1/)
    assert.equal(run('resolved','F1.2','b ok').repair.completed,2)
  })
}

test('two spellings of one file and root build files never get parallel developers',t=>{
  const {revise,write,cwd}=review(t,'fix-bug',['src/a.md','main.go','util.go','app/x.go','lib/y.go','z.py'],
    ['src/a.md','main.go','util.go','app/x.go','lib/y.go','z.py'].map(file=>fix(file)))
  const ready=revise().repair.ready.map(set=>set.path)
  assert.deepEqual(ready,['src/a.md','main.go','z.py'])
  if(!existsSync(join(cwd,'SRC/A.md')))return
  write('src/a.md','again')
  const other=review(t,'fix-bug',['src/a.md'],[fix('src/a.md','one'),fix('src/A.md','two')])
  assert.equal(other.revise().next,'dispatch-one-repair')
})

test('the largest generated group still passes the launch check',t=>{
  const items=['one','two','three'].map((anchor,i)=>'a.md|'+anchor+'|'+'x'.repeat(265)+i+'|'+'y'.repeat(235)+i)
  const {revise,launch}=review(t,'fix-bug',['a.md','b.md','c.md'],[...items,fix('b.md'),fix('c.md')])
  const {repair,launch:{developers}}=revise('--next=standard')
  assert.equal(repair.batch.length,3)
  assert.ok(repair.prompt.length>1550)
  for(const input of developers){
    assert.ok(input.prompt.length<=2400)
    assert.deepEqual(launch(input),{})
  }
  assert.match(developers[0].prompt,/Edit only your/)
})

test('overlapping commands on one run take turns and lose nothing',async t=>{
  const {revise,run,write,launch,cwd,candidate}=review(t,'fix-bug',['a.md','b.md'],[fix('a.md'),fix('b.md')])
  for(const input of revise('--next=low').launch.developers)launch(input)
  write('a.md','corrected')
  write('b.md','corrected')
  const id=run('report').run.id
  const start=(...args)=>new Promise(done=>{
    const child=spawn(process.execPath,[plugin+'scripts/run.mjs',args[0],id,...args.slice(1)],{cwd,env:{...process.env,HOME:cwd}})
    child.on('close',done)
  })
  const codes=await Promise.all([start('resolved','F1.1','a ok'),start('extend',fix('c.md')),start('resolved','F1.2','b ok')])
  assert.deepEqual(codes,[0,0,0])
  const {repair}=run('report')
  assert.deepEqual([repair.total,repair.completed,repair.current.id],[3,2,'F1.3'])
  // A lock left by a stopped process never blocks the next command.
  const dir=join(cwd,'.git','delivery-v1')
  assert.ok(!existsSync(join(dir,id+'.lock')))
  writeFileSync(join(dir,id+'.lock'),String(spawnSync(process.execPath,['-e','']).pid))
  assert.equal(run('extend',fix('d.md')).repair.total,4)
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' closes a fix that was finished before the update and keeps the other targets strict',t=>{
    const {revise,run,call,write,launch,cwd}=review(t,kind,['a.md','b.md'],[fix('a.md'),fix('b.md')])
    revise()
    // Earlier versions saved the list without a plan and kept no receipts.
    const p=project(cwd),state=active(p)[0]
    delete state.repairPlan
    save(p,state)
    write('a.md','finished')
    write('b.md','stray')
    assert.match(run('report').repair.inspect,/^F1\.1 changed/)
    const {developers,inspect}=run('dispatch','developers','low','Correct the assigned file')
    assert.deepEqual([developers.map(({prompt})=>lines(prompt)),inspect],[[['F1.2']],'F1.1'])
    assert.deepEqual(launch(developers[0]),{})
    assert.match(call('resolved','F1.2','b ok').stderr,/target unchanged/)
    // A new developer for the first one does not hide the finished edit either.
    assert.deepEqual(launch(run('dispatch','developer','low','Correct the assigned file','--repair=F1.1')),{})
    assert.equal(run('resolved','F1.1','a ok').repair.completed,1)
  })

  test(kind+' resolves a finished group together after one check is corrected',t=>{
    const files=['a.md|one|fix one|check one','a.md|two|fix two|check two','a.md|three|fix three|check three']
    const {revise,run,call,write,launch}=review(t,kind,['a.md','b.md'],files)
    const {launch:{developers}}=revise('--next=low')
    assert.deepEqual(launch(developers[0]),{})
    write('a.md','all three')
    const {repair}=run('retarget','F1.2','a.md|second|fix two|a better check')
    assert.deepEqual(repair.batch,['F1.1','F1.2','F1.3'])
    assert.ok(call('resolved','F1.1','one ok').status)
    assert.equal(run('resolved','F1.1','one ok','two ok','three ok').next,'refreeze-and-review')
  })
}

test('waiting commands replace an abandoned lock one at a time',async t=>{
  const {cwd}=review(t,'fix-bug',['a.md'],[fix('a.md')])
  const p=project(cwd),id='0123456789',lock=join(p.dir,id+'.lock'),count=join(cwd,'count')
  const script=[`import {hold} from ${JSON.stringify(new URL('../plugins/delivery/scripts/store.mjs',import.meta.url).href)}`,
    "import {readFileSync,writeFileSync,existsSync} from 'node:fs'",
    `while(!existsSync(${JSON.stringify(join(cwd,'go'))}));`,
    `const release=hold({dir:${JSON.stringify(p.dir)}},'${id}'),n=Number(readFileSync(${JSON.stringify(count)},'utf8'))`,
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);writeFileSync(${JSON.stringify(count)},String(n+1));release()`].join('\n')
  const gone=spawnSync(process.execPath,['-e','']).pid
  for(let round=0;round<6;round++){
    rmSync(join(cwd,'go'),{force:true})
    writeFileSync(count,'0')
    writeFileSync(lock,String(gone))
    const all=Array.from({length:6},()=>new Promise(done=>spawn(process.execPath,['--input-type=module','-e',script]).on('close',done)))
    await new Promise(done=>setTimeout(done,250))
    writeFileSync(join(cwd,'go'),'')
    assert.deepEqual(await Promise.all(all),[0,0,0,0,0,0])
    assert.equal(readFileSync(count,'utf8'),'6')
    assert.ok(!existsSync(lock) && !existsSync(lock+'.stale'))
  }
  // A reused process ID does not keep a very old lock alive. A recent one waits.
  writeFileSync(lock,String(process.pid))
  assert.throws(()=>hold(p,id,100),/still changing this run/)
  const old=new Date(Date.now()-86400000)
  utimesSync(lock,old,old)
  hold(p,id,100)()
  assert.ok(!existsSync(lock))
})
