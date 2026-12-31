import test from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,existsSync,mkdirSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {fixture,plugin} from './delivery-fixture.mjs'
import {supportRead,finalGitRead} from '../plugins/delivery/hooks/evidence.mjs'
import {project,load,save} from '../plugins/delivery/scripts/store.mjs'

const gate='node --test',focused='node checks/harness.mjs --case=retry'
const tester=(id='tester1')=>({agent_type:'delivery:tester',agent_id:id,tool_use_id:'x'+Math.random()})
function review(t,kind,risk='low',before){
  const f=fixture(t,kind,{slash:true,tier:'simple'})
  // The fixture is its own home folder. Agent records are not project files.
  writeFileSync(join(f.cwd,'.git/info/exclude'),'.claude/\n')
  before?.(f)
  f.write('guard.ts','changed')
  f.run('implement','Guard edits',gate)
  f.stop('developer',{model:'claude-sonnet',effort:'low'})
  const {candidate}=f.run('verify','none')
  const prepared=f.run('dispatch','reviewers',risk,'Check the guard','--with-tester','--gate='+gate)
  const begin=(id='tester1')=>{
    assert.deepEqual(f.hook('route','Agent',prepared.tester),{})
    f.hook('usage','Agent',{}, {hook_event_name:'SubagentStart',agent_type:'delivery:tester',agent_id:id})
  }
  const bash=(command,id,extra)=>f.hook('preflight','Bash',{command,...extra},tester(id))
  const approve=(...more)=>{
    f.run('coverage',candidate.token,'R1|gate|G1 guard rejects an edit')
    return f.run('final',candidate.token,'reviewer',gate,...more)
  }
  const send=input=>f.hook('route','SendMessage',input)
  const native=(id,command,log)=>{
    mkdirSync(join(f.cwd,'.claude'),{recursive:true})
    f.write('.claude/'+id+'.output',log)
    f.hook('gate-output','Bash',{command,run_in_background:true},{...tester(),hook_event_name:'PostToolUse',tool_use_id:id,
      tool_response:{backgroundTaskId:id,backgroundOutputPath:join(f.cwd,'.claude/'+id+'.output')}})
  }
  const start=(id,command=gate)=>f.hook('preflight','Bash',{command,run_in_background:true},{...tester(),tool_use_id:id})
  const pause=(more={})=>f.stop('tester',{model:'claude-sonnet',effort:'low',...more})
  const sign=(footer,status='PASS')=>pause({last_assistant_message:footer.replaceAll('=?','='+status)})
  const finish=()=>f.call('finish',candidate.token,'reviewer,tester','PASS|guard.ts|G1 guard')
  // Corrects the guard after a hold and freezes the new candidate.
  const correct=()=>{
    f.run('hold',candidate.token,'Guard still accepts edits')
    f.run('revise',candidate.token,'blocker','Guard accepts edits','guard.ts|save|reject edits|check save')
    f.hook('route','Agent',f.run('dispatch','developers','low','Correct the guard').developers[0])
    f.write('guard.ts','corrected')
    f.run('resolved','F1.1','guard rejects edits')
    return f.run('verify','none').candidate
  }
  const state=()=>load(project(f.cwd),f.start.id)
  return {...f,id:f.start.id,candidate,prepared,begin,bash,approve,send,state,native,start,pause,sign,finish,correct}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' continues a tester that is still working when the reviewers approve',t=>{
    const f=review(t,kind)
    f.begin()
    assert.deepEqual(f.bash(focused),{})
    const {launch,earlyTester}=f.approve('--next=low')
    assert.equal(launch.to,'tester1')
    assert.equal(earlyTester,undefined)
    assert.match(launch.message,/finish the focused checks you planned/)
    assert.match(launch.message,/G1 launch: /)
    assert.match(launch.message,/DELIVERY [0-9a-f]{12} R1=\? G1=\?/)
    assert.doesNotMatch(launch.message,/Only G launches, schedule/)
    assert.deepEqual(f.send(launch),{})
    assert.equal(f.send({...launch,message:launch.message+' and more'}).permissionDecision,'deny')
    // Planned checks go on beside the registered command. Broad runs do not.
    assert.deepEqual(f.bash(focused),{})
    assert.equal(f.bash('npm test').permissionDecision,'deny')
    assert.equal(f.bash(gate+' --test-reporter=spec').permissionDecision,'deny')
    assert.deepEqual(f.bash(gate,'tester1',{run_in_background:true}),{})
    // Another tester never inherits the exception.
    assert.match(f.bash(focused,'tester2').permissionDecisionReason,/registered/)
  })

  test(kind+' ends the exception at the first handback and keeps it closed',t=>{
    const f=review(t,kind)
    f.begin()
    f.approve()
    assert.deepEqual(f.bash(focused),{})
    f.stop('tester',{model:'claude-sonnet',effort:'low'})
    assert.match(f.bash(focused).permissionDecisionReason,/registered/)
    // A resumed agent counts as working again, but not as an early tester.
    f.bash('pwd')
    assert.match(f.bash(focused).permissionDecisionReason,/registered/)
    const again=f.run('dispatch','tester','low','Run the pending command','--gate='+gate,'--to=tester1')
    assert.match(again.message,/Only G launches, schedule/)
  })

  test(kind+' names the working tester when final prepares nothing and never finishes without its verdict',t=>{
    const f=review(t,kind)
    f.begin()
    const {earlyTester,checks}=f.approve()
    assert.equal(earlyTester.id,'tester1')
    assert.match(earlyTester.next,/--to=tester1/)
    const finish=()=>f.call('finish',f.candidate.token,'reviewer,tester','PASS|guard.ts|G1 guard')
    assert.match(finish().stderr,/Independent tester evidence required/)
    // A report without the footer of this final round is not a verdict.
    f.stop('tester',{model:'claude-sonnet',effort:'low',last_assistant_message:'All focused checks pass.'})
    assert.match(finish().stderr,/Independent tester evidence required/)
    assert.equal(f.run('report').checks.checkId,checks.checkId)
  })

  test(kind+' still stops an early tester on a hold and starts over on a new candidate',t=>{
    const f=review(t,kind)
    f.begin()
    f.approve('--next=low')
    f.run('hold',f.candidate.token,'Guard still accepts edits')
    assert.match(f.bash(focused).permissionDecisionReason,/Confirmed blocker/)
    f.run('revise',f.candidate.token,'blocker','Guard accepts edits','guard.ts|save|reject edits|check save')
    const [developer]=f.run('dispatch','developers','low','Correct the guard').developers
    assert.deepEqual(f.hook('route','Agent',developer),{})
    f.write('guard.ts','corrected')
    f.run('resolved','F1.1','guard rejects edits')
    const {candidate}=f.run('verify','none')
    assert.equal(f.state().verification.focusing,undefined)
    // The launch belonged to the earlier candidate.
    assert.match(f.call('dispatch','tester','low','Check','--to=tester1').stderr,/still working.*Wait for its handback/)
    assert.notEqual(candidate.token,f.candidate.token)
  })
}

