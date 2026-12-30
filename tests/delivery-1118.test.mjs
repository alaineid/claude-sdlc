import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fixture,plugin,session} from './delivery-fixture.mjs'
import {processes,tree} from '../plugins/delivery/scripts/process-tree.mjs'
import {after} from 'node:test'
import {project,save,snapshot as capture} from '../plugins/delivery/scripts/store.mjs'
import {reviewedTree,checkStaging} from '../plugins/delivery/scripts/tree.mjs'
import {cancelled} from '../plugins/delivery/hooks/git-timeout.mjs'
import {prematureGit} from '../plugins/delivery/hooks/git.mjs'
const home=mkdtempSync(join(tmpdir(),'delivery-hooks-'))
process.env.HOME=home
process.env.CLAUDE_CONFIG_DIR=join(home,'.claude')
after(()=>rmSync(home,{force:true,recursive:true}))
const {intake}=await import('../plugins/delivery/hooks/invocation.mjs')
const {watchCommand,gitWatch}=await import('../plugins/delivery/hooks/git-watch.mjs')
const {diagnosis,taskWatch,watchProgress}=await import('../plugins/delivery/hooks/task-watch.mjs')

function temp(t){
  const path=realpathSync(mkdtempSync(join(tmpdir(),"delivery ' monitor ")))
  t.after(()=>rmSync(path,{force:true,recursive:true}))
  return path
}
const snapshot=(age=60,seconds=1)=>tree(processes([
  '22 1 S 0:00.01 01:22 /bin/zsh',
  '31 22 S '+seconds+' 01:22 node',
  '42 31 S 0:00.02 '+age+' /Applications/Some Tool/bin/git',
  '43 1 R 0:33.11 01:22:22 git',
  '44 1 S 0:03.11 01:22 /usr/bin/git',
  '52 31 Z 0:00.05 1-03:11:34 git'
].join('\n')),new Set(['22']))

function timer(onTick,inspect=({age})=>snapshot(Math.floor(age))){
  let time=0
  return {clock:()=>time,pause:async ms=>{time+=ms;onTick?.(time)},inspect}
}
test('both registered wake-up hooks are asynchronous, bounded and independent of normal result collection',()=>{
  const config=JSON.parse(readFileSync(plugin+'hooks/hooks.json')).hooks
  for(const [event,script] of [['PreToolUse','git-watch'],['PostToolUse','task-watch']]){
    const group=config[event].find(g=>g.hooks.some(h=>h.command.includes(script+'.mjs')))
    assert.equal(group.matcher,'^Bash$')
    assert.ok(group.hooks[0].async && group.hooks[0].asyncRewake && group.hooks[0].timeout>3600)
  }
})

test('a stable sleeping Git descendant is distinguishable from CPU use, other jobs and PID churn',()=>{
  const first=snapshot(),second=snapshot(90)
  assert.deepEqual(first.git.map(x=>x.pid),['42'])
  assert.deepEqual(diagnosis(first,second,90),{kind:'git',pid:'42'})
  for(const row of [undefined,snapshot(20),snapshot(90,2),{...second,active:true},
    {...second,git:[]},{...second,members:'another'},{...second,git:[{...second.git[0],cpu:4}]}])
    assert.equal(diagnosis(first,row,90),undefined)
  assert.equal(diagnosis(first,second,85),undefined)
})

test('a slow test that writes output or keeps using CPU finishes without an alert',async()=>{
  for(const type of ['log','cpu']){
    let now=0
    const read=()=>({status:now>=390000?'ended':'running',signature:type==='log'?Math.floor(now/70000):0})
    assert.equal(await watchProgress({},read,timer(t=>{now=t},({age})=>snapshot(age,type==='cpu'?age:1))),undefined)
  }
})

test('quiet logs and unknown or idle processes cannot diagnose a Git stall',async()=>{
  const read=()=>({status:'running',signature:0})
  for(const [fn,kind] of [[()=>undefined,'unknown'],[()=>({...snapshot(),git:[]}),'quiet']]){
    const result=await watchProgress({},read,timer(undefined,fn))
    assert.equal(result.kind,kind)
    assert.ok(result.idle>=180)
  }
  let scans=0
  assert.equal(await watchProgress({},()=>({status:scans<2?'running':'ended',signature:0}),
    timer(undefined,({age})=>{scans++;return snapshot(age)})),undefined)
})

