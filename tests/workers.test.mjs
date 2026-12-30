import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {utimesSync,readdirSync} from 'node:fs'
import {fixture,plugin,session} from './delivery-fixture.mjs'

for(const kind of ['build-feature','fix-bug','review-pr']){
  test(kind+' distinguishes live tasks, uncollected results, accepted stops and a resumed worker',t=>{
    const f=fixture(t,'fix-bug')
    const id=kind==='review-pr'?'review-session':session
    const opts={cwd:f.cwd,env:{HOME:f.cwd,PATH:process.env.PATH}}
    const agent={agent_id:'a1',agent_type:kind==='review-pr'?'delivery:reviewer':'delivery:tester',session_id:id}
    const status=(key=id,...opts2)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/workers.mjs',key,...opts2],opts)).workers
    const event=(name,more={})=>f.hook('usage','Agent',{}, {...agent,hook_event_name:name,...more})
    event('SubagentStart')
    assert.equal(status()[0].state,'working')
    assert.deepEqual(status('different-session'),[])
    const dir=join(f.cwd,'.claude','delivery-v1','workers')
    const files=readdirSync(dir,{recursive:true,withFileTypes:true}).filter(x=>x.isFile())
    for(const file of files)utimesSync(join(file.parentPath||file.path,file.name),new Date(Date.now()-130000),new Date(Date.now()-130000))
    assert.equal(status()[0].state,'check-status')
    f.hook('preflight','Read',{file_path:'CLAUDE.md'},agent)
    assert.equal(status()[0].state,'working')
    if(kind!=='review-pr'){
      const path=join(f.cwd,'native.output')
      f.write('native.output','testing')
      f.hook('gate-output','Bash',{command:'node --test',run_in_background:true},
        {...agent,hook_event_name:'PostToolUse',tool_use_id:'test1',tool_response:{backgroundTaskId:'native',backgroundOutputPath:path}})
      assert.equal(status()[0].state,'waiting-task')
      f.write('native.output','[exited with code 1]\n')
      assert.equal(status()[0].state,'collect-results')
      assert.equal(status()[0].tasks[0].exit,1)
    }
    event('SubagentStop',{last_assistant_message:'SECRET handback'})
    assert.equal(status(id,'--wait')[0].state,'handed-back')
    assert.doesNotMatch(JSON.stringify(status()),/SECRET/)
    if(kind!=='review-pr')assert.equal(f.run('handoff').workers[0].state,'handed-back')
    event('SubagentStart')
    assert.equal(status()[0].state,'working')
    assert.equal(status()[0].tasks.length,0)
    event('SubagentStop')
  })
}
test('a handback with a still-running native task never advises stopping it or assigning it again',t=>{
  const f=fixture(t,'build-feature')
  const agent={agent_id:'a2',agent_type:'delivery:developer'}
  f.hook('usage','Agent',{},{...agent,hook_event_name:'SubagentStart'})
  f.write('native.output','working...')
  f.hook('gate-output','Bash',{command:'build'},{...agent,hook_event_name:'PostToolUse',
    tool_response:{backgroundTaskId:'native',backgroundOutputPath:join(f.cwd,'native.output')}})
  f.hook('usage','Agent',{},{...agent,hook_event_name:'SubagentStop'})
  const workers=f.run('report').workers
  assert.equal(workers[0].state,'waiting-task')
  assert.equal(workers[0].returned,true)
  f.write('native.output','[exited with code 0]\n')
  assert.equal(f.run('report').workers[0].state,'handed-back')
})