test('a working tester keeps the model and effort it was launched with',t=>{
  const f=review(t,'fix-bug','high')
  f.begin()
  const {launch}=f.approve('--next=low')
  assert.match(launch.problem,/works at sonnet\/high. Use --to with risk high/)
  assert.equal(f.run('dispatch','tester','high','Run the pending command','--gate='+gate,'--to=tester1').to,'tester1')
  assert.match(f.call('dispatch','tester','high','Check','--to=unknown').stderr,/identity or route changed/)
})

test('final gives no exception without a tester at work',t=>{
  const f=review(t,'fix-bug')
  const {launch,earlyTester}=f.approve('--next=low')
  assert.equal(launch.subagent_type,'delivery:tester')
  assert.equal(earlyTester,undefined)
  assert.equal(f.state().verification.focusing,undefined)
  assert.match(f.bash(focused).permissionDecisionReason,/registered/)
})

test('two testers at work leave the choice to the coordinator',t=>{
  const f=review(t,'fix-bug')
  f.begin('tester1')
  f.begin('tester2')
  const {launch}=f.approve('--next=low')
  assert.equal(launch.subagent_type,undefined)
  assert.match(launch.problem,/Testers (?=.*tester1)(?=.*tester2).* are still working.*final step is saved/)
  assert.equal(f.state().verification.final,true)
  assert.equal(f.run('dispatch','tester','low','Run it','--gate='+gate,'--to=tester2').to,'tester2')
})

