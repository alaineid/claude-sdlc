import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,appendFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {project,save} from '../plugins/delivery/scripts/store.mjs'
import {gitWatch} from '../plugins/delivery/hooks/git-watch.mjs'

for(const kind of ['build-feature','fix-bug']){
  test(kind+' warns only about an outstanding foreground Git publication call',async t=>{
    const cwd=mkdtempSync(join(tmpdir(),'watch-'))
    t.after(()=>rmSync(cwd,{recursive:true,force:true}))
    execFileSync('git',['init','-q'],{cwd})
    const p=project(cwd)
    const run={root:p.root,kind,id:'123456789a',session:'demo',workflowVersion:7,scope:'default',
      phase:kind==='build-feature'?'ready-to-publish':'complete'}
    save(p,run)
    const transcript_path=join(cwd,'demo.jsonl')
    const event={hook_event_name:'PreToolUse',session_id:'demo',tool_name:'Bash',cwd,transcript_path,
      tool_use_id:'pending',tool_input:{command:'printf "subject" >msg\ngit -c core.fsmonitor=false commit -F msg | tail'}}
    writeFileSync(transcript_path,'')
    const done=id=>appendFileSync(transcript_path,JSON.stringify({type:'user',sessionId:'demo',
      message:{content:[{type:'tool_result',tool_use_id:id}]}})+'\n')
    const warning=await gitWatch(event,async ms=>{assert.equal(ms,120000);done('unrelated')})
    assert.match(warning,/commit.*120/)
    assert.match(warning,/do not.*retry/i)
    assert.equal(await gitWatch(event,async()=>done('pending')),undefined)
    // A recorded result should tear down the default watcher immediately.
    const began=Date.now()
    assert.equal(await gitWatch(event),undefined)
    assert.ok(Date.now()-began<3000)
    assert.equal(await gitWatch({...event,tool_use_id:'late'},async()=>save(p,{...run,pr:'linked'})),undefined)
    save(p,run)
    for(const more of [{agent_id:'worker'},{session_id:'different'},{tool_input:{command:'git status'}},
      {tool_input:{command:'git push',run_in_background:true}},{tool_input:{command:'echo "git commit"'}}]){
      let waited=false
      assert.equal(await gitWatch({...event,...more},async()=>{waited=true}),undefined)
      assert.equal(waited,false)
    }
    for(const extra of [{scope:'local'},{phase:'review'}]){
      save(p,{...run,...extra})
      let waited=false
      assert.equal(await gitWatch(event,async()=>{waited=true}),undefined)
      assert.equal(waited,false)
    }
  })
}
