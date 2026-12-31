import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdirSync} from 'node:fs'
import {fixture,session} from './delivery-fixture.mjs'
import {load,project,save} from '../plugins/delivery/scripts/store.mjs'

const command='pwsh ./tools/Export-Unpack-Example.ps1'
const tool={tool_use_id:'toolu_sample'}
function submit(f,cmd=command,extra={}){
  const output=f.hook('preflight','Bash',{command:cmd},extra)
  assert.equal(output.permissionDecision,undefined,cmd)
  assert.equal(output.updatedInput,undefined)
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' leaves export execution to the native permission check even without a matching plan',t=>{
    const f=fixture(t,kind,{slash:true,tier:'simple'})
    f.run('implement','export')
    for(const cmd of [command,'pac solution export --name Sample','pac solution unpack --zipfile Example.zip',
      'cd "'+f.cwd+'" && '+command,command+' < /dev/null 2>&1 | tail -25'])submit(f,cmd)
    assert.ok(f.call('generate',command,'outside/file').status)
    submit(f,command)
    f.run('generate',command,'outputs/core.xml')
    submit(f,command+' | head')
    f.write('outputs/core.xml','drift')
    submit(f,command,tool)
    f.post(command,{exitCode:0},tool)
    assert.ok(f.call('verify','none').status,'pre-existing drift cannot become producer evidence')
    assert.match(f.pre(command+' && rm outputs/core.xml'),/protected/i)
    assert.match(f.pre(command+' > outputs/core.xml'),/protected/i)
  })

  test(kind+' observes an unplanned solution export only for the matched successful invocation and unchanged files',t=>{
    const f=fixture(t,kind)
    f.run('implement','export')
    submit(f,command,tool)
    f.write('outputs/core.xml','fresh')
    f.post(command,{exitCode:0},{tool_use_id:'different'})
    assert.ok(f.call('verify','none').status)
    f.post(command,{exitCode:0},tool)
    const verified=f.run('verify','none')
    assert.equal(verified.exportReview.origin,'observed')
    assert.equal(verified.exportReview.files,1)
    f.write('outputs/core.xml','changed later')
    assert.ok(f.call('verify','none').status)
  })

  test(kind+' never equates stale files, failed exports or the last stage of a pipe with a successful producer',t=>{
    for(const scenario of ['failed','dirty','pipe']){
      const f=fixture(t,kind)
      const cmd=scenario==='pipe'?command+' | tail -5':command
      f.run('implement','export')
      if(scenario==='dirty')f.write('outputs/manual.xml','earlier')
      submit(f,cmd,tool)
      f.write('outputs/core.xml','changed')
      f.post(cmd,{exitCode:scenario==='failed'?1:0},tool)
      assert.ok(f.call('verify','none').status,scenario)
    }
  })

  test(kind+' accepts two directory outputs, preserves the full digest and guards the next snapshot',t=>{
    const f=fixture(t,kind)
    const roots=['outputs/ordinary','outputs/managed']
    f.run('implement','export')
    for(const dir of roots)mkdirSync(join(f.cwd,dir))
    f.run('generate',command,...roots)
    submit(f,command,tool)
    for(const dir of roots)for(let i=0;i<90;i++)f.write(dir+'/{'+i+'}.xml','file '+i)
    f.post(command,{exitCode:0},tool)
    const v=f.run('verify','none')
    assert.equal(v.exportReview.files,180)
    assert.equal(v.exportReview.origin,'observed')
    assert.ok(f.run('verify','none').candidate.token)
    f.write('outputs/managed/{1}.xml','stale')
    assert.ok(f.call('verify','none').status)
  })

  test(kind+' an older folder-only declaration without a receipt can enter independent review without claiming verified provenance',t=>{
    const f=fixture(t,kind),p=project(f.cwd)
    f.run('implement','export')
    f.run('generate',command,'outputs')
    const run=load(p,f.start.id)
    delete run.exportPlan.format
    save(p,run)
    f.write('outputs/core.xml','first')
    const review=f.run('verify','none')
    assert.equal(review.exportReview.origin,'unverified')
    assert.match(review.reviewBrief,/unverified/)
    assert.equal(f.run('report').run.phase,'review')
    assert.equal(f.run('report').run.approvals,undefined)
    f.write('outputs/second.xml','new')
    assert.ok(f.call('verify','none').status)
  })

  test(kind+' an explicitly declared generator with no proof still cannot sign its own results',t=>{
    const f=fixture(t,kind)
    f.run('implement','export')
    f.run('generate',command,'outputs')
    f.write('outputs/core.xml','unverified')
    assert.ok(f.call('verify','none').status)
  })
}

test('review-pr remains read-only and a preview cannot authorize cleanup',t=>{
  const f=fixture(t,'build-feature'),extra={session_id:session+'-review'}
  f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 3'})
  for(const cmd of [command,'pac solution unpack --zipfile example.zip','git restore -- outputs','git clean -fd -- outputs'])
    assert.match(f.pre(cmd,extra)??'',/read.only/i)
  submit(f,'git clean -nd -- outputs',extra)
})

for(const kind of ['build-feature','fix-bug','review-pr']){
  test(kind+' redirects manual permission handoffs once and never runs the command',async t=>{
    const f=fixture(t,'build-feature')
    const {execFileSync}=await import('node:child_process')
    const {plugin}=await import('./delivery-fixture.mjs')
    const extra={session_id:session+'-prompt',cwd:f.cwd}
    f.hook('approval','',{}, {...extra,hook_event_name:'UserPromptSubmit',prompt:'/'+kind+' 3'})
    function reply(text,active=false){
      const input=JSON.stringify({...extra,hook_event_name:'Stop',stop_hook_active:active,last_assistant_message:text})
      return JSON.parse(execFileSync(process.execPath,[plugin+'hooks/timing.mjs'],{cwd:f.cwd,input,encoding:'utf8',env:{...process.env,HOME:f.cwd}})||'{}')
    }
    const text='Can you run this command and tell me when it is done?'
    assert.match(reply(text).reason,/AskUserQuestion/)
    assert.deepEqual(reply(text,true),{})
    assert.match(reply('I can run it in the Terminal panel, going around the guard.').reason,/Never bypass/)
    assert.deepEqual(reply('The command needs approval. I have left it pending.'),{})
  })
}
