import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='feedback-fixture'
function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'delivery-feedback-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',stdio:'pipe',env:{PATH:process.env.PATH,HOME:cwd}}
  execFileSync('git',['init','-qb','feature'],opts)
  const write=(name,text)=>writeFileSync(join(cwd,name),text)
  write('main.ts','case one')
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[root+'scripts/run.mjs',...args],opts))
  const start=run('start',kind,session,'standard','local','none','task','working')
  const role=kind==='build-feature'?'analyst':'diagnostician'
  function hook(tool_name,tool_input,agent='',extra={}){
    const event={cwd,session_id:session,hook_event_name:'PreToolUse',tool_name,tool_input,
      ...(agent?{agent_id:'worker',agent_type:'delivery:'+agent}:{}),...extra}
    const name={PostToolUse:'discovery',SubagentStop:'usage'}[event.hook_event_name]??
      (tool_name==='Agent'||tool_name==='SendMessage'?'route':'preflight')
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input:JSON.stringify(event)})
    if(out){const result=JSON.parse(out);return result.hookSpecificOutput??result}
  }
  return {hook,role,write,run,start,id:start.id,cwd}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' PR formatting is limited to approved publication and tracked after finish',t=>{
    const {hook,id,run,cwd}=fixture(t,kind)
    const checkpoint=join(cwd,'.git','delivery-v1',id+'.json')
    const record=JSON.parse(readFileSync(checkpoint))
    const dispatch={subagent_type:'delivery:pr-assistant',model:'haiku',effort:'low',
      prompt:'Risk: low\nRead this guide first using Read: "'+root+'superpowers/pr.md"\nPrepare the PR'}
    assert.equal(hook('Agent',dispatch)?.permissionDecision,'deny')
    for(const phase of ['ready-to-publish','complete']){
      writeFileSync(checkpoint,JSON.stringify({...record,phase}))
      assert.equal(hook('Agent',dispatch)?.permissionDecision,'deny')
      writeFileSync(checkpoint,JSON.stringify({...record,phase,scope:'pr'}))
      assert.equal(hook('Agent',dispatch),undefined)
      assert.match(hook('Agent',{...dispatch,model:'opus'}).permissionDecisionReason,/model=haiku and effort=low/)
      assert.equal(hook('Agent',{...dispatch,effort:'medium'}).permissionDecision,'deny')
      assert.equal(hook('Agent',dispatch,'',{session_id:'unrelated'}).permissionDecision,'deny')
    }
    hook('',{},'pr-assistant',{hook_event_name:'SubagentStop',model:'haiku',effort:'low'})
    assert.equal(run('report',id).agents.at(-1)?.role,'pr-assistant')
  })
  test(kind+' flags combined security and public API decisions independently of tier',t=>{
    const {run,start}=fixture(t,kind)
    assert.equal(start.routingAdvice,undefined)
    const task=run('start',kind,'fixture-high','standard','default','security,api','task','behavior')
    assert.match(task.routingAdvice,/Risk: high/)
    assert.equal(task.tier,'standard')
  })
  test(kind+' budgets coordinator discovery and reuses successful searches only',t=>{
    const {hook,role,run,start,id}=fixture(t,kind)
    const query={pattern:'needle',glob:'*.ts'}
    hook('Grep',query,role,{hook_event_name:'PostToolUse',tool_response:{numFiles:1}})
    assert.match(hook('Grep',query)?.permissionDecisionReason??'',/reuse/i)
    assert.equal(hook('Grep',query,role),undefined)
    for(const command of ['node "'+root+'scripts/inspect.mjs" search . needle "*.ts"','git -c core.fsmonitor=false grep -F needle']){
      hook('Bash',{command},role,{hook_event_name:'PostToolUse',tool_response:{exit_code:0}})
      assert.match(hook('Bash',{command})?.permissionDecisionReason??'',/reuse/i)
    }
    assert.equal(hook('Grep',query,'',{session_id:'unrelated'}),undefined)
    assert.equal(hook('Read',{file_path:'main.ts'}),undefined)
    const failed={pattern:'missing'}
    hook('Grep',failed,role,{hook_event_name:'PostToolUse',tool_response:{is_error:true}})
    hook('Bash',{command:'grep needle2 .'},role,{hook_event_name:'PostToolUse',tool_response:{exit_code:2}})
    const limit=start.progress.budget.discovery.coordinatorSearches
    assert.equal(limit,12)
    for(let i=1;i<=limit;i++){
      const call=i===1?hook('Grep',failed):i%2?hook('Glob',{pattern:'file'+i}):hook('Bash',{command:'grep needle'+i+' .'})
      assert.equal(call?.permissionDecision,undefined)
      if(i===6)assert.match(call.additionalContext,/coordinator/i)
    }
    assert.match(hook('Grep',{pattern:'last'})?.permissionDecisionReason??'',/delegate/i)
    assert.equal(hook('Bash',{command:'node --test basic.js'}),undefined)
    assert.equal(hook('Bash',{command:'git status --short'}),undefined)
    assert.equal(hook('Bash',{command:'grep a f;node --test basic.js'}),undefined)
    run('implement',id,'evidence')
    assert.equal(hook('Grep',query),undefined)
  })
  test(kind+' detects bundled questions and requires compact discovery handbacks',t=>{
    const {hook,role,run,id}=fixture(t,kind)
    const launch=body=>hook('Agent',{subagent_type:'delivery:'+role,model:'sonnet',effort:role==='analyst'?'medium':'high',
      prompt:'Risk: standard\nRead this guide first using Read: "'+root+'superpowers/'+(role==='analyst'?'design':'debugging')+'.md"\n'+body})
    for(const prompt of ['Where does it fail? Which design should we use?','Choose each:\n1. File format.\n2. Key semantics.\n3. Error format.',
      'Trace the flow.\n- Which paths fail?\n- What should deploy?','Question: find source\nQuestion: list releases'])
      assert.match(launch(prompt)?.permissionDecisionReason??'',/one question/i)
    assert.equal(launch('Why does it fail?\nInputs:\n- src/app.js\n- src/view.js\nCheck src/*?.ts'),undefined)
    const message='details '.repeat(301)
    assert.equal(hook('SubagentHandback',{message},role)?.permissionDecision,'deny')
    assert.equal(hook('SubagentHandback',{message:'cause and path'},role),undefined)
    assert.equal(hook('SubagentHandback',{message},'tester'),undefined)
    const stop={hook_event_name:'SubagentStop',last_assistant_message:message}
    assert.equal(hook('',{},role,stop)?.decision,'block')
    assert.equal(hook('',{},role,{...stop,stop_hook_active:true}),undefined)
    run('implement',id,'decision')
    assert.equal(hook('SubagentHandback',{message},role),undefined)
  })
  test(kind+' handles nested native patterns and the read-only filtered search pipeline',t=>{
    const {hook,role}=fixture(t,kind)
    const pattern='{*,app/{config.*,tsconfig*.json,.husky/pre-commit},.editorconfig}'
    const glob=hook('Glob',{pattern},role)
    assert.equal(glob?.updatedInput?.pattern,'{*,app/config.*,app/tsconfig*.json,app/.husky/pre-commit,.editorconfig}')
    assert.equal(glob.permissionDecision,undefined)
    const q={pattern:'x',glob:'{src,tests}/**/*.{ts,tsx}'}
    const multi=hook('Grep',q,'compatibility-reviewer')
    assert.deepEqual(multi.updatedInput,{...q,glob:'{src/**/*.ts,src/**/*.tsx,tests/**/*.ts,tests/**/*.tsx}'})
    assert.equal(hook('Grep',multi.updatedInput,role),undefined)
    assert.equal(hook('Grep',{pattern:'x',glob:'{tests/**/*.ts,.husky/pre-commit}'},role),undefined)
    for(const pattern of ['{a,{b,}}','{a,b}'.repeat(9),'{x,../src/{a,b}}'])
      assert.equal(hook('Glob',{pattern},role)?.permissionDecision,'deny')
    const cmd='grep -rliE "openapi|swagger" --include=*.json --include=*.ts . --exclude-dir=node_modules'
    const suffix=' 2>/dev/null | grep -v package-lock | head -40'
    const out=hook('Bash',{command:cmd+suffix,timeout:2300})
    assert.deepEqual(out?.updatedInput,{command:cmd.replace('*.json','"*.json"').replace('*.ts','"*.ts"')+suffix,timeout:2300})
    assert.equal(out.permissionDecision,undefined)
    for(const end of [' | cat',' | head -40; git add .',' | grep -v $(cmd)',' >log',' | head -2 > a',' | grep --pre=tool',' | head -10 && true'])
      assert.equal(hook('Bash',{command:cmd+end})?.updatedInput,undefined)
  })
  test(kind+' folds a linked correction into one revision without skipping independent review',t=>{
    const {run,id,write}=fixture(t,kind)
    run('implement',id,'handoff')
    const token=run('verify',id,'none').candidate.token
    run('revise',id,token,'blocker','missing retry','main.ts|save|handle retry|submit twice')
    const add=()=>run('extend',id,'main.ts|save|handle repeat|submit three times')
    assert.throws(add)
    write('main.ts','case two')
    const resolved=run('resolved',id,'F1.1','second submit ok')
    assert.match(resolved.repair.beforeReview,/repeat/i)
    assert.equal(add().repair.current.id,'F1.2')
    assert.throws(()=>run('resolved',id,'F1.2','unchanged'))
    assert.throws(()=>run('verify',id,'none'))
    write('main.ts','case three')
    run('resolved',id,'F1.2','third submit ok')
    const v=run('verify',id,'none').verification
    assert.equal(v.round,2)
    assert.equal(v.mode,'focused')
    assert.deepEqual(v.focus.map(x=>x.id),['F1.1','F1.2'])
    assert.equal(v.final,undefined)
    assert.throws(()=>run('final',id,run('verify',id,'none').candidate.token,'tester'))
    assert.throws(add)
  })
  test(kind+' steers Azure PR creation to the supported CLI only for the matched run',t=>{
    const {hook,cwd,id}=fixture(t,kind)
    const command='D=/tmp/fixture; az devops invoke --organization https://dev.azure.com/example --area git --resource pullRequests --http-method POST --in-file $D/pr.json'
    assert.match(hook('Bash',{command})?.permissionDecisionReason??'',/az repos pr create.*--draft false/)
    assert.equal(hook('Bash',{command:command.replace('POST','GET')}),undefined)
    assert.equal(hook('Bash',{command:'az repos pr create --draft false'}),undefined)
    assert.equal(hook('Bash',{command},'',{session_id:'unrelated'}),undefined)
    const checkpoint=join(cwd,'.git','delivery-v1',id+'.json')
    const run={...JSON.parse(readFileSync(checkpoint)),scope:'default',phase:'complete'}
    writeFileSync(checkpoint,JSON.stringify(run))
    assert.match(hook('Bash',{command})?.permissionDecisionReason??'',/az repos pr create/)
    writeFileSync(checkpoint,JSON.stringify({...run,pr:{url:'linked'}}))
    assert.equal(hook('Bash',{command}),undefined)
  })
}
