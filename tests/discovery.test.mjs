import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {project} from '../plugins/delivery/scripts/store.mjs'

const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='discovery-session'
const roles={'build-feature':'analyst','fix-bug':'diagnostician'}
function fixture(t,kind,tier='simple'){
  const cwd=mkdtempSync(join(tmpdir(),'delivery discovery '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  execFileSync('git',['init','-q','-b','feature'],{cwd})
  writeFileSync(join(cwd,'file.ts'),'needle\n')
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[plugin+'scripts/run.mjs',...args],{cwd}))
  const start=run('start',kind,session,tier,'local','none','example','observe result')
  const {dir}=project(cwd)
  function hook(tool_name,tool_input,role=roles[kind],extra={}){
    const event={cwd,session_id:session,agent_type:role?'delivery:'+role:undefined,agent_id:role?'worker':undefined,tool_name,tool_input,...extra}
    const path=plugin+'hooks/'+(tool_name==='Agent'?'route':'preflight')+'.mjs'
    const out=execFileSync(process.execPath,[path],{input:JSON.stringify(event),cwd,encoding:'utf8'})
    if(out)return JSON.parse(out).hookSpecificOutput
  }
  return {run,hook,start,dir,cwd}
}

for(const kind of Object.keys(roles)){
  test(kind+' narrows each discovery assignment before launch and leaves implementation alone',t=>{
    const {start,hook,run}=fixture(t,kind,'complex')
    const role=roles[kind],guide=kind==='build-feature'?'design':'debugging'
    const header='Risk: standard\nRead this guide first using Read: "'+plugin+'superpowers/'+guide+'.md"\n'
    const input={prompt:header+'x'.repeat(4400),model:'sonnet',effort:kind==='build-feature'?'medium':'high',subagent_type:'delivery:'+role}
    const bad=hook('Agent',input,'')
    assert.equal(bad?.permissionDecision,'deny')
    assert.match(bad.permissionDecisionReason,/one question.*2400/i)
    assert.equal(hook('Agent',{...input,prompt:header+'one issue'},''),undefined)
    assert.equal(hook('Agent',input,'',{session_id:'other-session'}),undefined)
    assert.equal(start.progress.budget.discovery.handBackAfter,32)
    assert.equal(run('implement',start.id,'cause and focused check').progress.budget.discovery,undefined)
    assert.equal(hook('Agent',input,''),undefined)
  })
  test(kind+' mixes tools in one discovery allowance, then returns evidence without blocking reproduction',t=>{
    const {hook,run,start,dir,cwd}=fixture(t,kind)
    const probe=i=>{
      if(i%4===0)return hook('Read',{file_path:join(cwd,'file.ts')})
      if(i%4===1)return hook('Glob',{pattern:'*.ts'})
      if(i%4===2)return hook('Grep',{pattern:'needle'})
      return hook('Bash',{command:'grep -n needle file.ts'})
    }
    for(let i=1;i<=16;i++){
      const result=probe(i)
      if(i===8||i===16){
        assert.match(result?.additionalContext??'',i===8?/focus|reproduc/i:/hand back/i)
        assert.equal(result.permissionDecision,undefined)
      }else assert.equal(result,undefined)
      if(i===9){
        run('stage',start.id,'waiting-user')
        assert.equal(probe(i),undefined)
        run('stage',start.id,'return')
      }
    }
    assert.equal(probe(17)?.permissionDecision,'deny')
    for(const command of ['node "'+plugin+'scripts/inspect.mjs" search . needle "*.ts"','git -c core.fsmonitor=false diff HEAD'])
      assert.equal(hook('Bash',{command})?.permissionDecision,'deny')
    assert.match(probe(18).permissionDecisionReason,/missing|blocker/)
    assert.equal(hook('Bash',{command:'node --test case.test.js'}),undefined)
    assert.equal(hook('Read',{file_path:'file.ts'},roles[kind],{agent_id:'second-worker'}),undefined)
    assert.equal(hook('Read',{file_path:'file.ts'},roles[kind],{session_id:'another-session'}),undefined)
    assert.equal(hook('Grep',{pattern:'needle'},'reviewer'),undefined)
    const more=hook('Bash',{command:'grep needle . --include=*.ts'})
    assert.equal(more.permissionDecision,'deny')
    assert.equal(more.updatedInput,undefined)
    assert.equal(hook('Read',{file_path:'file.ts'},'architect'),undefined)
    assert.equal(hook('Bash',{command:'git status'},''),undefined)
    const counters=readdirSync(dir).filter(n=>n.includes('.reads-'))
    assert.ok(counters.length>=2)
    for(const name of counters)assert.match(readFileSync(join(dir,name),'utf8'),/^\.+$/)
    run('implement',start.id,'repro details')
    assert.equal(probe(19),undefined)
    assert.equal(run('resume',kind,session,start.id).progress.budget.discovery.handBackAfter,16)
    assert.equal(probe(20),undefined)
  })
  test(kind+' corrects only literal search filters on confirmed paths and preserves all permission checks',t=>{
    const {hook,run,start}=fixture(t,kind,'standard')
    const command='grep -rnE "one|two" . file.ts --include=*.ts --include=*.tsx --exclude-dir=generated'
    const input={command,description:'Inspect the two paths',timeout:8500,run_in_background:false}
    for(const role of ['','diagnostician','developer']){
      const out=hook('Bash',input,role)
      assert.deepEqual(out?.updatedInput,{...input,command:command.replace('*.ts ','"*.ts" ').replace('*.tsx','"*.tsx"')})
      assert.equal(out.permissionDecision,undefined)
      assert.equal(hook('Bash',out.updatedInput,role),undefined)
    }
    for(const cmd of ['grep -rn "abc" . --include=*.cs -l','grep -rl -i "abc" . --include=*.ts --exclude=*.spec.ts','rg -n foo . --glob=*.ts']){
      const out=hook('Bash',{command:cmd},'developer')
      assert.equal(out?.updatedInput?.command,cmd.replace(/=(\*\.[\w.]+)/g,'="$1"'))
    }
    const blocked=(cmd,extra)=>hook('Bash',{command:cmd},'developer',extra)
    assert.match(blocked(command.replace('file.ts','missing.ts')).permissionDecisionReason,/Glob/)
    for(const cmd of [command+'; echo end',command+' && npm test',command+' > file',command+' | cat',
      command+' $(other)',command+' --unknown',command+' *.ts','grep foo . --include=*.{ts,js}',
      'grep -- needle . --include=*.ts', "grep '-e' --include=*.ts .", 'grep foo ../missing-file-29aea.ts --include=*.ts','grep -e --include=*.ts .','grep needle --include=*.ts',
      'rg --pre=other needle . --glob=*.ts','node --test --test-name-pattern=abc* file.ts']){
      const out=blocked(cmd)
      assert.equal(out?.updatedInput,undefined,cmd)
      assert.equal(out?.permissionDecision,'deny',cmd)
    }
    assert.equal(blocked(command,{session_id:'other-session'}).updatedInput,undefined)
    assert.equal(hook('Bash',input,'another-plugin'),undefined)
    assert.equal(hook('Bash',input,'tester').permissionDecision,'deny')
    assert.match(blocked('grep -rnoE "[^;{]{0,60}needle[^;}]{0,60}" .').permissionDecisionReason,/context/)
    assert.equal(blocked('grep -rnE "[^a]{0,4}needle" .'),undefined)
    assert.equal(start.progress.budget.discovery.handBackAfter,24)
    run('implement',start.id,'scope',command)
    const gate=blocked(command)
    assert.equal(gate?.permissionDecision,'deny')
    assert.equal(gate.updatedInput,undefined)
  })
}
