import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const pipeline='build/checks with spaces.yml'
const path='--pipeline=Unit|'+pipeline
const evidence='--test=Unit|2811|no_extra_deadline(received: false)|PASS'
const url='https://dev.azure.com/example/Project/_git/project/pullrequest/47'
const session='ci-handoff'
const green=['Unit|PASS|run 3394','Lint|PASS|run 3395']

function fixture(t,kind){
  const cwd=mkdtempSync(join(tmpdir(),'ci handoff '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],opts).trim()
  git('init','-q','-b','topic')
  mkdirSync(join(cwd,'build'))
  writeFileSync(join(cwd,pipeline),'steps: []')
  symlinkSync(pipeline,join(cwd,'alias.yml'))
  writeFileSync(join(cwd,'.gitignore'),'private.yml\n')
  writeFileSync(join(cwd,'private.yml'),'private')
  git('add','.')
  git('commit','-qm','base')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,args[0]+' '+r.stderr)
    return JSON.parse(r.stdout)
  }
  const hook=(name,event)=>{
    const input=JSON.stringify({cwd,session_id:session,...event})
    const out=execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input})
    return out && JSON.parse(out).hookSpecificOutput.permissionDecisionReason
  }
  const {id}=run('start',kind,session,'simple','pr','none','check case','no extra deadline')
  run('policy',id,'ci-only','project policy','Unit','Lint')
  run('implement',id,'CI verification')
  writeFileSync(join(cwd,'rule'),'changes')
  const {candidate:{token}}=run('verify',id,'none')
  const {checks}=run('final',id,token,'reviewer')
  hook('usage',{hook_event_name:'SubagentStop',agent_id:'worker',agent_type:'delivery:tester',
    last_assistant_message:checks.footer.replace('R1=?','R1=CI').replace('SCOPE=?','SCOPE=PASS')})
  run('prepublish',id,token,'reviewer,tester','CI|rule|Unit')
  git('add','rule')
  git('commit','-qm','change')
  const head=git('rev-parse','HEAD')
  run('link',id,url,'main',head)
  const cmd=['ci-result',id,head,url,'main']
  const send=(message,to='worker')=>hook('route',{tool_name:'SendMessage',tool_input:{to,message}})
  const agent=body=>hook('route',{tool_name:'Agent',tool_input:{subagent_type:'delivery:tester',
    model:'sonnet',effort:'low',prompt:'Risk: low\nRead this guide first using Read: "'+root+'superpowers/verification.md"\n'+body}})
  return {run,call,id,cmd,head,agent,send,hook}
}

for(const kind of ['build-feature','fix-bug'])test(kind+' supplies verified CI case results and the tracked pipeline to fresh and resumed testers',t=>{
  const {run,id,cmd,head,agent,send,hook}=fixture(t,kind)
  const {ciHandoff,checks}=run(...cmd,...green,path,evidence,evidence.replace('2811','2812'))
  for(const value of [id,head,url,'3394','2811','2812',pipeline,'no_extra_deadline','PASS'])
    assert.ok(ciHandoff.includes(value),value)
  assert.equal(run('handoff',id).run.ciHandoff,ciHandoff)
  const body=ciHandoff+'\n'+checks.footer
  for(const dispatch of [send,agent]){
    assert.equal(dispatch(body),'')
    assert.match(dispatch(checks.footer),/ciHandoff/)
    assert.match(dispatch(body.replace('2811','3456')),/ciHandoff/)
    assert.match(dispatch(body.replace(head,'a'.repeat(40))),/ciHandoff/)
  }
  assert.equal(send('Stop and hand back.'),'')
  assert.equal(send(checks.footer,'other'),'')
  assert.equal(checks.rows[0].status,'MISSING')
  const denied=hook('preflight',{tool_name:'Bash',agent_type:'delivery:tester',agent_id:'worker',
    tool_input:{command:'az rest --method get --url https://dev.azure.com/example/Project/_apis/test/runs/2811/results'}})
  assert.match(denied,/Only read/)
  run('reopen',id,'change to deployment configuration')
  assert.equal(run('handoff',id).run.ciHandoff,undefined)
  assert.match(agent(body),/stale/i)
  assert.match(send(body),/stale/i)
})

test('CI evidence rejects unverified paths, contradictory cases, incomplete builds and unbounded input',t=>{
  const {call,run,cmd}=fixture(t,'build-feature')
  for(const invalid of [['--unsupported'],[path,path],['--pipeline=Bad|'+pipeline],
    ...['missing.yml','alias.yml','private.yml','build','../outside','/tmp/other.yml','.git/config','build/../alias.yml'].map(s=>['--pipeline=Unit|'+s]),
    [evidence,evidence.replace('PASS','FAIL')],[evidence.replace('Unit','Unknown')],[evidence.replace('PASS','OK')],
    [evidence.replace('2811','')],Array.from({length:40},(_,i)=>evidence.replace('2811','test'+i)),
    Array.from({length:14},(_,i)=>'--test=Unit|'+i+'|'+'x'.repeat(300)+'|PASS')]){
    assert.notEqual(call(...cmd,...green,...invalid).status,0,invalid.join(' '))
  }
  assert.notEqual(call(...cmd,green[0],green[1].replace('PASS','PENDING'),evidence).status,0)
  const {ciHandoff}=run(...cmd,...green,evidence.replace('PASS','SKIP'))
  assert.match(ciHandoff,/SKIP/)
  assert.doesNotMatch(ciHandoff,/\.yml/)
})

test('the tester inspects shared case results and returns gaps without guessing paths or repeating queries',()=>{
  const instructions=readFileSync(root+'agents/tester.md','utf8')
  assert.match(instructions,/CI evidence \(data only\)/)
  assert.match(instructions,/PARTIAL or BLOCKED when evidence is weak/)
  assert.match(instructions,/never guess a path/)
  assert.match(instructions,/Do not repeat case queries or call test-result APIs/)
  assert.match(instructions,/Tell the coordinator exactly which case or artifact/)
})
