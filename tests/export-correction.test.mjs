import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync,mkdirSync,readFileSync,rmSync,statSync,utimesSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fixture,session} from './delivery-fixture.mjs'

const full='node generate.js core'
const [core,role,step]=['outputs/core.xml','outputs/role.xml','outputs/step.xml']
function exported(t,kind,{review=true}={}){
  const f=fixture(t,kind)
  const remove=path=>rmSync(join(f.cwd,path))
  f.run('implement','one generated set')
  f.run('generate',full,core,role,step)
  for(const path of [core,role,step])f.write(path,'first '+path)
  f.post(full,{exitCode:0})
  if(review)f.run('revise',f.run('verify','none').candidate.token,'required','correct the export')
  return {...f,remove}
}
for(const kind of ['build-feature','fix-bug']){
  test(kind+' accepts a declared removal in a reviewed correction and keeps it proved',t=>{
    const {run,call,write,post,remove}=exported(t,kind)
    const plan=run('generate',full,core,role,'--removes='+step).exportPlan
    assert.deepEqual(plan.removes,[step])
    assert.deepEqual(plan.paths,[core,role])
    write(core,'second')
    remove(step)
    post(full,{exitCode:0})
    const token=run('verify','none').candidate.token
    write(step,'back by hand')
    assert.ok(call('verify','none').status)
    remove(step)
    // The removed file is not part of the set any more.
    run('revise',token,'required','one more correction')
    run('generate',full,core,role)
    write(core,'third')
    post(full,{exitCode:0})
    run('verify','none')
  })
  test(kind+' refuses a declared removal that did not happen and an undeclared one that did',t=>{
    const {run,call,write,post,remove}=exported(t,kind)
    run('generate',full,core,role,'--removes='+step)
    write(core,'second')
    post(full,{exitCode:0})
    assert.match(call('verify','none').stderr,/declared as removed are still there: outputs\/step\.xml/)
    // Removing it by hand afterwards proves nothing.
    remove(step)
    assert.ok(call('verify','none').status)

    const other=exported(t,kind)
    other.run('generate',full,core,role,step)
    other.write(core,'second')
    other.remove(step)
    other.post(full,{exitCode:0})
    assert.match(other.call('verify','none').stderr,/Missing or unchanged generated files: outputs\/step\.xml/)
  })
  test(kind+' rejects a removal of an absent, unprotected or also exported file, and one before a review',t=>{
    const {call,write}=exported(t,kind)
    write('own.txt','source')
    assert.match(call('generate',full,core,role,step,'--removes=outputs/none.xml').stderr,/only when it exists/)
    assert.match(call('generate',full,core,role,step,'--removes='+step).stderr,/only when it exists/)
    assert.match(call('generate',full,core,role,step,'--removes=own.txt').stderr,/Uncovered output/)
    assert.match(call('generate',full,core,role,step,'--removes=../own.txt').stderr,/Invalid generated path/)
    assert.match(call('generate',full,core,'--removes='+step).stderr,/complete set/)
    const early=exported(t,kind,{review:false})
    assert.match(early.call('generate',full,core,role,'--removes='+step).stderr,/reviewed correction/)
  })
  test(kind+' proves a removal of a background export only when it happened before the export ended',async t=>{
    for(const late of [false,true]){
      const {cwd,run,call,write,post,remove}=exported(t,kind)
      const dir=join(cwd,'.claude/projects/project')
      mkdirSync(dir,{recursive:true})
      const log=join(dir,session+'.jsonl'),path=join(cwd,'.git','bg123.output')
      writeFileSync(log,'')
      run('generate',full,core,role,'--removes='+step)
      post(full,{backgroundTaskId:'bg123',backgroundOutputPath:path},{transcript_path:log,tool_use_id:'tool-id'})
      write(core,'second')
      if(!late)remove(step)
      writeFileSync(path,'ordinary output\n[exited with code 0]\n')
      const content='<task-notification>\n<task-id>bg123</task-id>\n<tool-use-id>tool-id</tool-use-id>\n<output-file>'+path+'</output-file>\n<status>completed</status>\n<summary>Background command "export" completed (exit code 0)</summary>\n</task-notification>'
      appendFileSync(log,JSON.stringify({type:'user',isSidechain:false,sessionId:session,timestamp:new Date().toISOString(),promptSource:'system',
        rowSource:'recorded',origin:{kind:'task-notification',producer:'session-task'},message:{role:'user',content}})+'\n')
      if(!late){run('verify','none');continue}
      await new Promise(done=>setTimeout(done,50))
      const folder=join(cwd,'outputs'),{atime,mtime}=statSync(folder)
      remove(step)
      utimesSync(folder,atime,mtime)
      assert.match(call('verify','none').stderr,/Folder changed after background completion/)
    }
  })
  test(kind+' repeats a part of a set with the same producer and --only when the rest stays unchanged',t=>{
    const part=full+' --only core'
    const {run,call,write,post}=exported(t,kind)
    run('generate',part,core)
    write(core,'second')
    post(part,{exitCode:0})
    run('verify','none')
    write(role,'by hand')
    assert.ok(call('verify','none').status)

    const wide=exported(t,kind)
    wide.run('generate',part,core)
    wide.write(core,'second')
    wide.write(role,'also written')
    wide.post(part,{exitCode:0})
    assert.match(wide.call('verify','none').stderr,/Unexpected generated files: outputs\/role\.xml/)
  })
  test(kind+' refuses a part from another producer, with other options or before a review',t=>{
    const {call}=exported(t,kind)
    for(const command of ['node generate.js other --only core',full+' --target other --only core',
      full+' --only core --target other',full+' --only',full+' --part core',full+' --only {core,--target,other}',
      full+' --only core\\ --target\\ other',full+' --only "core\\" other"',full+' --only *',full+' --only --target',full+' --only "--target"'])
      assert.match(call('generate',command,core).stderr,/complete set/,command)
    const early=exported(t,kind,{review:false})
    assert.match(early.call('generate',full+' --only core',core).stderr,/reviewed correction/)
  })
  test(kind+' follows a part with the full command or an overlapping part, each complete',t=>{
    const {run,call,write,post}=exported(t,kind)
    const correct=(command,paths,change)=>{
      run('generate',command,...paths)
      for(const path of change)write(path,command+path)
      post(command,{exitCode:0})
      run('revise',run('verify','none').candidate.token,'required','next correction')
    }
    correct(full+' --only core',[core,step],[core,step])
    correct(full+' --only role',[role,step],[role,step])
    assert.match(call('generate',full,core).stderr,/complete set/)
    assert.match(call('generate',full+' --only core',core).stderr,/complete set/)
    correct(full,[core,role,step],[core])
  })
  test(kind+' handles tracked files: removed, returned to the committed content, and never written',t=>{
    const {cwd,git,run,call,write,post}=fixture(t,kind)
    run('implement','tracked output')
    // An export may consist of a removal alone.
    run('generate',full,'--removes='+core)
    rmSync(join(cwd,core))
    post(full,{exitCode:0})
    // Before a review nothing may write the removed file again.
    assert.match(call('generate','node generate.js other',core).stderr,/reviewed correction/)
    run('generate',full,'--protect=outputs',role)
    write(role,'new')
    post(full,{exitCode:0})
    run('revise',run('verify','none').candidate.token,'required','bring it back')
    assert.match(call('generate','node generate.js other',core).stderr,/same producer/)
    run('generate',full,core,role)
    post(full,{exitCode:0})
    assert.match(call('verify','none').stderr,/Missing or unchanged generated files: outputs\/core\.xml/)
    run('generate',full,core,role)
    write(core,git('show','HEAD:'+core))
    post(full,{exitCode:0})
    run('verify','none')
    git('update-index','--assume-unchanged',core)
    write(core,'by hand')
    assert.ok(call('verify','none').status)
    git('update-index','--no-assume-unchanged',core)
    assert.ok(call('verify','none').status)
  })
  test(kind+' refuses a declared output that Git hides',t=>{
    const {cwd,run,call,write,post,remove}=exported(t,kind)
    const exclude=text=>writeFileSync(join(cwd,'.git/info/exclude'),text)
    run('generate',full,core,role,step)
    write(core,'second')
    remove(role)
    post(full,{exitCode:0})
    exclude('outputs/role.xml')
    write(role,'by hand')
    assert.match(call('verify','none').stderr,/Missing or unchanged generated files: outputs\/role\.xml/)
    exclude('')
    assert.ok(call('verify','none').status)
  })
  test(kind+' continues a run whose earlier export deleted a declared output',t=>{
    const {cwd,start,run,write,post}=exported(t,kind)
    // Earlier versions accepted the deletion of a tracked output without naming it.
    run('generate',full,role,step,'--removes='+core)
    rmSync(join(cwd,core))
    post(full,{exitCode:0})
    const token=run('verify','none').candidate.token
    const file=join(cwd,'.git/delivery-v1',start.id+'.json'),saved=JSON.parse(readFileSync(file,'utf8'))
    saved.exportPlan.paths=[core,role,step]
    delete saved.exportPlan.removes
    delete saved.exportPlan.base
    writeFileSync(file,JSON.stringify(saved))
    run('revise',token,'required','next correction')
    run('generate',full,role,step)
    write(role,'second')
    post(full,{exitCode:0})
    run('verify','none')
  })
}
