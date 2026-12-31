import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs'
import {fixture,session,plugin} from './delivery-fixture.mjs'
import {load,save,project} from '../plugins/delivery/scripts/store.mjs'

function choice(cwd,run,decision){
  assert.equal(decision.questions[0].multiSelect,false)
  assert.deepEqual(decision.questions[0].options.map(o=>o.label),['Decline','Allow'])
  const dir=join(cwd,'.claude/projects/project'),file=join(dir,session+'.jsonl')
  mkdirSync(dir,{recursive:true})
  writeFileSync(file,'')
  const id='tool-id',prompt='prompt-id'
  const opts={cwd,env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:tmpdir()},encoding:'utf8'}
  const script=plugin+'hooks/decision.mjs'
  const hook=(stage,input,more)=>{
    const data={session_id:session,tool_use_id:id,prompt_id:prompt,transcript_path:file,cwd,
      hook_event_name:stage,tool_name:'AskUserQuestion',tool_input:input,...more}
    const out=execFileSync(process.execPath,[script],{...opts,input:JSON.stringify(data)})
    const result=JSON.parse(out||'{}').hookSpecificOutput
    assert.equal(result?.permissionDecision,undefined)
    assert.equal(result?.updatedInput,undefined)
    return result?.additionalContext
  }
  const result=(label='Allow')=>({...decision,answers:{[decision.questions[0].question]:label},annotations:{}})
  const pre=(more={})=>hook('PreToolUse',decision,more)
  const post=(label,more={})=>hook('PostToolUse',result(label),{tool_response:result(label),...more})
  // The Desktop app leaves annotations out of the event and the transcript.
  const plain=(label='Allow')=>({...decision,answers:{[decision.questions[0].question]:label}})
  const receipt=(source='user_temporary',input=decision,label='Allow',more={})=>{
    const request={type:'assistant',sessionId:session,cwd,uuid:'request-id',message:{
      role:'assistant',content:[{type:'tool_use',id,name:'AskUserQuestion',input}]}}
    const answer={type:'user',sessionId:session,cwd,promptId:prompt,sourceToolAssistantUUID:request.uuid,
      permissionDecision:{decision:'accept',source,grantScope:'once'},toolUseResult:result(label),message:{
        role:'user',content:[{type:'tool_result',tool_use_id:id,content:'Selection'}]},...more}
    writeFileSync(file,[request,answer].map(r=>JSON.stringify(r)).join('\n')+'\n')
  }
  const confirm=()=>spawnSync(process.execPath,[script,'confirm',run,session],opts)
  return {pre,post,receipt,confirm,result,plain}
}

test('choice hooks listen only for the original question and the completed result',()=>{
  const {hooks}=JSON.parse(readFileSync(plugin+'hooks/hooks.json'))
  for(const stage of ['PreToolUse','PostToolUse']){
    const entries=hooks[stage].filter(e=>e.matcher==='^AskUserQuestion$')
    assert.equal(entries.length,1)
    assert.match(entries[0].hooks[0].command,/hooks\/decision\.mjs/)
  }
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' records a direct clickable deferral exactly once after checking the native user result',t=>{
    const f=fixture(t,kind)
    f.run('add','Live monitoring')
    const {decision}=f.run('defer','R2','Await deployment')
    assert.match(decision.questions[0].question,/Defer R2.*Live monitoring.*Await deployment/)
    const {pre,post,confirm,receipt}=choice(f.cwd,f.start.id,decision)
    pre()
    assert.match(post(),/decision\.mjs.*confirm/)
    assert.ok(confirm().status)
    assert.equal(f.run('report').run.deferrals.R2.status,'pending')
    receipt()
    assert.match(confirm().stdout,/deferral recorded/)
    assert.equal(f.run('report').run.deferrals.R2.status,'approved')
    assert.ok(confirm().status)
  })
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' records Allow when the Desktop app leaves annotations out of the result',t=>{
    const f=fixture(t,kind)
    f.run('add','Live monitoring')
    const {decision}=f.run('defer','R2','Await deployment')
    const {pre,post,confirm,receipt,plain}=choice(f.cwd,f.start.id,decision)
    pre()
    assert.match(post('Allow',{tool_input:plain(),tool_response:plain()}),/decision\.mjs.*confirm/)
    receipt('user_temporary',decision,'Allow',{toolUseResult:plain()})
    assert.match(confirm().stdout,/deferral recorded/)
    assert.equal(f.run('report').run.deferrals.R2.status,'approved')
    assert.ok(confirm().status)
  })
}

