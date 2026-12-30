import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='scoped-dispatch'
const build='dotnet build plugins/App.sln --configuration Release --no-incremental -warnaserror'
const check='npm --prefix app run typecheck'
const lint='npm --prefix app run lint'

function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'delivery dispatch '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[root+'scripts/run.mjs',...args],opts))
  const {id,beforeImplement}=run('start',kind,session,'standard','local','none','form','submit')
  assert.match(beforeImplement,/baseline checks before implement/)
  const {gateOwner}=run('implement',id,'Use the existing fixture',build,check,lint)
  assert.match(gateOwner,/Independent tester only after final/)
  function dispatch(body,role='developer',sid=session){
    const prompt='Risk: high\nRead this guide first using Read: "'+root+'superpowers/verification.md"\n'+body
    const input=JSON.stringify({cwd,session_id:sid,tool_name:'Agent',
      tool_input:{prompt,subagent_type:'delivery:'+role,model:role==='tester'?'sonnet':'opus',effort:'high'}})
    const out=execFileSync(process.execPath,[root+'hooks/route.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput.permissionDecisionReason:undefined
  }
  return {dispatch,run,id}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' catches reserved checks before a developer launches',t=>{
    const {dispatch,run,id}=fixture(t,kind)
    const explain=dispatch('Local checks, the only ones allowed, from the working directory: `'+check+'`, `'+lint+'`.')
    assert.match(explain,/G2.*G3.*tester/)
    assert.doesNotMatch(explain,/npm|typecheck|lint/)
    for(const assignment of ['Local check, the only one allowed: `'+build+'` from the checkout.',build,
      'Build it. Then run `'+build+'`.', 'Checks:\n- '+build, 'Run: '+build, 'Verify with '+build+'.'])
      assert.match(dispatch(assignment),/G1.*tester/,assignment)
    assert.match(dispatch('Local commands: '+check+', '+lint),/G2.*G3/)
    assert.match(dispatch('Run `cd app && npm run typecheck`'),/G2/)
    const frozen=run('verify',id,'none')
    const {repair}=run('revise',id,frozen.candidate.token,'blocker','wrong output','form.js|submit|handle stale values|'+lint)
    assert.match(dispatch(repair.prompt),/G3.*retarget/)
    assert.doesNotMatch(JSON.stringify(run('report',id)),/dotnet build/)
  })
  test(kind+' keeps tester-only restrictions, focused selections and unrelated sessions intact',t=>{
    const {dispatch}=fixture(t,kind)
    for(const note of [
      'Do not run `'+check+'`. Use the fixture.',
      'Tester only: `'+build+'`.',
      'Leave `'+lint+'` to the tester.',
      'The tester runs `'+check+'`.',
      '`'+check+'` is reserved for the tester.',
      'Run `npm test -- select`. Do not run `'+lint+'`.',
      'CI-only checks: `'+build+'`.',
      'Previous check failed with `'+check+'`.',
      'Run `'+lint+' -- src/file.ts`.',
      'Run `npm --prefix api run typecheck`.',
      'Run `npm run typecheck`.',
      'Skip these checks:\n- `'+check+'`\n- `'+lint+'`'
    ])assert.equal(dispatch(note),undefined,note)
    assert.equal(dispatch('Run `'+check+'`','tester'),undefined)
    assert.equal(dispatch('Run `'+check+'`','developer','other-session'),undefined)
  })
}

test('each search-capable role has single-glob guidance in its own instructions',()=>{
  for(const file of readdirSync(root+'agents')){
    const doc=readFileSync(root+'agents/'+file,'utf8')
    if(!/^tools: .*Grep/m.test(doc))continue
    assert.match(doc,/one simple glob/i,file)
    assert.match(doc,/brace lists/i,file)
  }
})
