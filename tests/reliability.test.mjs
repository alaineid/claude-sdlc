import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {observation} from '../plugins/delivery/scripts/acceptance.mjs'
import {project,save} from '../plugins/delivery/scripts/store.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
test('zero skip and failure counts keep the tester observation and handoff, without concealing gaps',()=>{
  function parse(note){
    return observation('HANDOFF Summary\nLIVE R10|DEV run 248|'+note+'\nDELIVERY 0123 R10=PASS',{R10:'PASS'})
  }
  const good='Approved referrals were stored and incomplete submits refused. 22 tests OK, '
  for(const suffix of ['none skipped','0 skipped','zero skipped','no tests skipped','no tests were skipped','0 failed, 0 skipped','skipped: 0','failed: 0','no failures']){
    const text=good+suffix
    assert.equal(parse(text).live?.R10.result,text,suffix)
    assert.equal(parse(text).handoff,'Summary')
  }
  for(const bad of ['none skipped, 1 failed','10 skipped','1.0 skipped','1 skipped','no tests passed','skipped: 01',
    'skipped: 0.5','22 failed','failed: 1','failed: 0 of 5, pending','failed: 0 but not run','failed','skipped','pending','not verified',
    'none skipped but another test was skipped','zero failures, 3 failures','0 passed','none skipped','0 skipped','test was not executed','PASS, none skipped','0 tests run','0 tests, none skipped','passed: 0, none skipped','no tests were executed','1 failure, none skipped'])
    assert.equal(parse(bad).live,undefined,bad)
})

test('probe optional Python tools with the chosen interpreter without importing tools',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'delivery optional tools '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  writeFileSync(join(cwd,'sample_check.py'),'raise RuntimeError("must not import")')
  const env={...process.env,PYTHONPATH:cwd}
  const probe=(...names)=>execFileSync('python3',[root+'scripts/python-tools.py',...names],{cwd,env,stdio:'pipe',encoding:'utf8'})
  assert.deepEqual(probe('sample_check','absent_tool_87ac2','ast'),'sample_check available\nabsent_tool_87ac2 unavailable\nast available\n')
  assert.throws(()=>probe('sample_check.submodule'),/top-level/)
})

function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'delivery reliability '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  execFileSync('git',['init','-q','-b','topic'],{cwd})
  writeFileSync(join(cwd,'file.cs'),'x')
  const p=project(cwd)
  const run={kind,root:p.root,id:'cafecafe12',session:'example-session',workflowVersion:7,phase:'review',
    work:{gates:['other']},verification:{final:true,attempts:[1]},tier:'standard'}
  save(p,run)
  return (input,role='delivery:tester',tool_name='Bash')=>{
    const event={cwd,session_id:run.session,agent_type:role||undefined,agent_id:role?'agent':undefined,
      tool_name,tool_input:typeof input==='string'?{command:input}:input}
    const out=execFileSync(process.execPath,[root+'hooks/preflight.mjs'],{input:JSON.stringify(event),encoding:'utf8'})
    if(!out)return ''
    const result=JSON.parse(out).hookSpecificOutput
    assert.equal(result.permissionDecision,'deny')
    assert.equal(result.updatedInput,undefined)
    return result.permissionDecisionReason
  }
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' permits verified literal inspection without losing ownership of the suite',t=>{
    const probe=fixture(t,kind)
    assert.equal(probe('grep -rnIiE "abc|xyz" . --include="*.cs" --exclude-dir=bin'),'')
    assert.equal(probe('rg -n "abc" file.cs'),'')
    for(const command of ['grep x file.cs && npm test','grep x . > data','npm test','grep x $(npm test)','grep --pre=cmd x file.cs','rg --pre foo x file.cs'])
      assert.ok(probe(command),command)
    assert.match(probe('grep -rn "x" file.cs missing.cs'),/Glob/)
    assert.match(probe({file_path:'missing.cs'},'delivery:analyst','Read'),/Glob/)
    assert.equal(probe({file_path:'file.cs'},'delivery:analyst','Read'),'')
    assert.equal(probe({file_path:'missing.cs'},'other:reviewer','Read'),'')
    assert.equal(probe({pattern:'x',glob:'*.{cs,ts}'},'delivery:reviewer','Grep'),'')
  })
  test(kind+' detects the actual shell failure patterns before execution',t=>{
    const probe=fixture(t,kind)
    for(const role of ['','delivery:developer']){
      for(const n of [60,120,200])
        assert.match(probe('grep -rnoIE ".{0,'+n+'}needle.{0,'+n+'}" file.cs',role),/context/i)
      assert.equal(probe('grep -nF ".{0,100}needle" file.cs',role),'')
      assert.match(probe('grep -rn "x" . --include=*.cs -l; cat file.cs',role),/quote/i)
      assert.equal(probe('grep -rn "x" . --include="*.cs" -l; cat file.cs',role),'')
      assert.match(probe('az pipelines build list --org https://dev.azure.com/example --query-order QueueTimeDesc',role),/ci-watch/)
      assert.match(probe('az devops invoke --org https://dev.azure.com/example --area test --resource runs --route-parameters project=X --query-parameters buildUri=vstfs:///Build/Build/42',role),/ci-watch/)
      assert.equal(probe('az pipelines build show --id 41',role),'')
      assert.equal(probe('az devops invoke --area test --resource runs --route-parameters project=X runId=17',role),'')
    }
  })
}