test('a tester started by 1.12.0 is named, never doubled, and continues after its handback',t=>{
  const f=review(t,'fix-bug'),p=project(f.cwd)
  f.begin()
  // 1.12.0 kept neither the launch route nor the freeze time.
  for(const name of readdirSync(p.dir).filter(name=>name.includes('.early-')))rmSync(join(p.dir,name))
  const run=f.state()
  delete run.verification.frozenAt
  save(p,run)
  const {launch}=f.approve('--next=low')
  assert.equal(launch.subagent_type,undefined)
  assert.match(launch.problem,/Tester tester1 is still working.*Wait for its handback.*--to=tester1/)
  assert.deepEqual(f.bash(focused),{})
  f.stop('tester',{model:'claude-sonnet',effort:'low'})
  assert.equal(f.run('dispatch','tester','low','Run it','--gate='+gate,'--to=tester1').to,'tester1')
})

test('a tester left over from an earlier candidate gets no exception on the next one',t=>{
  const f=review(t,'fix-bug')
  f.begin('old')
  const candidate=f.correct()
  const {tester:next}=f.run('dispatch','reviewers','low','Check','--with-tester','--gate='+gate)
  assert.deepEqual(f.hook('route','Agent',next),{})
  f.hook('usage','Agent',{}, {hook_event_name:'SubagentStart',agent_type:'delivery:tester',agent_id:'new'})
  f.run('coverage',candidate.token,'R1|gate|G1 guard')
  assert.equal(f.run('final',candidate.token,'reviewer',gate,'--next=low').launch.to,'new')
  assert.deepEqual(f.state().verification.focusing,['new'])
  assert.deepEqual(f.bash(focused,'new'),{})
  assert.match(f.bash(focused,'old').permissionDecisionReason,/registered/)
})

test('a candidate frozen again without a revision leaves the earlier tester out',t=>{
  const f=review(t,'fix-bug')
  f.begin('old')
  // The review stage goes on, so only the freeze time tells the candidates apart.
  f.write('guard.ts','edited during review')
  const {candidate}=f.run('verify','none')
  assert.notEqual(candidate.token,f.candidate.token)
  f.run('coverage',candidate.token,'R1|gate|G1 guard')
  f.run('final',candidate.token,'reviewer',gate)
  assert.equal(f.state().verification.focusing,undefined)
  assert.match(f.bash(focused,'old').permissionDecisionReason,/registered/)
})

test('a tester that got the new candidate while still marked as working is continued',t=>{
  const f=review(t,'fix-bug')
  f.begin()
  f.pause()
  f.bash('pwd')
  const candidate=f.correct()
  // The task text comes first and can start with any word.
  const message=f.run('dispatch','tester','low','Cancel button: recheck the corrected guard','--gate='+gate,'--to=tester1')
  // Only the prepared message gives it the new candidate.
  for(const text of ['status','Return your findings now and end.','Please stop. The candidate was revised.'])
    assert.deepEqual(f.send({to:'tester1',message:text}),{})
  f.run('coverage',candidate.token,'R1|gate|G1 guard')
  assert.equal(readdirSync(project(f.cwd).dir).some(name=>name.includes('.early-') && readFileSync(join(project(f.cwd).dir,name),'utf8').includes('tester1')),false)
  assert.deepEqual(f.send(message),{})
  assert.equal(f.run('final',candidate.token,'reviewer',gate,'--next=low').launch.to,'tester1')
  assert.deepEqual(f.bash(focused),{})
})