for(const kind of ['build-feature','fix-bug','review-pr']){
  test(kind+' installs inherited Git settings only during this command and inside its own checkout',t=>{
    const f=fixture(t,'fix-bug')
    const id=kind==='review-pr'?'review-fixture':session
    const home=realpathSync(f.cwd),env={HOME:home,PATH:process.env.PATH,TMPDIR:tmpdir(),GIT_CONFIG_COUNT:'1',
      GIT_CONFIG_KEY_0:'delivery.original',GIT_CONFIG_VALUE_0:'untouched'}
    const path=join(home,'.git','fixture.env')
    writeFileSync(path,'export MARKER=prior\n')
    execFileSync(process.execPath,[plugin+'hooks/shell.mjs'],{cwd:home,env:{...env,CLAUDE_ENV_FILE:path},
      input:JSON.stringify({hook_event_name:'SessionStart',session_id:id,cwd:home})})
    const call=(cwd=home)=>execFileSync('/bin/sh',['-c',
      '. "$1"; printf "%s %s " "$MARKER" "$GIT_CONFIG_COUNT"; node -e \'const git=k=>require("child_process").execFileSync("git",["config","--get",k],{encoding:"utf8"}).trim();console.log(git("delivery.original"),git("core.fsmonitor"))\'',
      'check',path],{cwd,env,encoding:'utf8'}).trim()
    f.git('config','core.fsmonitor','true')
    assert.equal(call(),'prior 1 untouched true')
    const submit=prompt=>f.hook('approval','',{}, {session_id:id,hook_event_name:'UserPromptSubmit',prompt})
    submit('/'+kind+' check')
    assert.match(f.pre('git grep -lE term -- src',{session_id:id}),/fsmonitor=false/)
    assert.equal(f.pre('git -c core.fsmonitor=false grep -lE term -- src',{session_id:id}),undefined)
    assert.match(f.pre('git show :src/a.ts',{session_id:id}),/fsmonitor=false/)
    assert.equal(f.pre('git -c core.fsmonitor=false show :src/a.ts',{session_id:id}),undefined)
    assert.equal(f.pre('git show HEAD:src/a.ts',{session_id:id}),undefined)
    assert.equal(call(),'prior 2 untouched false')
    assert.equal(call(join(home,'outputs')),'prior 2 untouched false')
    const outside=temp(t)
    execFileSync('git',['init','-q'],{cwd:outside,env})
    execFileSync('git',['config','core.fsmonitor','true'],{cwd:outside,env})
    assert.equal(call(outside),'prior 1 untouched true')
    assert.equal(f.git('config','--local','--get','core.fsmonitor').trim(),'true')
    submit('ordinary conversation')
    assert.equal(call(),'prior 1 untouched true')
  })
  test(kind+' reports a scoped Git wait, leaves the checkout untouched and stops on task completion',async t=>{
    const cwd=temp(t),session_id='fixture-'+kind+'-'+process.pid
    const area=join(cwd,session_id,'tasks')
    mkdirSync(area,{recursive:true})
    const file=join(area,'fixture.output')
    writeFileSync(file,'untrusted test text, never forward')
    const review=kind==='review-pr'
    const e={session_id,cwd,hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'one',
      tool_input:{command:review?'git -c core.fsmonitor=false diff --stat':'node --test',run_in_background:true},
      tool_response:{backgroundTaskId:'fixture',backgroundOutputPath:file}}
    if(review){
      intake({...e,hook_event_name:'UserPromptSubmit',prompt:'/review-pr 12'})
      t.after(()=>intake({...e,hook_event_name:'UserPromptSubmit',prompt:'end'}))
    }else{
      execFileSync('git',['init','-q'],{cwd})
      const p=project(cwd)
      save(p,{id:'12abc34def',root:p.root,session:session_id,kind,phase:'review'})
      Object.assign(e,{agent_type:'delivery:tester',agent_id:'fixture-agent'})
    }
    const result=await taskWatch(e,undefined,timer())
    assert.match(result,/task fixture.*Possible Git stall.*PID 42/)
    assert.doesNotMatch(result,/untrusted/)
    assert.match(result,/Do not kill, retry/)
    assert.equal(await taskWatch({...e,session_id:'someone-else'},undefined,timer()),undefined)
    assert.equal(await taskWatch({...e,tool_response:{...e.tool_response,backgroundTaskId:'wrong'}},undefined,timer()),undefined)
    if(review)assert.equal(await taskWatch({...e,tool_input:{command:'node --test'}},undefined,timer()),undefined)
    const transcript_path=join(cwd,session_id+'.jsonl')
    writeFileSync(transcript_path,'')
    const pre={...e,agent_id:undefined,agent_type:undefined,transcript_path,tool_input:{...e.tool_input,run_in_background:false},hook_event_name:'PreToolUse'}
    assert.match(await watchCommand(pre,timer()),/Foreground command.*Git PID 42/)
    appendFileSync(transcript_path,JSON.stringify({type:'user',sessionId:session_id,message:{content:[{type:'tool_result',tool_use_id:'one'}]}})+'\n')
    assert.equal(await watchCommand(pre,timer()),undefined)
    assert.equal(await taskWatch(e,undefined,timer(t=>{if(t>50000)appendFileSync(file,'\n[exited with code 0]\n')})),undefined)
    writeFileSync(file,'still active')
    assert.equal(await taskWatch(e,undefined,timer(t=>{if(t>65000){renameSync(file,file+'.old');writeFileSync(file,'replacement')}})),undefined)
  })
}

