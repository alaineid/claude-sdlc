import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,readFileSync,rmSync,statSync,writeFileSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const suite='/usr/bin/python3 -m unittest discover -s checks -p "test_*.py"'
const quiet=suite.replace('discover','discover -b')
const sid='local-e2e-fixture'
function fixture(t,kind='fix-bug'){
  const home=mkdtempSync(join(tmpdir(),'delivery gates '))
  const cwd=join(home,'repo')
  mkdirSync(cwd)
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:home,PATH:process.env.PATH,TMPDIR:tmpdir(),PYTHONDONTWRITEBYTECODE:'1'}}
  const git=(...args)=>execFileSync('git',args,opts)
  git('init','-q','-b','task')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  function bash(command,role='delivery:tester',background=true,id='task1'){
    const input=JSON.stringify({hook_event_name:'PreToolUse',session_id:sid,cwd,agent_type:role,
      agent_id:role?'test-agent':undefined,tool_use_id:id,tool_name:'Bash',tool_input:{command,run_in_background:background,description:'Support: collecting evidence'}})
    const out=execFileSync(process.execPath,[root+'hooks/preflight.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput.permissionDecisionReason:undefined
  }
  const {id}=run('start',kind,sid,'standard','default','none','Untracked change','behavior')
  mkdirSync(join(cwd,'checks'))
  writeFileSync(join(cwd,'.gitignore'),'out/\n')
  const release=(...cmds)=>{
    const {candidate:{token}}=run('verify',id,'none')
    return {token,...run('final',id,token,'reviewer',...cmds)}
  }
  function record(command,id='task1',call=id){
    const path=join(home,id+'.output')
    const input=JSON.stringify({hook_event_name:'PostToolUse',session_id:sid,cwd,agent_type:'delivery:tester',
      agent_id:'test-agent',tool_use_id:call,tool_name:'Bash',tool_input:{command,run_in_background:true},
      tool_response:{backgroundTaskId:id,backgroundOutputPath:path}})
    execFileSync(process.execPath,[root+'hooks/gate-output.mjs'],{...opts,input})
    return path
  }
  function sign(checkId,session=sid){
    const input=JSON.stringify({hook_event_name:'SubagentStop',session_id:session,cwd,agent_type:'delivery:tester',
      agent_id:'test-agent',last_assistant_message:'DELIVERY '+checkId+' R1=PASS G1=PASS SCOPE=PASS'})
    execFileSync(process.execPath,[root+'hooks/usage.mjs'],{...opts,input})
  }
  return {cwd,opts,call,run,bash,id,release,record,sign}
}

for(const kind of ['fix-bug','build-feature'])test(kind+' catches missing package inputs before a launch and keeps the failed suite output',t=>{
  const {cwd,opts,run,call,bash,id,release,record}=fixture(t,kind)
  writeFileSync(join(cwd,'checks/test_library.py'),[
    'from pathlib import Path','import unittest, sys',
    'ROOT = Path(__file__).resolve().parents[1]',
    "BINARY = next((path for path in (ROOT / f'out/{configuration}/library.dll'",
    "   for configuration in ('Release', 'Debug')) if path.is_file()),",
    "   ROOT / 'out/Debug/library.dll')",
    'class Package(unittest.TestCase):',
    '    def test_export(self):',
    "        self.assertTrue(BINARY.is_file(), 'Build the package first')",
    "        print('x'*70000)",
    "        self.fail('private failure at end of log')"
  ].join('\n'))
  writeFileSync(join(cwd,'checks/test_worker.py'),[
    'from pathlib import Path','import unittest',
    'ROOT = Path(__file__).resolve().parents[1]',
    "BINARY = ROOT / 'out/Release/worker.dll'",
    'class Worker(unittest.TestCase):',
    '    def test_package(self):',
    "        self.assertTrue(BINARY.is_file(), 'Build it first')"
  ].join('\n'))
  const setup=run('implement',id,'Two compiled dependencies',suite)
  assert.match(JSON.stringify(setup.missingInputs),/library\.dll/)
  assert.match(JSON.stringify(setup.missingInputs),/worker\.dll/)
  assert.notEqual(call('gates',id,quiet).status,0)
  const {token,checks}=release(suite)
  assert.equal(checks.output.G1.run_in_background,true)
  const command=suite
  for(const role of ['','delivery:developer','delivery:tester']){
    assert.match(bash(quiet+' > /tmp/out 2>&1',role),/G1/)
    assert.match(bash(suite+' | tail -20',role),/G1/)
  }
  assert.equal(bash(quiet.replace('test_*.py','test_worker.py'),''),undefined)
  assert.match(bash(command),/worker\.dll/)
  assert.equal(run('report',id).checks.gates[0].attempts,0)
  mkdirSync(join(cwd,'out/Release'),{recursive:true})
  for(const file of ['worker','library'])writeFileSync(join(cwd,'out/Release',file+'.dll'),'fake')
  assert.match(bash(suite,'delivery:tester',false),/output/i)
  assert.match(bash(suite+" > '/tmp/wrong' 2>&1"),/G1/)
  assert.equal(bash(command),undefined)
  const path=record(command)
  const result=spawnSync('/bin/sh',['-c',command],opts)
  assert.equal(result.status,1)
  writeFileSync(path,result.stdout+result.stderr,{mode:0o600})
  const log=readFileSync(path,'utf8')
  assert.ok(log.length>70000)
  assert.match(log,/private failure at end of log/)
  assert.match(log,/Ran 2 tests/)
  assert.equal(statSync(path).mode & 0o077,0)
  assert.match(bash(command),/already/)
  const report=run('report',id)
  assert.equal(report.checks.gates[0].attempts,1)
  assert.doesNotMatch(JSON.stringify(report),/private failure|unittest discover/)
  assert.equal(report.checks.output.G1.path,path)
  const again=run('retry',id,token,'G1','corrected setup',quiet).checks
  assert.notEqual(again.output.G1.path,path)
  assert.equal(bash(quiet,'delivery:tester',true,'task2'),undefined)
  assert.notEqual(record(quiet,'task2'),path)
  assert.match(bash(suite,''),/G1/)
  assert.equal(readFileSync(path,'utf8'),log)
})

test('manual build prerequisites are literal checkout files checked before reservation',t=>{
  const {cwd,id,run,call,release,bash}=fixture(t)
  run('implement',id,'Use an ignored fixture','node --version')
  for(const input of ['../outside','/tmp/file','.git/config','a*','x/../out','./demo'])
    assert.notEqual(call('requires',id,'G1',input).status,0,input)
  assert.notEqual(call('requires',id,'G3','out/data').status,0)
  run('requires',id,'G1','out/data')
  release('node --version')
  assert.match(bash('node --version'),/out\/data/)
  assert.equal(run('report',id).checks.gates[0].attempts,0)
  mkdirSync(join(cwd,'out'))
  symlinkSync(join(cwd,'.gitignore'),join(cwd,'out/data'))
  assert.match(bash('node --version'),/out\/data/)
  rmSync(join(cwd,'out/data'))
  writeFileSync(join(cwd,'out/data'),'ok')
  assert.equal(bash('node --version'),undefined)
  assert.equal(run('report',id).checks.gates[0].attempts,1)
})

test('registered variants remain tester-only after rebind and cannot steal a focused check',t=>{
  const {id,run,call,bash,release}=fixture(t)
  run('implement',id,'runner','node -v','npm test')
  const {token}=release('node -v','npm test')
  assert.notEqual(call('rebind',id,token,'G1','npm --silent test','same target').status,0)
  run('rebind',id,token,'G1',suite,'correct runner')
  assert.match(bash(quiet+' 2>&1',''),/G1/)
  assert.match(bash('npm --silent test','delivery:developer'),/G2/)
  assert.equal(bash('npm test -- one.test.ts','delivery:developer'),undefined)
  assert.equal(bash('node -v',''),undefined)
  assert.equal(run('report',id).checks.gates[0].attempts,0)
})

test('a denied launch, missing log or unrelated background task cannot turn a reservation into a pass',t=>{
  const {id,run,bash,release,record,sign,call}=fixture(t)
  run('implement',id,'test output','node --test')
  const {token,checks}=release('node --test')
  const done=['finish',id,token,'reviewer,tester','PASS|code|tested']
  assert.equal(bash('node --test'),undefined)
  sign(checks.checkId)
  assert.match(call(...done).stderr,/G1=MISSING/)
  const wrong=record('node --test','different','different')
  writeFileSync(wrong,'unrelated')
  assert.equal(run('report',id).checks.output.G1.path,undefined)
  const path=record('node --test')
  writeFileSync(path,'')
  sign(checks.checkId)
  assert.match(call(...done).stderr,/G1=MISSING/)
  writeFileSync(path,'tests completed')
  assert.notEqual(call(...done).status,0)
  sign(checks.checkId)
  assert.equal(run(...done).phase,'complete')
})

test('resuming an unchanged signed suite after task log expiry keeps the original launch',t=>{
  const {id,run,bash,release,record,sign}=fixture(t)
  run('implement',id,'test output','node --test')
  const {token,checks}=release('node --test')
  assert.equal(bash('node --test'),undefined)
  const path=record('node --test')
  writeFileSync(path,'tests completed')
  sign(checks.checkId)
  rmSync(path)
  const next=sid+'-next'
  const resumed=run('resume','fix-bug',next,id)
  assert.ok(resumed.preserved)
  assert.deepEqual(run('report',id).checks.retained,['G1'])
  sign(checks.checkId,next)
  assert.equal(run('report',id).checks.gates[0].attempts,1)
  assert.equal(run('finish',id,token,'reviewer,tester','PASS|code|tested').phase,'complete')
})