test('a result without annotations is checked as strictly as one with them',t=>{
  const f=fixture(t,'build-feature')
  f.run('add','Check the portal')
  const {decision}=f.run('defer','R2','Await deployment')
  const {pre,post,confirm,receipt,plain}=choice(f.cwd,f.start.id,decision)
  const good={tool_input:plain(),tool_response:plain()}
  const question=decision.questions[0].question
  const changed=structuredClone(plain()),option=structuredClone(plain())
  changed.questions[0].question+=' Also approve the release.'
  option.questions[0].options[1].description='Allow something else'
  const refused={
    decline:plain('Decline'),
    notes:{...plain(),annotations:{[question]:{notes:'Only this week'}}},
    preview:{...plain(),annotations:{[question]:{preview:'text'}}},
    'null annotations':{...plain(),annotations:null},
    'list of annotations':{...plain(),annotations:[]},
    'extra key':{...plain(),response:'Allow'},
    'second answer':{...plain(),answers:{...plain().answers,Other:'Allow'}},
    'no answer':decision,
    'changed question':changed,
    'changed option':option
  }
  for(const [name,value] of Object.entries(refused)){
    // Claude's event: either part alone is enough to refuse it.
    for(const more of [{tool_input:value,tool_response:value},{tool_input:value},{tool_response:value}]){
      pre()
      assert.doesNotMatch(post('Allow',{...good,...more})??'',/confirm/,name)
      receipt('user_temporary',decision,'Allow',{toolUseResult:plain()})
      assert.ok(confirm().status,name)
    }
    // The transcript, after an event that passed.
    pre()
    assert.match(post('Allow',good),/confirm/)
    receipt('user_temporary',decision,'Allow',{toolUseResult:value})
    assert.ok(confirm().status,name)
  }
  const accept={decision:'accept',source:'user_temporary',grantScope:'once'}
  for(const permissionDecision of [undefined,null,{},{...accept,decision:'reject'},{...accept,source:'hook'},
    {...accept,source:'user_permanent'},{...accept,grantScope:'session'},{...accept,grantScope:undefined}]){
    pre()
    assert.match(post('Allow',good),/confirm/)
    receipt('user_temporary',decision,'Allow',{toolUseResult:plain(),permissionDecision})
    assert.ok(confirm().status,JSON.stringify(permissionDecision))
  }
  assert.equal(f.run('report').run.deferrals.R2.status,'pending')
  // The same setup with nothing changed is recorded.
  receipt('user_temporary',decision,'Allow',{toolUseResult:plain()})
  assert.match(confirm().stdout,/deferral recorded/)
})

test('refuses prefilled answers, alternate text, another session, reviewer, declines, absent prompts and hook-originated results',t=>{
  const f=fixture(t,'build-feature')
  f.run('add','Check the portal')
  const {decision}=f.run('defer','R2','Await deployment')
  const {pre,post,confirm,receipt,result}=choice(f.cwd,f.start.id,decision)
  receipt()
  const changed=structuredClone(decision)
  changed.questions[0].options[1].description='Allow something else'
  for(const extra of [{tool_input:result()},{tool_input:changed},{session_id:'another-session'},
     {tool_use_id:'other'},{agent_type:'delivery:reviewer'},{agent_id:'worker'},{prompt_id:undefined}]){
    pre(extra)
    post()
    assert.ok(confirm().status)
  }
  pre()
  post('Decline')
  assert.ok(confirm().status)
  pre()
  post()
  receipt('hook')
  assert.ok(confirm().status)
  receipt('user_temporary',result())
  assert.ok(confirm().status)
  receipt('user_temporary',decision,'Decline')
  assert.ok(confirm().status)
  receipt()
  f.hook('approval','',{}, {prompt:'/review-pr 4',hook_event_name:'UserPromptSubmit'})
  assert.ok(confirm().status)
  assert.equal(f.run('report').run.deferrals.R2.status,'pending')
})

test('a replaced request cannot inherit an earlier click',t=>{
  const f=fixture(t,'fix-bug')
  f.run('add','Check the portal')
  const {decision}=f.run('defer','R2','Await deployment')
  const {pre,post,receipt,confirm}=choice(f.cwd,f.start.id,decision)
  pre()
  post()
  receipt()
  f.run('withdraw','R2')
  const next=f.run('defer','R2','Await deployment')
  assert.notDeepEqual(next.decision,decision)
  assert.ok(confirm().status)
  assert.equal(f.run('report').run.deferrals.R2.status,'pending')
})

test('the CI push choice still requires the same candidate and outstanding CI test',t=>{
  const f=fixture(t,'fix-bug'),p=project(f.cwd),id=f.start.id
  const read=()=>load(p,id)
  save(p,{...read(),scope:'pr'})
  f.run('policy','ci-only','project instructions','project-build')
  f.run('push-hold','R1')
  f.run('implement','repair the guard')
  f.write('guard','corrected')
  const {candidate:{token}}=f.run('verify','none')
  const {checks:{checkId}}=f.run('final',token,'reviewer')
  f.stop('tester',{last_assistant_message:'DELIVERY '+checkId+' R1=CI SCOPE=PASS'})
  const blocked=f.call('prepublish',token,'reviewer,tester','CI|guard|project-build')
  const match=blocked.stderr.match(/(\{"questions".*\}) Internal reference/)
  assert.ok(match,blocked.stderr)
  const decision=JSON.parse(match[1])
  assert.match(decision.questions[0].question,/before R1 passes/)
  const {pre,post,receipt,confirm}=choice(f.cwd,id,decision)
  pre()
  post()
  receipt()
  assert.match(confirm().stdout,/still requires tester PASS/)
  assert.equal(read().pushConditions.R1.approval.token,token)
  assert.equal(read().phase,'review')
  assert.ok(confirm().status)
})

test('an interactive bootstrap choice authorizes only the existing empty-root workflow',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'delivery-bootstrap-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:tmpdir()},encoding:'utf8'}
  const git=(...args)=>execFileSync('git',args,opts)
  git('init','-q','-b','topic')
  git('init','-q','--bare','-b','main',join(cwd,'.git/remote'))
  git('remote','add','origin',join(cwd,'.git/remote'))
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],opts))
  const {id}=run('start','build-feature',session,'standard','default','none','Build app','Create entry point')
  const {decision}=run('bootstrap',id,'main')
  assert.match(decision.questions[0].question,/empty root commit.*main/)
  const {pre,post,receipt,confirm}=choice(cwd,id,decision)
  pre()
  post()
  receipt()
  assert.match(confirm().stdout,/Empty root approved/)
  assert.equal(load(project(cwd),id).bootstrap.status,'approved')
  assert.equal(git('ls-remote','origin'),'')
})
