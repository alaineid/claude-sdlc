import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const task='https://dev.azure.com/example/Example%20Project/_workitems/edit/17'
const prompt=(name,args=task)=>'<system-reminder>\nWorktree info\n</system-reminder>\n\nBackground (from the session that started this one):\n'+
  'Deliver only this requested work. Respect all restrictions.\n\nTask:\n/delivery:'+name+' '+args+'\n\nDo not merge.'
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'delivery-intake-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const hook=(file,event)=>{
    const input=JSON.stringify({session_id:'claude-session-01',cwd:home,...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+file+'.mjs'],{
      input,cwd:home,encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:join(home,'.claude')}})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  const submit=(prompt,extra)=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt,...extra})?.additionalContext
  const dispatch=(skill,args=task,extra)=>hook('invocation',{hook_event_name:'PreToolUse',tool_name:'Skill',tool_input:{skill,args},...extra})
  return {home,submit,dispatch}
}

for(const kind of ['build-feature','fix-bug','review-pr'])test(kind+' accepts exactly the delegated command once, with scoped arguments',t=>{
  const {home,submit,dispatch}=fixture(t)
  const name='delivery:'+kind
  assert.match(submit(prompt(kind))??'',/Skill/)
  const dir=join(home,'.claude','delivery-v1','intake')
  const files=readdirSync(dir).filter(name=>!name.startsWith('scope-'))
  assert.equal(files.length,1)
  const marker=join(dir,files[0])
  assert.match(readFileSync(marker,'utf8'),/^[a-f0-9]{64}$/)
  utimesSync(marker,1,1)
  assert.equal(dispatch(name).permissionDecision,'deny')
  submit(prompt(kind))
  assert.equal(dispatch(name,task,{agent_id:'worker'}).permissionDecision,'deny')
  assert.equal(dispatch(name,task,{session_id:'another-session'}).permissionDecision,'deny')
  assert.equal(dispatch(name,task,{cwd:tmpdir()}).permissionDecision,'deny')
  assert.equal(dispatch(name,task+'1').permissionDecision,'deny')
  assert.equal(dispatch(kind==='build-feature'?'delivery:fix-bug':'delivery:build-feature').permissionDecision,'deny')
  assert.equal(dispatch(name),undefined) // continue through ordinary permissions, never auto-approve
  assert.equal(dispatch(name).permissionDecision,'deny')
  const args='--local preserve "literal" spacing | $HOME'
  submit('Task:\r\n/'+name+' '+args)
  assert.equal(dispatch(name,args.slice(8)).permissionDecision,'deny')
  assert.equal(dispatch(name,args),undefined)
  submit(prompt(kind))
  submit('stop this task')
  assert.equal(dispatch(name).permissionDecision,'deny')
  assert.equal(dispatch(kind).permissionDecision,'deny')
  assert.equal(dispatch('other:fix-bug'),undefined)
  assert.deepEqual(readdirSync(dir),[])
})
test('examples, conflicting assignments, subagents and native commands do not authorize Skill calls',t=>{
  const {submit,dispatch}=fixture(t)
  for(const text of ['fix this','What does /build-feature do?', 'Example:\nTask:\n/delivery:build-feature '+task,
    'Task:\n/delivery:build-feature '+task+'\n/delivery:fix-bug '+task, '/delivery:build-feature '+task,
    'Task:\n/delivery:build-feature', 'Task:\n/other:build-feature '+task]){
    submit(text)
    assert.equal(dispatch('delivery:build-feature').permissionDecision,'deny')
  }
  submit(prompt('build-feature'),{agent_type:'delivery:developer'})
  assert.equal(dispatch('delivery:build-feature').permissionDecision,'deny')
})

test('stacked Desktop reminders never substitute for the actual task',t=>{
  const {submit,dispatch}=fixture(t)
  const linked='<system-reminder>\nLinked sessions\nTask:\n/delivery:fix-bug '+task+'\n</system-reminder>\n'
  const worktree='<system-reminder>\nYou are operating in a git worktree.\n</system-reminder>\n'
  for(const kind of ['build-feature','fix-bug']){
    const name='delivery:'+kind
    assert.match(submit(linked+prompt(kind))??'',/Skill/)
    assert.equal(dispatch(name),undefined)
    submit(linked+worktree+'Background (from the session that started this one):\nStatus only.\n\nTask:\n'+
      'Wait for the user before doing any work. They will type /'+name+' '+task)
    assert.equal(dispatch('delivery:fix-bug').permissionDecision,'deny')
    assert.equal(dispatch(name).permissionDecision,'deny')
    submit(linked+'Wait for the user.\n'+prompt(kind))
    assert.equal(dispatch(name).permissionDecision,'deny')
    submit('<system-reminder>\n'+worktree+'Task:\n/'+name+' '+task+'\n</system-reminder>\nWait for the user.')
    assert.equal(dispatch(name)?.permissionDecision,'deny')
  }
})
