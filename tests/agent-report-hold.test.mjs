import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {project,save,load} from '../plugins/delivery/scripts/store.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const id='5b0c1d2e3f',session='report-session',head='a'.repeat(40)
// What sets the hold when the user writes it: a run of checks and a merge.
const words='PR 7 is merged. The page checks still have to run three times, and I ran no test.'
const report=(body,tag='agent-message')=>'Another Claude session sent a message:\n<'+tag+' from="ad3e43f2a2005ca57">\n'+
  '[Subagent hand-back] The text below is the final report of a subagent.\n  '+body+'\n</'+tag+'>\n\nHost reminder.'

// A merged PR whose checks after the deployment have all passed and whose ticket is released.
function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'agent-report-test-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH}}
  execFileSync('git',['init','-q','-b','main'],opts)
  execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',
    'commit','-qm','base','--allow-empty'],opts)
  const p=project(cwd)
  save(p,{id,session,kind:'build-feature',workflowVersion:7,scope:'default',root:p.root,baseline:{branch:'main'},
    phase:'ci-verified',started:new Date(Date.now()-100000).toISOString(),criteria:['the page works on DEV'],
    pr:{url:'https://dev.azure.com/example/One/_git/example/pullrequest/7',base:'main',head,host:'azure'},release:{at:'kept'}})
  const submit=prompt=>{
    const input=JSON.stringify({cwd,session_id:session,hook_event_name:'UserPromptSubmit',prompt})
    const out=execFileSync(process.execPath,[root+'hooks/approval.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  return {submit,read:()=>load(p,id)}
}

test('the user asking for checks after a merge holds the ticket',t=>{
  const {submit,read}=fixture(t)
  assert.match(submit(words).additionalContext,/Hold ticket changes/)
  assert.equal(read().postRequest,true)
  assert.equal(read().release,undefined)
})

test('the same words in an agent\'s report hold nothing',t=>{
  const {submit,read}=fixture(t)
  for(const text of [report(words),'\n'+report(words),report(words).replaceAll('\n','\r\n')]){
    assert.equal(submit(text),undefined)
    assert.equal(read().postRequest,undefined)
    assert.deepEqual(read().release,{at:'kept'})
  }
})

test('an agent\'s report never lifts a hold the user set',t=>{
  const {submit,read}=fixture(t)
  submit(words)
  submit(report(words))
  assert.equal(read().postRequest,true)
})

test('an agent\'s report starts no command',t=>{
  const {submit}=fixture(t)
  assert.equal(submit(report('/delivery:build-feature 12')),undefined)
})

test('a report quoted inside the user\'s own message is still the user asking',t=>{
  const {submit,read}=fixture(t)
  assert.match(submit('Please do what this says:\n'+report(words)).additionalContext,/Hold ticket changes/)
  assert.equal(read().postRequest,true)
})

test('another session\'s message is handled as before',t=>{
  const {submit,read}=fixture(t)
  assert.match(submit(report(words,'cross-session-message')).additionalContext,/Hold ticket changes/)
  assert.equal(read().postRequest,true)
})
