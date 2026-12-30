// Explicit integration test. The intentional Git wait only reads this test's
// private stdin pipe. No Git monitor, daemon, remote or real agent is used.
import {spawn,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,openSync,realpathSync,closeSync,rmSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {setTimeout as pause} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {sample} from '../plugins/delivery/scripts/process-tree.mjs'
import {sessionDir} from '../plugins/delivery/hooks/shell.mjs'
import {watchProgress} from '../plugins/delivery/hooks/task-watch.mjs'
import {taskState} from '../plugins/delivery/scripts/native-task.mjs'

const cwd=realpathSync(mkdtempSync(join(tmpdir(),'delivery-child-')))
const session='session-watch'
const tasks=join(cwd,session,'tasks')
mkdirSync(tasks,{recursive:true})
process.env.HOME=cwd
const job={session,path:join(tasks,'fixture.output'),taskId:'fixture'}
const file=openSync(job.path,'w',0o600)
const child=spawn(process.execPath,['-e',[
  "const proc=require('node:child_process').spawn('git',['-c','core.fsmonitor=false','hash-object','--stdin'],{stdio:['pipe','pipe','pipe']})",
  "console.log(proc.pid)",
  "process.stdin.on('end',()=>proc.stdin.end()).resume()"
].join(';')],{cwd,stdio:['pipe',file,file]})
closeSync(file)
try{
  mkdirSync(sessionDir(session),{mode:0o700,recursive:true})
  writeFileSync(join(sessionDir(session),'shells'),String(child.pid)+'\n')
  await pause(500)
  const held=sample(job)
  assert.ok(held,'Cannot identify job owner')
  assert.equal(held.git.length,1)
  const git=held.git[0]
  assert.equal(Number(git.parent),child.pid)
  console.log('Found Git below the test process by output ownership')
  const unrelated=join(cwd,'another.output')
  writeFileSync(unrelated,'idle')
  assert.ok(!sample({session,path:unrelated})?.git.length)
  if(process.argv.includes('--realtime')){
    const event={session_id:session,cwd,tool_name:'Bash',hook_event_name:'PostToolUse',tool_use_id:'test1',
      tool_input:{command:'node --test',run_in_background:true},tool_response:{backgroundTaskId:job.taskId,backgroundOutputPath:job.path}}
    const hook=(name,data)=>spawnSync(process.execPath,[fileURLToPath(new URL('../plugins/delivery/hooks/'+name+'.mjs',import.meta.url))],
      {env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:tmpdir()},timeout:116000,encoding:'utf8',input:JSON.stringify(data)})
    const start=hook('approval',{session_id:session,cwd,hook_event_name:'UserPromptSubmit',prompt:'/fix-bug --local fixture'})
    assert.equal(start.status,0)
    const result=hook('task-watch',event)
    if(result.error)console.log(result.error.message)
    assert.equal(result.status,2,result.stderr)
    assert.ok(result.stderr.includes('Git PID '+git.pid))
    console.log(result.stderr.trim())
  }
  const read=()=>{const status=taskState(job);return {...status,signature:status.mtime}}
  let now=0
  const observed=await watchProgress(job,read,{clock:()=>now,pause:async ms=>{now+=ms},
    inspect:()=>{const tree=sample(job);for(const g of tree?.git??[])g.elapsed=Math.floor(now/1000);return tree}})
  assert.equal(observed?.pid,git.pid)
  assert.equal(observed.kind,'git')
  console.log('Detected a stable waiting Git subprocess and excluded the unrelated job (accelerated timer)')
}finally{
  const exited=once(child,'exit')
  child.stdin.end()
  await exited
  rmSync(cwd,{force:true,recursive:true})
}