test('a full freeze of the same content keeps the tester at work on it',t=>{
  const f=review(t,'fix-bug')
  f.begin()
  const again=f.run('verify','none','--full')
  assert.equal(again.candidate.token,f.candidate.token)
  assert.equal(f.approve('--next=low').launch.to,'tester1')
})

test('a wait for the user does not hide a tester started by 1.12.0',t=>{
  const f=review(t,'fix-bug'),p=project(f.cwd)
  f.begin()
  for(const name of readdirSync(p.dir).filter(name=>name.includes('.early-')))rmSync(join(p.dir,name))
  const run=f.state()
  delete run.verification.frozenAt
  save(p,run)
  f.run('stage','waiting-user')
  f.run('stage','return')
  assert.equal(f.state().timeline.filter(({stage})=>stage==='review').length,2)
  assert.match(f.approve('--next=low').launch.problem,/Tester tester1 is still working/)
})

test('pauses after a handback never reopen the exception',t=>{
  const f=review(t,'fix-bug')
  f.begin()
  const {checks}=f.approve()
  f.pause()
  const closed=()=>assert.match(f.bash(focused).permissionDecisionReason,/registered/)
  closed()
  // It is continued, starts G1 in the background and pauses for it.
  const again=()=>f.run('dispatch','tester','low','Run it','--gate='+gate,'--to=tester1').message
  assert.match(again(),/Only G launches, schedule/)
  assert.deepEqual(f.start('one'),{})
  f.native('one',gate,'running')
  f.pause()
  closed()
  assert.match(again(),/Only G launches, schedule/)
  // The same after a signed failure and a retry.
  f.native('one',gate,'failed\n[exited with code 1]\n')
  f.sign(checks.footer,'FAIL')
  f.run('retry',f.candidate.token,'G1','Port is free again')
  assert.deepEqual(f.start('two'),{})
  f.native('two',gate,'running')
  f.pause()
  closed()
})

test('a pause for its own background command is not a handback',t=>{
  const f=review(t,'fix-bug'),log=join(f.cwd,'.claude/native.output')
  f.begin()
  const job=status=>writeFileSync(log,status)
  job('testing')
  f.hook('gate-output','Bash',{command:focused,run_in_background:true},{...tester(),hook_event_name:'PostToolUse',
    tool_response:{backgroundTaskId:'native',backgroundOutputPath:log}})
  f.stop('tester',{model:'claude-sonnet',effort:'low'})
  assert.equal(f.approve('--next=low').launch.to,'tester1')
  // It pauses again after approval and still has a planned check.
  f.stop('tester',{model:'claude-sonnet',effort:'low'})
  assert.deepEqual(f.bash(focused),{})
  job('done\n[exited with code 0]\n')
  f.stop('tester',{model:'claude-sonnet',effort:'low'})
  assert.match(f.bash(focused).permissionDecisionReason,/registered/)
})

test('a signed verdict ends the exception even while a background command runs',t=>{
  const f=review(t,'fix-bug'),log=join(f.cwd,'.claude/native.output')
  f.begin()
  const {checks}=f.approve()
  writeFileSync(log,'server ready')
  f.hook('gate-output','Bash',{command:'node server.mjs',run_in_background:true},{...tester(),hook_event_name:'PostToolUse',
    tool_response:{backgroundTaskId:'native',backgroundOutputPath:log}})
  f.stop('tester',{model:'claude-sonnet',effort:'low',last_assistant_message:checks.footer.replaceAll('=?','=PARTIAL')})
  assert.match(f.bash(focused).permissionDecisionReason,/registered/)
})

