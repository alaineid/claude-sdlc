import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,symlinkSync,appendFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync,spawnSync} from 'node:child_process'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const hooks=JSON.parse(readFileSync(root+'hooks/hooks.json')).hooks.PreToolUse
const session='scoped-repair'
const first='save.js|submit|keep validated name|test stale saves'
// Overlapping anchors stay separate, so this pair still takes turns.
const second='save.js|submit|preserve paid name|test returned cases'
const header='Risk: high\nRead this guide first using Read: "'+root+'superpowers/verification.md"\n'

function setup(t,kind='fix-bug'){
  const cwd=mkdtempSync(join(tmpdir(),'delivery repairs '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  execFileSync('git',['init','-q','-b','task'],opts)
  const edit=(name,v)=>writeFileSync(join(cwd,name),v)
  edit('save.js','initial')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const result=call(...args)
    assert.equal(result.status,0,result.stderr)
    return JSON.parse(result.stdout)
  }
  const hook=(tool_name,tool_input,extra={})=>{
    const h=hooks.find(h=>new RegExp(h.matcher).test(tool_name))
    if(!h)return
    const script=h.hooks[0].command.split('/hooks/')[1].split('"')[0]
    const input=JSON.stringify({cwd,session_id:session,tool_name,tool_input,...extra})
    const result=execFileSync(process.execPath,[root+'hooks/'+script],{...opts,input})
    if(result)return JSON.parse(result).hookSpecificOutput
  }
  const {id}=run('start',kind,session,'complex','local','none','save','valid name')
  run('implement',id,'reuse the existing test','npm test')
  const {candidate}=run('verify',id,'none')
  const revise=['revise',id,candidate.token,'blocker','Review findings']
  const path=join(cwd,'.git','delivery-v1',id)
  return {run,call,edit,hook,cwd,id,revise,path}
}

for(const kind of ['build-feature','fix-bug'])test(kind+' keeps one review round but requires incremental evidence for each repair',t=>{
  const {run,call,id,edit,revise}=setup(t,kind)
  assert.match(call(...revise).stderr,/path/)
  const plan=run(...revise,first,second)
  assert.equal(plan.repair.total,2)
  assert.equal(plan.repair.current.id,'F1.1')
  assert.match(call('verify',id,'none','--full').stderr,/F1.1/)
  edit('test.js','new regression')
  assert.equal(run('report',id).repair.targetChanged,false)
  assert.match(call('resolved',id,'F1.1','test passed').stderr,/unchanged/)
  edit('save.js','first fix')
  assert.equal(run('report',id).repair.targetChanged,true)
  assert.match(call('resolved',id,'F1.2','passed').stderr,/F1.1/)
  const after=run('resolved',id,'F1.1','stale saves now pass')
  assert.equal(after.repair.completed,1)
  assert.equal(after.repair.current.id,'F1.2')
  assert.equal(after.repair.targetChanged,false)
  assert.match(call('resolved',id,'F1.2','passed').stderr,/unchanged/)
  run('resume',kind,'session-resumed',id)
  assert.match(call('verify',id,'none').stderr,/F1.2/)
  edit('save.js','both fixes')
  assert.equal(run('resolved',id,'F1.2','returned case passes').repair.completed,2)
  assert.equal(run('verify',id,'none').progress.round,2)
})

test('repair routing refuses a batch, stale developer continuation and oversized scope',t=>{
  const {run,hook,path,revise}=setup(t)
  const agent=prompt=>hook('Agent',{subagent_type:'delivery:developer',model:'opus',effort:'high',prompt:header+prompt})
  assert.match(agent('Fix six things').permissionDecisionReason,/frozen/)
  const plan=run(...revise,first,second)
  const line=plan.repair.prompt
  assert.equal(agent(line+'\nUse fixture A.'),undefined)
  for(const prompt of ['Fix six things plus open questions.',line.replace('F1.1','F1.2'),line+'\n'+line,line+'\n'+'x'.repeat(3000)])
    assert.equal(agent(prompt).permissionDecision,'deny')
  appendFileSync(path+'.usage',JSON.stringify({agent:'old',role:'developer'})+'\n')
  assert.equal(hook('SendMessage',{to:'old',message:'Please fix all six'}).permissionDecision,'deny')
  assert.equal(hook('SendMessage',{to:'other',message:'continue'}),undefined)
  assert.equal(hook('SendMessage',{to:'old',message:'Please fix all six'},{session_id:'unrelated'}),undefined)
})

test('revision inspection guard counts across tools and resets for a real target edit',t=>{
  const {run,edit,hook,revise,id}=setup(t)
  run(...revise,first,second)
  const dev={agent_type:'delivery:developer',agent_id:'d1'}
  const read=(extra=dev)=>hook('Read',{file_path:'save.js',limit:30},extra)
  for(let i=0;i<4;i++)for(const [tool,input] of [
    ['Read',{file_path:'save.js'}],['Bash',{command:'sed -n 1,80p save.js'}],['Glob',{pattern:'*.js'}],['Grep',{pattern:'a'}]
  ]){
    const notice=hook(tool,input,dev)
    if(i===1 && tool==='Grep')assert.match(notice.additionalContext,/hand back/i)
    assert.notEqual(notice?.permissionDecision,'deny')
  }
  edit('test.js','testing')
  assert.match(read().permissionDecisionReason,/hand back/i)
  assert.equal(hook('Bash',{command:'cat save.js'},dev).permissionDecision,'deny')
  assert.equal(hook('Bash',{command:'npm test -- save'},dev),undefined)
  assert.match(hook('Bash',{command:'npm test'},dev).permissionDecisionReason,/tester/)
  assert.equal(read({...dev,agent_id:'d2'}),undefined)
  assert.equal(read({...dev,agent_type:'delivery:reviewer'}),undefined)
  assert.equal(read({...dev,session_id:'other'}),undefined)
  assert.equal(read({}),undefined)
  edit('save.js','fix one')
  assert.notEqual(read()?.permissionDecision,'deny')
  run('resolved',id,'F1.1','observed expected result')
  assert.equal(read(),undefined)
})

test('repair targets cannot escape the project and can be corrected after a handback',t=>{
  const {run,call,cwd,id,edit,revise}=setup(t)
  symlinkSync(tmpdir(),join(cwd,'outside'))
  revise[2]=run('verify',id,'none').candidate.token
  for(const target of ['../other','outside/other','/tmp/other','.git/config','wrong|format','']){
    assert.match(call(...revise,first.replace('save.js',target)).stderr,/path|checkout/)
  }
  const item=run(...revise,first).repair.current.id
  const result=run('retarget',id,item,first.replace('save.js','new file.js'))
  assert.equal(result.repair.current.path,'new file.js')
  edit('new file.js','new handler')
  run('resolved',id,item,'tested save')
  assert.equal(run('verify',id,'none').verification.mode,'focused')
})

test('1.6 checkpoints retain their original revise and developer protocol',t=>{
  const {run,hook,revise,id,path,edit}=setup(t)
  const file=path+'.json'
  const old=JSON.parse(readFileSync(file))
  old.workflowVersion=3
  writeFileSync(file,JSON.stringify(old))
  appendFileSync(path+'.usage',JSON.stringify({agent:'old',role:'developer'})+'\n')
  assert.equal(run(...revise).repair,undefined)
  assert.equal(hook('SendMessage',{to:'old',message:'Continue'}),undefined)
  assert.equal(hook('Agent',{subagent_type:'delivery:developer',model:'opus',effort:'high',prompt:header+'Finish save'}),undefined)
  edit('save.js','save fixed')
  assert.equal(run('verify',id,'none').verification.mode,'focused')
})

test('a six-finding review exposes only the active assignment until each target changes',t=>{
  const {run,edit,revise,id}=setup(t)
  const repairs=Array.from({length:6},(_,i)=>'product-'+i+'.js|submit|restore case '+i+'|check case '+i)
  let result=run(...revise,...repairs)
  for(const [i,repair] of repairs.entries()){
    assert.equal(result.repair.prompt,'Repair: F1.'+(i+1)+' | '+repair.split('|').join(' | '))
    assert.equal(result.repair.completed,i)
    assert.equal(result.repair.total,6)
    edit(result.repair.current.path,'change '+i)
    result=run('resolved',id,result.repair.current.id,'case '+i+' passed')
  }
  assert.equal(result.repair.completed,6)
  assert.equal(result.next,'refreeze-and-review')
  assert.equal(run('verify',id,'none').progress.round,2)
  assert.equal(run('report',id).run.repairHistory.length,6)
})
