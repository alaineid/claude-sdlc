import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync,mkdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {reviewPlan} from '../plugins/delivery/scripts/review-pr.mjs'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='run-fixture-1234'
function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'delivery run '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:cwd,TMPDIR:tmpdir(),GIT_CONFIG_NOSYSTEM:'1'}}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],opts)
  const write=(path,text)=>writeFileSync(join(cwd,path),text)
  git('init','-qb','task')
  mkdirSync(join(cwd,'outputs'))
  write('CLAUDE.md','1. **'+'\x60outputs/\x60'+'** contains generated files. Never edit them by hand.\n2. **\x60src/\x60** is ordinary code.')
  write('outputs/core.xml','base')
  git('add','.')
  git('commit','-qm','base')
  const cli=(...args)=>spawnSync(process.execPath,[plugin+'scripts/run.mjs',...args],opts)
  const start=JSON.parse(cli('start',kind,session,'standard','local','none','Add guard','Guard rejects edits').stdout)
  const call=(op,...args)=>cli(op,start.id,...args)
  const run=(...args)=>{
    const res=call(...args)
    assert.equal(res.status,0,res.stderr)
    return JSON.parse(res.stdout)
  }
  function hook(name,tool_name,tool_input,more={}){
    const input=JSON.stringify({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name,tool_input,permission_mode:'auto',...more})
    return JSON.parse(execFileSync(process.execPath,[plugin+'hooks/'+name+'.mjs'],{...opts,input})||'{}').hookSpecificOutput??{}
  }
  const pre=(command,more)=>hook('preflight','Bash',{command},more).permissionDecisionReason
  const post=(command,tool_response,extra)=>hook('observe','Bash',{command},{hook_event_name:'PostToolUse',tool_response,...extra})
  return {cwd,git,start,call,run,hook,pre,post,write}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' prepares routes, validates discovery and binds reviewer continuation to observed scope',t=>{
    const {cwd,run,call,hook,write}=fixture(t,kind)
    const analyst=run('dispatch','analyst','low','Find the guard')
    assert.equal(analyst.model,'haiku')
    assert.equal(analyst.effort,'low')
    assert.deepEqual(hook('route','Agent',analyst),{})
    assert.match(call('dispatch','architect','high','Where? Why?').stderr,/one question/)
    run('implement','add the guard')
    write('app','a')
    const {candidate}=run('verify','none')
    const a=run('dispatch','reviewer','standard','Review all')
    const transcript=join(cwd,'.git','agent-abc.jsonl')
    writeFileSync(transcript,JSON.stringify({sessionId:session,agentId:'abc',type:'user',message:{role:'user',content:a.prompt}}))
    hook('usage','Agent',{}, {hook_event_name:'SubagentStop',agent_type:a.subagent_type,agent_id:'abc',
      agent_transcript_path:transcript,last_assistant_message:'Reviewed',model:'claude-opus',effort:'high'})
    const again=()=>run('dispatch','reviewer','standard','Check change','--to=abc')
    assert.ok(again().message.includes(candidate.token))
    assert.ok(!again().message.includes('Guard rejects edits'))
    assert.deepEqual(hook('route','SendMessage',again()),{})
    const old=again()
    run('acceptance','request','R1|live|Confirm against real records')
    assert.equal(hook('route','SendMessage',old).permissionDecision,'deny')
    assert.match(again().message,/real records/)
    assert.ok(call('dispatch','reviewer','high','Check change','--to=abc').status)
  })

  test(kind+' enforces project generated paths and exact observed export across freeze and drift',t=>{
    const {cwd,start,call,run,pre,post,hook,write}=fixture(t,kind)
    assert.deepEqual(start.protectedPaths,['outputs'])
    run('implement','code')
    for(const command of ['cp x outputs/core.xml','mv outputs/core.xml x','sed -i s/a/b/ outputs/core.xml','echo x > outputs/core.xml'])
      assert.match(pre(command),/generated/i,command)
    for(const command of ['cat outputs/core.xml','git diff -- outputs','git restore -- outputs/core.xml','cp outputs/core.xml temp','echo x > outputs2/core.xml'])
      assert.equal(pre(command),undefined,command)
    const edit={file_path:join(cwd,'outputs/core.xml')}
    assert.equal(hook('preflight','Edit',edit).permissionDecision,'deny')
    assert.equal(hook('preflight','Write',edit,{session_id:'another'}).permissionDecision,undefined)
    const cmd='node tools/export.js'
    assert.ok(call('generate','cp x outputs/core.xml','outputs/core.xml').status)
    run('generate',cmd,'outputs/core.xml')
    assert.equal(pre(cmd),undefined)
    write('outputs/core.xml','export')
    assert.equal(pre(cmd),undefined)
    post(cmd,{exitCode:1})
    assert.match(call('verify','none').stderr,/export|generated/i)
    post(cmd,{stdout:'',exitCode:0})
    run('verify','none')
    write('outputs/core.xml','trimmed')
    assert.match(call('verify','none').stderr,/export|generated/i)
    write('outputs/extra.xml','other')
    post(cmd,{exitCode:0})
    assert.match(call('verify','none').stderr,/extra.xml/)
  })

  test(kind+' shares crash evidence, keeps totals and avoids re-running an unchanged baseline',t=>{
    const {run,call,post,pre,hook}=fixture(t,kind)
    const cmd='mono tools/xunit.console.exe Tests.dll'
    post(cmd+' -class A',undefined,{hook_event_name:'PostToolUseFailure',error:'Exit code 1 test failed'})
    assert.equal(pre(cmd+' -method B'),undefined)
    assert.match(hook('preflight','Glob',{path:'missing',pattern:'*.js'}).permissionDecisionReason,/path/i)
    const fix=cmd+' -parallel none -noshadow -noappdomain'
    post(cmd+' -class A',undefined,{hook_event_name:'PostToolUseFailure',error:'Exit code 134\nhandle.c:271 assertion failed'})
    assert.match(pre(cmd+' -method B',{agent_type:'delivery:developer'}),/crash/i)
    assert.equal(pre(fix+' -class B'),undefined)
    assert.match(pre(fix+' -quiet'),/totals/i)
    post(fix,{exitCode:0,stdout:'Tests 12, Failures 0'})
    assert.match(pre(fix+' -verbose'),/baseline/)
    assert.equal(pre(fix+' -class B'),undefined)
    assert.match(run('dispatch','developer','standard','Fix the guard').prompt,/-noappdomain/)
    assert.match(run('dispatch','tester','standard','Verify the guard').prompt,/12 tests/)
    assert.match(run('dispatch','tester','standard','Verify the guard').prompt,/-noappdomain/)
    run('implement','code','node --version')
    assert.match(call('implement','code').stderr,/gate/i)
    assert.equal(run('handoff').run.work.gateCount,1)
    const search=hook('preflight','Grep',{pattern:'name',glob:'{a,b}/*.{js,ts}'})
    assert.deepEqual(search.updatedInput,{pattern:'name',glob:'{a/*.js,a/*.ts,b/*.js,b/*.ts}'})
    assert.equal(search.permissionDecision,undefined)
    const hint=hook('observe','mcp__Claude_Browser__browser_batch',{},{
      hook_event_name:'PostToolUse',tool_response:'x'.repeat(65000)})
    assert.match(hint.additionalContext,/bounded/i)
    assert.ok(hint.additionalContext.length<600)
  })

  test(kind+' keeps external follow-ups distinct from required downstream evidence',t=>{
    const {run,call,hook}=fixture(t,kind)
    assert.ok(call('dependency','R9','followup','AB#3','Unknown').status)
    run('dependency','R1','followup','AB#3','Verify customer identity after delivery')
    run('dependency','R1','required','AB#4','Use a real case after deployment')
    run('implement','code')
    const out=run('verify','none')
    assert.deepEqual(out.checks.liveRequired,['R1'])
    assert.match(out.reviewBrief,/AB#3/)
    assert.match(out.reviewBrief,/AB#4/)
    assert.equal(run('handoff').run.dependencies.length,2)
    const {token}=out.candidate
    const {checks}=run('final',token,'reviewer')
    const verdict=prefix=>hook('usage','Agent',{}, {hook_event_name:'SubagentStop',agent_type:'delivery:tester',
      agent_id:'tester',last_assistant_message:prefix+'DELIVERY '+checks.checkId+' R1=PASS SCOPE=PASS'})
    verdict('')
    assert.equal(run('handoff').checks.rows[0].status,'LIVE')
    assert.ok(call('finish',token,'reviewer,tester','PASS|local|mock').status)
    verdict('LIVE R1|DEV run 21|Only mocked identity checks passed\n')
    assert.ok(call('finish',token,'reviewer,tester','PASS|local|mock').status)
    verdict('LIVE R1|DEV run 22|Customer updated their own record and another account was refused\n')
    assert.equal(run('finish',token,'reviewer,tester','PASS|guard|DEV run 22').phase,'complete')
  })
}
test('removing unexpected output by hand cannot turn a failed export into valid proof',t=>{
  const {run,call,post,write,cwd}=fixture(t,'build-feature')
  run('implement','export')
  const cmd='node tools/export.js'
  run('generate',cmd,'outputs/core.xml')
  write('outputs/core.xml','correct')
  write('outputs/extra.xml','unexpected')
  assert.match(post(cmd,{exitCode:0}).additionalContext,/extra.xml/)
  rmSync(join(cwd,'outputs/extra.xml'))
  assert.match(call('verify','none').stderr,/extra.xml/)
})

test('required additions are consolidated before editing and missing compiled inputs surface before launch',t=>{
  const {run,call,hook,write}=fixture(t,'fix-bug')
  const result=run('implement','code','mono tools/xunit.console.exe build/App.Tests.dll')
  assert.deepEqual(result.missingInputs.G1,[['build/App.Tests.dll']])
  write('ops.md','setup')
  const {candidate:{token}}=run('verify','none')
  hook('usage','Agent',{}, {hook_event_name:'SubagentStop',agent_type:'delivery:reviewer',
    agent_id:'r',last_assistant_message:'Ops-gap: ops.md|Confirm cleanup'})
  assert.match(call('revise',token,'required','manual','guide.md|setup|add missing steps|compare').stderr,/consolidate/i)
  run('revise',token,'required','manual','ops.md|setup|add missing steps|compare')
})
test('review-pr includes provenance, pending verification and bounded evidence in every assignment',()=>{
  const plan=reviewPlan('a'.repeat(40),'b'.repeat(40),'high','data,security',
    '--criterion=Guard all writes','--pending=R1 requires AB#123')
  for(const a of plan.reviewers){
    assert.match(a.prompt,/AB#123/)
    assert.match(a.prompt,/generated/i)
    assert.match(a.prompt,/totals/i)
    assert.match(a.prompt,/bounded/i)
    assert.match(a.prompt,/consolidat/i)
    assert.ok(a.model && a.effort)
  }
})
test('hooks preserve complete agent inputs and never repair an unverified assignment',t=>{
  const {hooks}=JSON.parse(readFileSync(plugin+'hooks/hooks.json'))
  for(const [name,tool,script] of [['PreToolUse','Edit','preflight'],['PreToolUse','NotebookEdit','preflight'],
    ['PostToolUseFailure','Bash','observe'],['PostToolUse','mcp__Claude_Browser__browser_batch','observe']])
    assert.ok(hooks[name].some(entry=>new RegExp(entry.matcher).test(tool)&&entry.hooks.some(h=>h.command.includes(script))))
  const {run,hook}=fixture(t,'build-feature')
  const plan=run('dispatch','analyst','low','Find the guard')
  assert.equal(hook('route','Agent',plan).updatedInput,undefined)
  const {effort,...input}=plan
  for(const changed of [{...input,model:'opus'},{...input,prompt:'Risk: low'}, {...input,effort:'high'}]){
    const result=hook('route','Agent',changed)
    assert.equal(result.updatedInput,undefined)
    assert.equal(result.permissionDecision,'deny')
  }
  assert.equal(hook('route','Agent',input,{session_id:'different'}).permissionDecision,'deny')
})