test('a file left by a test tool leaves the reviewed candidate intact once it is moved away',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  f.run('coverage',token,'R1|gate|G1 guard')
  f.write('out','disassembly')
  mkdirSync(join(f.cwd,'dump dir/nested'),{recursive:true})
  f.write('dump dir/nested/a.il','a')
  const refused=f.call('final',token,'reviewer',gate)
  assert.match(refused.stderr,/only difference is new untracked files: "dump dir\/nested\/a\.il", "out"/)
  assert.match(refused.stderr,new RegExp('stray '+f.id+' '+token+" 'dump dir/nested/a\\.il' 'out'"))
  // The user's or the change's own files are never moved.
  for(const [names,reason] of [[['guard.ts'],/Not a new untracked file/],[['CLAUDE.md'],/Not a new untracked file/],
    [['../out'],/Not a new untracked file/],[['out'],/Also new since the freeze/],[[],/Name each new file/]])
    assert.match(f.call('stray',token,...names).stderr,reason)
  assert.match(f.call('stray','0'.repeat(16),'out').stderr,/current frozen candidate/)
  const {moved,scratch,candidate}=f.run('stray',token,'out','dump dir')
  assert.deepEqual(moved,['dump dir/nested/a.il','out'])
  assert.equal(candidate.token,token)
  assert.equal(readFileSync(join(scratch,'out'),'utf8'),'disassembly')
  assert.equal(existsSync(join(f.cwd,'out')),false)
  assert.equal(f.run('final',token,'reviewer',gate).verification.final,true)
  assert.match(f.call('stray',token,'out').stderr,/Nothing new/)
})

test('commands that ran beside a stray file never count for the candidate',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  const {checks:first}=f.approve()
  f.write('guard.test.mjs','// left by a tool, and found by node --test')
  assert.deepEqual(f.start('one'),{})
  f.native('one',gate,'ok\n[exited with code 0]\n')
  f.sign(first.footer)
  assert.match(f.finish().stderr,/new untracked files: "guard\.test\.mjs".*let the tester repeat the registered commands/)
  const result=f.run('stray',token,'guard.test.mjs')
  assert.deepEqual(result.rerun,['G1'])
  assert.equal(result.next,'dispatch-tester-again')
  assert.equal(result.repeated,undefined)
  assert.match(f.finish().stderr,/Independent tester evidence required.*G1=PENDING/)
  assert.deepEqual(f.start('two'),{})
  f.native('two',gate,'ok\n[exited with code 0]\n')
  // The earlier footer cannot sign the new run.
  f.sign(first.footer)
  assert.match(f.finish().stderr,/Independent tester evidence required/)
  f.sign(f.run('report').checks.footer)
  assert.equal(f.finish().status,0)
})

test('stray also drops passes that an earlier retry kept',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token,second='npm run lint'
  f.run('gates',second)
  f.run('coverage',token,'R1|gate|G1 guard rejects an edit')
  f.run('final',token,'reviewer',gate,second)
  assert.deepEqual(f.start('one'),{})
  f.native('one',gate,'ok\n[exited with code 0]\n')
  assert.deepEqual(f.start('lint',second),{})
  f.native('lint',second,'failed\n[exited with code 1]\n')
  f.sign(f.run('report').checks.footer.replace('G2=?','G2=FAIL'))
  f.run('retry',token,'G2','Lint can reach its cache again')
  assert.deepEqual(f.run('report').checks.retained,['G1'])
  f.write('out','x')
  f.run('stray',token,'out')
  const {checks}=f.run('report')
  assert.equal(checks.retained,undefined)
  assert.equal(checks.previousVerdict,undefined)
  assert.equal(checks.gates[0].status,'PENDING')
})

