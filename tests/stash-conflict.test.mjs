import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const gate='node --version'
const session='stash-session'

// Uncommitted work moved onto a newer base with git stash apply, which conflicts in the guide.
function fixture(t,guide){
  const cwd=mkdtempSync(join(tmpdir(),'delivery stash '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd},stdio:['pipe','pipe','pipe']}
  const exec=(...args)=>spawnSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],opts)
  const git=(...args)=>{
    const r=exec(...args)
    assert.equal(r.status,0,args.join(' ')+' '+r.stderr)
    return r.stdout.trim()
  }
  const write=(file,data)=>writeFileSync(join(cwd,file),data)
  git('init','-q','-b','main')
  write('api','before')
  write('guide','start\n')
  git('add','.')
  git('commit','-qm','base')
  git('remote','add','origin','git@ssh.dev.azure.com:v3/example/Project/project')
  git('switch','-qc','topic')
  write('guide','start\nours\n')
  git('stash','push','-q')
  write('guide','start\ntheirs\n')
  git('commit','-qam','newer base')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const hook=(name,event)=>{
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input:JSON.stringify({cwd,session_id:session,...event})})
    return out && JSON.parse(out).hookSpecificOutput.permissionDecisionReason
  }
  const bash=(command,role)=>hook('preflight',{tool_name:'Bash',agent_type:role,agent_id:role?'worker':undefined,tool_input:{command}})
  const {id}=run('start','fix-bug',session,'standard','pr','none','outcome','records')
  run('policy',id,'hybrid','trusted project instructions','project-build')
  run('implement',id,'one outcome',gate)
  assert.equal(exec('stash','apply').status,1)
  write('api','changed')
  write('guide',guide)
  const {candidate:{token}}=run('verify',id,'none')
  const {checks:{checkId}}=run('final',id,token,'reviewer',gate)
  assert.equal(bash(gate,'delivery:tester'),'')
  hook('usage',{agent_id:'worker',agent_type:'delivery:tester',hook_event_name:'SubagentStop',
    last_assistant_message:'DELIVERY '+checkId+' R1=CI G1=PASS SCOPE=PASS'})
  return {git,write,bash,publish:()=>call('prepublish',id,token,'reviewer,tester','CI|api|run build')}
}

test('a conflict from a restored stash is published once it is resolved, and only with every reviewed file staged',t=>{
  const {git,bash,publish}=fixture(t,'start\ntheirs\nours\n')
  assert.match(bash('git add guide'),/prepublish/)
  const result=publish()
  assert.equal(result.status,0,result.stderr)
  assert.match(bash('git commit -m change'),/resolved|Stage/)
  assert.equal(bash('git add api guide'),'')
  git('add','guide')
  assert.match(bash('git commit -m change'),/Stage/)
  git('add','api')
  assert.equal(bash('git commit -m change'),'')
  git('commit','-qm','change')
  assert.equal(bash('git push origin topic'),'')
})

test('a conflict from a restored stash with markers left in it is refused',t=>{
  const {publish}=fixture(t,'start\n<<<<<<< Updated upstream\ntheirs\n=======\nours\n>>>>>>> Stashed changes\n')
  assert.match(publish().stderr,/Conflict markers remain in guide/)
})

test('a file changed after the review is refused while its conflict is still in the index',t=>{
  const {write,publish}=fixture(t,'start\ntheirs\nours\n')
  write('guide','start\nours\n')
  assert.notEqual(publish().status,0)
})