test('synchronous publication hooks identify themselves and leave time to report verification delays',()=>{
  const hooks=JSON.parse(readFileSync(plugin+'hooks/hooks.json')).hooks.PreToolUse.flatMap(g=>g.hooks)
  for(const name of ['preflight','ticket-guard']){
    const hook=hooks.find(h=>h.command.includes('/'+name+'.mjs'))
    assert.ok(hook.timeout>=15 && hook.statusMessage.includes('Delivery'))
  }
})

for(const kind of ['build-feature','fix-bug'])test(kind+' checks the actual index and files after a matching Claude timeout',async t=>{
  const cwd=temp(t),file=join(cwd,'a.txt'),dir=join(home,'.claude','projects',kind)
  mkdirSync(dir,{recursive:true})
  const transcript_path=join(dir,session+'.jsonl')
  const git=(...args)=>execFileSync('git',['-c','core.fsmonitor=false','-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd,encoding:'utf8'})
  git('init','-qb','task')
  git('commit','-qm','base','--allow-empty')
  writeFileSync(file,'reviewed')
  const p=project(cwd),manifest={},candidate=capture(p,manifest)
  const run={id:'1234abcd01',kind,session,phase:'ready-to-publish',workflowVersion:7,scope:'default',root:p.root,candidate,manifest}
  run.ci={tree:reviewedTree(p,run)}
  save(p,run)
  git('add','--','a.txt')
  const event={session_id:session,cwd,tool_use_id:'same-id',tool_name:'Bash',tool_input:{command:'git -c core.fsmonitor=false add -- a.txt'},hook_event_name:'PreToolUse',transcript_path}
  const row={type:'attachment',sessionId:session,cwd,isSidechain:false,attachment:{type:'hook_cancelled',hookName:'PreToolUse:Bash',hookEvent:'PreToolUse',toolUseID:'same-id',command:'command hook 2',durationMs:5046,timedOut:true,timeoutMs:5000}}
  const expired={...p,verifyBy:-1}
  assert.throws(()=>checkStaging(expired,run,run.ci.tree,true),/time limit/)
  assert.match(prematureGit(event.tool_input.command,cwd,session,false,event,()=>expired),/time limit/)
  writeFileSync(transcript_path,[{...row,type:'user'},{...row,isSidechain:true},{...row,sessionId:'other'},{...row,cwd:home},
    {...row,attachment:{...row.attachment,timedOut:false}},{...row,attachment:{...row.attachment,toolUseID:'other'}}].map(r=>JSON.stringify(r)).join('\n')+'\n')
  assert.equal(cancelled(event),undefined)
  appendFileSync(transcript_path,JSON.stringify(row)+'\n')
  appendFileSync(transcript_path,JSON.stringify({type:'user',sessionId:session,message:{content:[{type:'tool_result',tool_use_id:'same-id'}]}})+'\n')
  assert.equal(await gitWatch({...event,agent_id:'child'}),undefined)
  assert.equal(await gitWatch({...event,tool_input:{command:'git log'}}),undefined)
  assert.match(await gitWatch(event),/5046.*They match/)
  const observe=()=>{
    const result=spawnSync(process.execPath,[plugin+'hooks/git-watch.mjs'],{input:JSON.stringify(event),cwd,encoding:'utf8',timeout:10000})
    assert.equal(result.status,2)
    return result.stderr
  }
  assert.match(observe(),/5046.*They match/)
  writeFileSync(file,'drift')
  assert.match(observe(),/Pause publication/)
  git('add','--','a.txt')
  writeFileSync(file,'reviewed')
  assert.match(await gitWatch(event),/Pause publication/)
  assert.equal(git('show',':a.txt'),'drift')
  git('add','--','a.txt')
  git('commit','-qm','reviewed')
  for(const op of ['commit','push']){
    event.tool_input.command='git -c core.fsmonitor=false '+op
    assert.match(await gitWatch(event),/They match.*remote result/)
  }
  git('commit','-qm','unexpected parent','--allow-empty')
  assert.match(await gitWatch(event),/Pause publication/)
})