test('stray names a command that keeps writing into the checkout, and rebind ends it',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  f.approve()
  const round=id=>{
    assert.deepEqual(f.start(id),{})
    f.native(id,gate,'ok\n[exited with code 0]\n')
    // Test loggers often put a new number in the name.
    f.write('junit-'+id+'.xml',id)
    f.sign(f.run('report').checks.footer)
    assert.match(f.finish().stderr,/new untracked files: "junit-\w+\.xml"/)
    return f.run('stray',token,'junit-'+id+'.xml')
  }
  assert.equal(round('one').repeated,undefined)
  const {repeated,next}=round('two')
  assert.match(repeated,/keep appearing.*: junit-two\.xml.*rebind/)
  assert.equal(next,'stop-writing-into-the-checkout')
  const quiet='node --test --test-reporter=dot'
  f.run('rebind',token,'G1',quiet,'Writes no report file')
  assert.deepEqual(f.start('three',quiet),{})
  f.native('three',quiet,'ok\n[exited with code 0]\n')
  f.sign(f.run('report').checks.footer)
  assert.equal(f.finish().status,0)
})

test('stray names a file that comes back before final too',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  f.write('out','x')
  assert.equal(f.run('stray',token,'out').repeated,undefined)
  f.write('other','x')
  assert.equal(f.run('stray',token,'other').repeated,undefined)
  f.write('out','x')
  assert.match(f.run('stray',token,'out').repeated,/keep appearing.*: out\./)
})

test('stray under a hold leads back to the revision',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  f.approve()
  f.run('hold',token,'Guard still accepts edits')
  f.write('out','x')
  const revise=()=>f.call('revise',token,'blocker','Guard accepts edits','guard.ts|save|reject edits|check save')
  const refused=revise().stderr
  assert.match(refused,/and repeat this command/)
  assert.doesNotMatch(refused,/let the tester/)
  const result=f.run('stray',token,'out')
  assert.equal(result.next,'repeat-the-refused-command')
  assert.equal(result.tester,undefined)
  assert.equal(revise().status,0)
})

test('putting files back never replaces a newer one and names the folder that keeps the old one',t=>{
  const f=review(t,'fix-bug'),bin=join(f.cwd,'.claude/bin')
  const git=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim()
  f.write('a','first')
  f.write('b','old')
  // A tool writes b again as soon as it was moved away.
  mkdirSync(bin,{recursive:true})
  writeFileSync(join(bin,'git'),'#!/bin/sh\ntest -e "'+join(f.cwd,'b')+'" || printf newer > "'+join(f.cwd,'b')+'"\nexec "'+git+'" "$@"\n')
  chmodSync(join(bin,'git'),0o700)
  const {status,stderr}=spawnSync(process.execPath,[plugin+'scripts/run.mjs','stray',f.id,f.candidate.token,'a','b'],
    {cwd:f.cwd,encoding:'utf8',env:{PATH:bin+':'+process.env.PATH,HOME:f.cwd,GIT_CONFIG_NOSYSTEM:'1'}})
  assert.notEqual(status,0)
  const scratch=/They are in (.+\.stray-[0-9a-f]+)\./.exec(stderr)?.[1]
  assert.match(stderr,/could not go back because something else is there now: "b"/)
  assert.equal(readFileSync(join(scratch,'b'),'utf8'),'old')
  assert.equal(readFileSync(join(f.cwd,'b'),'utf8'),'newer')
  assert.equal(readFileSync(join(f.cwd,'a'),'utf8'),'first')
})

test('stray works during a merge and puts everything back when the candidate still differs',t=>{
  const f=review(t,'fix-bug','low',({git,write})=>{
    git('checkout','-qb','other')
    write('other.md','other')
    git('add','other.md')
    git('commit','-qm','other')
    git('checkout','-q','task')
    git('merge','-q','--no-commit','--no-ff','other')
  }),token=f.candidate.token
  assert.equal(f.candidate.merging.length,1)
  f.write('dump.log','hidden by the next file')
  f.write('.gitignore','dump.log\n')
  const refused=f.call('stray',token,'.gitignore').stderr
  assert.match(refused,/still differs.*back in place/)
  assert.equal(readFileSync(join(f.cwd,'.gitignore'),'utf8'),'dump.log\n')
  rmSync(join(f.cwd,'.gitignore'))
  assert.equal(f.run('stray',token,'dump.log').candidate.token,token)
})

test('stray never suggests or moves links',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  symlinkSync('guard.ts',join(f.cwd,'link'))
  const refused=f.call('coverage',token,'R1|gate|G1 guard').stderr
  assert.match(refused,/Changed since the freeze: "link"/)
  assert.doesNotMatch(refused,/stray/)
  assert.match(f.call('stray',token,'link').stderr,/not a regular file/)
})

test('stray refuses any other difference and names it',t=>{
  const f=review(t,'fix-bug'),token=f.candidate.token
  f.write('out','disassembly')
  f.write('guard.ts','edited after review')
  const refused=f.call('coverage',token,'R1|gate|G1 guard').stderr
  assert.match(refused,/Freeze and verify again. Changed since the freeze: "guard.ts", "out"/)
  assert.doesNotMatch(refused,/stray/)
  assert.match(f.call('stray',token,'out').stderr,/Other files changed/)
  f.write('guard.ts','changed')
  // A change to a tracked file that was clean at the freeze counts too.
  f.write('CLAUDE.md','edited')
  assert.match(f.call('stray',token,'out').stderr,/Other files changed/)
  f.git('checkout','CLAUDE.md')
  f.git('add','out')
  assert.match(f.call('stray',token,'out').stderr,/Other files changed/)
  assert.equal(readFileSync(join(f.cwd,'out'),'utf8'),'disassembly')
  assert.equal(readdirSync(project(f.cwd).dir).some(name=>name.includes('.stray-')),false)
})

test('the final tester can read archives, checksums and excluded paths but not extract or store',t=>{
  const f=review(t,'fix-bug')
  f.approve()
  writeFileSync(join(f.cwd,'outputs/pack.zip'),'PK')
  for(const command of ['unzip -l outputs/pack.zip','unzip -v outputs/pack.zip','unzip -Z1 outputs/pack.zip | head -20',
    'grep -a -o -F "PK" outputs/pack.zip','git -c core.fsmonitor=false hash-object --no-filters guard.ts CLAUDE.md',
    'git -c core.fsmonitor=false status --short --untracked-files=all -- . ":(exclude)outputs"',
    'git -c core.fsmonitor=false show --raw --abbrev=9 HEAD'])
    assert.deepEqual(f.bash(command),{},command)
  for(const command of ['unzip outputs/pack.zip','unzip -o outputs/pack.zip','unzip -l outputs/pack.zip -d outputs','unzip -p outputs/pack.zip','unzip -l',
    'git -c core.fsmonitor=false hash-object guard.ts','crc32 outputs/pack.zip','git -c core.fsmonitor=false hash-object --no-filters -w guard.ts','git -c core.fsmonitor=false hash-object --stdin','git -c core.fsmonitor=false hash-object ../pack.zip',
    'git -c core.fsmonitor=false status --short -- ":(exclude)../x"','git -c core.fsmonitor=false status --short -- ":(attr:x)src"','crc32 guard.ts > sums'])
    assert.equal(f.bash(command).permissionDecision,'deny',command)
})

test('merge parents can be read only before publication',()=>{
  const base={root:'/repo',baseline:{head:'a'.repeat(40)}}
  assert.equal(finalGitRead(base,'git rev-parse HEAD MERGE_HEAD'),true)
  assert.equal(finalGitRead({...base,phase:'ci-verified',pr:{head:'b'.repeat(40)}},'git rev-parse MERGE_HEAD'),false)
  assert.equal(finalGitRead(base,'git rev-parse FETCH_HEAD'),false)
  assert.equal(supportRead('unzip -lo a.zip'),false)
})
