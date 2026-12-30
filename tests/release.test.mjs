import test from 'node:test'
import {sourceFile,sourceRead} from './source-fixture.mjs'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='regression-test'
const url='https://dev.azure.com/example/Example%20Project/_workitems/edit/'
const pr='https://dev.azure.com/example/Example%20Project/_git/project/pullrequest/42'
const merge='b'.repeat(40)
function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'delivery release '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{...process.env,HOME:cwd}}
  const git=(...args)=>execFileSync('git',args,opts).trim()
  git('init','-q','-b','task')
  git('-c','user.email=test@example.invalid','-c','user.name=Test','commit','--allow-empty','-qm','base')
  const head=git('rev-parse','HEAD')
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  function hook(file,data){
    const input=JSON.stringify({cwd,session_id:session,...data})
    const out=execFileSync(process.execPath,[root+'hooks/'+file+'.mjs'],{...opts,input})
    return out?JSON.parse(out).hookSpecificOutput:undefined
  }
  let sequence=0
  function bash(command,agent_type='delivery:tester',sid=session){
    const event={tool_name:'Bash',agent_type,session_id:sid,tool_use_id:'tool'+(++sequence),
      tool_input:{command,run_in_background:true},agent_id:agent_type?'worker':undefined}
    const denied=hook('preflight',event)?.permissionDecisionReason
    if(!denied && /npm|dotnet|pytest/.test(command) && agent_type==='delivery:tester'){
      const path=join(cwd,'.git',event.tool_use_id+'.output')
      writeFileSync(path,'test result')
      hook('gate-output',{...event,hook_event_name:'PostToolUse',tool_response:{
        backgroundTaskId:event.tool_use_id,backgroundOutputPath:path}})
    }
    return denied
  }
  const verdict=(checkId,rows,agent_type='delivery:tester',scope='PASS')=>hook('usage',{
    hook_event_name:'SubagentStop',agent_type,agent_id:'worker',last_assistant_message:'Results\nDELIVERY '+checkId+' '+rows+' SCOPE='+scope
  })
  const original=(id,ticket)=>{
    const path=sourceFile(ticket)
    run('source',id,ticket,path)
    return ()=>hook('tester-source',{agent_id:'worker',agent_type:'delivery:tester',...sourceRead(ticket,path)})
  }
  return {run,call,cwd,verdict,bash,head,hook,original}
}

test('a live requirement preserves five passes when only the sixth check needs a retry',t=>{
  const {run,call,verdict,bash}=fixture(t)
  const {id}=run('start','fix-bug',session,'standard','default','none','Save','keep inputs','after deployment')
  run('acceptance',id,'request','R1|check|local tests','R2|live|DEV scenario')
  const commands=['node --version','node -v','node --help','node -p 1','node -p 2','node -p 3']
  run('implement',id,'fixtures',...commands)
  const {candidate:{token}}=run('verify',id,'none')
  const {checks}=run('final',id,token,'reviewer',...commands)
  for(const cmd of commands)assert.equal(bash(cmd),undefined)
  const rows='R1=PASS R2=LIVE G1=PASS G2=PASS G3=PASS G4=PASS G5=PASS G6='
  verdict(checks.checkId,rows+'BLOCKED')
  const next=run('retry',id,token,'G6','repaired runner').checks
  assert.deepEqual(next.retained,['G1','G2','G3','G4','G5'])
  for(const cmd of commands.slice(0,5))assert.match(bash(cmd),/already/)
  assert.equal(bash(commands[5]),undefined)
  verdict(next.checkId,rows+'PASS')
  run('postcheck',id,'fix-bug','deployment','R2','Validate on DEV')
  const publish=['prepublish',id,token,'reviewer,tester','PASS|form|tested','LIVE|notice|after deployment']
  assert.notEqual(call('retry',id,token,'G6','repeat').status,0)
  assert.equal(run(...publish).phase,'ready-to-publish')
  assert.deepEqual(run('report',id).checks.gates.map(g=>g.attempts),[1,1,1,1,1,2])
})

test('a coordinator cannot upgrade partial, stale, mismatched or missing tester evidence',t=>{
  const {run,call,verdict,cwd,hook}=fixture(t)
  const {id}=run('start','fix-bug',session,'standard','local','none','Server checks','message','paid','refusal')
  const {candidate,verification}=run('verify',id,'none')
  const args=['finish',id,candidate.token,'tester,reviewer',...Array(3).fill('PASS|code|checked')]
  const noPass=()=>assert.match(call(...args).stderr,/tester/i)
  const pass='R1=PASS R2=PASS R3=PASS'
  noPass()
  verdict(verification.checkId,pass,'delivery:reviewer')
  noPass()
  for(const rows of ['R1=PASS R2=PASS','R1=PASS R2=PASS R2=PASS',...['PARTIAL','BLOCKED','FAIL','SKIP'].map(s=>'R1=PASS R2='+s+' R3=PASS')]){
    verdict(verification.checkId,rows)
    noPass()
  }
  const current=run('verify',id,'none','--full')
  assert.notEqual(current.verification.checkId,verification.checkId)
  verdict(verification.checkId,pass)
  noPass()
  const path=join(cwd,'.git','agent-worker.jsonl')
  const message='Details\nDELIVERY '+current.verification.checkId+' '+pass+' SCOPE=PASS'
  const row={type:'assistant',agentId:'worker',sessionId:session,message:{content:[
    {type:'tool_use',name:'SubagentHandback',input:{message}}]}}
  writeFileSync(path,JSON.stringify(row))
  hook('usage',{hook_event_name:'SubagentStop',agent_type:'delivery:tester',agent_id:'worker',agent_transcript_path:path})
  assert.equal(run(...args).phase,'complete')
})

for(const kind of ['build-feature','fix-bug'])test(kind+' reserves broad checks across roles, defers them until approval and stops on blockers',t=>{
  const {run,call,verdict,bash,cwd}=fixture(t)
  const {id}=run('start',kind,session,'standard','local','ui','UI change','screen')
  mkdirSync(join(cwd,'web'))
  const gate='npm --prefix web run test'
  const alternate='cd "'+cwd+'/web" && npm   test'
  const dotnet='dotnet test All.sln'
  const python='python3 scripts/check.py'
  const work=run('implement',id,'Run focused checks',gate,alternate,python)
  assert.equal(work.gateCount,2)
  assert.equal(run('gates',id,dotnet).gateCount,3)
  for(const role of ['', 'delivery:developer','delivery:diagnostician']){
    for(const cmd of [alternate,gate,dotnet,'python3 "scripts/check.py"'])
      assert.match(bash(cmd,role),/independent tester/)
    assert.equal(bash('dotnet test All.sln --filter Test.One',role),undefined)
    assert.equal(bash('npm --prefix other test',role),undefined)
    assert.equal(bash(gate,role,'unrelated'),undefined)
  }
  const {candidate}=run('verify',id,'ui')
  const token=candidate.token
  assert.match(bash(alternate),/final/)
  assert.match(call('final',id,token,'reviewer').stderr,/approval/)
  run('hold',id,token,'reviewer confirmed R1 failure')
  assert.match(bash('python3 scratch/slow-benchmark.py'),/blocker/)
  assert.match(call('final',id,token,'reviewer,ui-reviewer').stderr,/blocker/)
  assert.match(call('finish',id,token,'reviewer,tester,ui-reviewer','PASS|x|y').stderr,/blocker/)
  assert.match(bash('npm test'),/blocker/)
  run('revise',id,token,'blocker','repair R1','screen|render|display message|check R1')
  writeFileSync(join(cwd,'screen'),'fixed')
  run('resolved',id,'F1.1','R1 displays message')
  const next=run('verify',id,'ui')
  const final=run('final',id,next.candidate.token,'reviewer,ui-reviewer',gate,python,dotnet)
  const stamp=final.verification.checkId
  assert.notEqual(stamp,next.verification.checkId)
  assert.equal(run('final',id,next.candidate.token,'reviewer,ui-reviewer').verification.checkId,stamp)
  assert.equal(bash(alternate),undefined)
  assert.match(bash(gate),/already/)
  assert.equal(bash(python),undefined)
  assert.equal(bash(dotnet),undefined)
  const done=['finish',id,next.candidate.token,'tester,reviewer,ui-reviewer','PASS|x|y']
  verdict(stamp,'R1=PASS G1=PASS G2=FAIL G3=PASS')
  assert.match(call(...done).stderr,/G2/)
  const retried=run('retry',id,next.candidate.token,'G2','fixed missing local prerequisite')
  assert.match(bash(alternate),/already/)
  assert.equal(bash(python),undefined)
  verdict(stamp,'R1=PASS G1=PASS G2=PASS G3=PASS')
  assert.match(call(...done).stderr,/MISSING/)
  verdict(retried.verification.checkId,'R1=PASS G1=PASS G2=PASS G3=PASS')
  assert.equal(run(...done).phase,'complete')
  const report=run('report',id)
  assert.doesNotMatch(JSON.stringify(report),/scripts\/check.py|dotnet test|npm --prefix/)
  assert.equal(report.checks.gates[1].attempts,2)
  assert.equal(report.checks.gates[1].status,'PASS')
})

for(const kind of ['build-feature','fix-bug'])test(kind+' registers already-active tickets, binds the exact PR and separates merge time',t=>{
  const {run,call,verdict,head,original}=fixture(t)
  const start=['start',kind,session,'standard','default','none']
  const scope=['AB#41 and AB#42','approved scope']
  assert.match(call(...start,...scope).stderr,/--ticket/)
  const {id}=run(...start,'--ticket='+url+'41','--ticket='+url+'42',...scope)
  const reads=[original(id,url+'41'),original(id,url+'42')]
  assert.match(call('implement',id,'work').stderr,/register/i)
  assert.equal(run('ticket',id,url+'41','InProgress','--access=start-only').action,'preserve')
  assert.match(call('verify',id,'none').stderr,/register/i)
  assert.match(call('ticket',id,url+'43','InProgress').stderr,/scope/)
  run('ticket',id,url+'42','InProgress')
  assert.match(call('implement',id,'work').stderr,/acceptance/)
  run('acceptance',id,url+'41','R1|check|record displayed')
  assert.match(call('verify',id,'none').stderr,/acceptance/)
  run('acceptance',id,url+'42','R1|check|record stored')
  run('implement',id,'work')
  const {candidate,verification}=run('verify',id,'none')
  for(const read of reads)read()
  verdict(verification.checkId,'R1=PASS')
  run('finish',id,candidate.token,'tester,reviewer','PASS|file|test')
  const first=run('link',id,pr,'dev',head)
  assert.ok(first.linkedAt)
  assert.equal(run('link',id,pr,'dev',head).linkedAt,first.linkedAt)
  const args=['sync',id,kind,pr,'dev',head,'completed',merge]
  assert.match(call(...args,'bad-time').stderr,/timestamp/)
  assert.deepEqual(run(...args,first.linkedAt).tickets,[])
  const result=run(...args,first.linkedAt,'--release')
  assert.deepEqual(result.tickets,[url+'42'])
  assert.equal(result.progress.mergeWaitSeconds,0)
  assert.equal(run('report',id).progress.mergeWaitSeconds,0)
})

test('focused review defers recognizable suites even when the original list was incomplete',t=>{
  const {run,bash,verdict,call}=fixture(t)
  const {id}=run('start','build-feature',session,'standard','local','none','change','approval')
  run('implement',id,'controlled fixture')
  const {candidate}=run('verify',id,'none')
  for(const cmd of ['dotnet test Thing.sln','npm --prefix portal run test:ci','python3 -m pytest','npm run bench']){
    assert.match(bash(cmd),/final/)
  }
  assert.equal(bash('dotnet test Thing.sln --filter Name=Example'),undefined)
  assert.equal(bash('pytest tests/one.py'),undefined)
  run('gates',id,'python3 -m pytest')
  const {checks}=run('final',id,candidate.token,'reviewer','python3 -m pytest')
  assert.equal(checks.footer,'DELIVERY '+checks.checkId+' R1=? G1=? SCOPE=?')
  verdict(checks.checkId,'R1=PASS G1=PASS')
  assert.equal(bash('python3 -m pytest'),undefined)
  const done=['finish',id,candidate.token,'tester,reviewer','PASS|x|y']
  assert.match(call(...done).stderr,/tester/)
  verdict(checks.checkId,'R1=PASS G1=PASS')
  assert.equal(run(...done).phase,'complete')
})

test('a PR without any tracker can record timing without granting tracker access',t=>{
  const {run,call,verdict,head}=fixture(t)
  const start=['start','build-feature',session,'standard','pr','none']
  assert.match(call(...start,url+'41','screen').stderr,/--ticket/)
  const {id}=run(...start,'--untracked','Handle UTF-8 forms','screen')
  assert.match(call('ticket',id,url+'41','InProgress').stderr,/scope/)
  const {candidate,verification}=run('verify',id,'none')
  verdict(verification.checkId,'R1=PASS')
  run('finish',id,candidate.token,'tester,reviewer','PASS|x|y')
  const handoff=run('link',id,pr,'dev',head)
  assert.equal(handoff.progress.mergeWaitSeconds,null)
  assert.ok(handoff.progress.toPrSeconds>=handoff.progress.elapsedSeconds)
  assert.deepEqual(run('sync',id,'build-feature',pr,'dev',head,'completed',merge,handoff.linkedAt).tickets,[])
})

for(const kind of ['fix-bug','build-feature']){
  function scenario(t,...commands){
    const f=fixture(t)
    const {id}=f.run('start',kind,session,'standard','local','none','Save','keep inputs','show notice')
    f.run('implement',id,'fixtures',...commands)
    const frozen=f.run('verify',id,'none')
    const token=frozen.candidate.token
    const final=(...args)=>f.run('final',id,token,'reviewer',...args)
    const done=['finish',id,token,'reviewer,tester','PASS|form|tested','PASS|notice|tested']
    return {...f,id,token,final,done,stamp:frozen.verification.checkId}
  }
  test(kind+' verifies commands before final, corrects one gate and preserves passed checks',t=>{
    const one='node --version',two='unavailable-runner-4242 run'
    const {run,call,bash,verdict,id,token,final,done,cwd}=scenario(t,one,two)
    const check=(...commands)=>call('final',id,token,'reviewer',...commands).stderr
    assert.match(check(),/command/)
    assert.match(check(one,two),/G2.*executable/)
    assert.match(check(one,'node -v'),/G2.*match/)
    assert.equal(run('report',id).run.verification.final,undefined)
    const rebind=(...args)=>call('rebind',id,token,...args)
    assert.match(rebind('G2',one,'same').stderr,/duplicate/i)
    assert.match(rebind('G2','cd missing-dir && node -v','wrong cwd').stderr,/directory/i)
    assert.match(rebind('G2','$HOME/bin/runner check','variable').stderr,/literal/)
    assert.equal(rebind('G2','node -v','local executable').status,0)
    const {checks}=final(one,'node -v')
    assert.match(bash('node --version --extra'),/registered/)
    assert.equal(bash(one),undefined)
    assert.equal(bash('node -v'),undefined)
    verdict(checks.checkId,'R1=PASS R2=PASS G1=PASS G2=FAIL')
    assert.match(call('retry',id,token,'G1','again').stderr,/passed/)
    assert.match(rebind('G1','node --help','again').stderr,/reserved|passed/)
    const newId=run('retry',id,token,'G2','corrected runner','node --help').checks.checkId
    assert.notEqual(newId,checks.checkId)
    assert.match(bash(one),/already/)
    assert.match(bash('node -v'),/registered/)
    assert.equal(bash('node --help'),undefined)
    verdict(newId,'R1=PASS R2=PASS G1=PASS G2=PASS')
    assert.equal(run(...done).phase,'complete')
    const results=run('report',id)
    assert.deepEqual(results.checks.gates.map(g=>g.attempts),[1,2])
    assert.doesNotMatch(JSON.stringify(results),/node --help|node --version/)
  })

  test(kind+' guards staging and commit until successful finish, scoped to checkout and session',t=>{
    const {bash,run,call,verdict,stamp,done,cwd}=scenario(t)
    for(const cmd of ['git add .','git stage -A','git commit -am "fix"','git -c user.name=x commit','git status && git add file','git restore --staged file','/usr/bin/git -C "'+cwd+'" add -u','git update-index --add file','git reset HEAD -- file']){
      assert.match(bash(cmd,''),/finish/,cmd)
      assert.match(bash(cmd,'delivery:developer'),/finish/,cmd)
    }
    for(const cmd of ['git diff --cached','git status -sb','git branch --show-current','echo "git add ."','git log --oneline','git show HEAD'])assert.equal(bash(cmd,''),undefined)
    assert.equal(bash('git add .','','other-session'),undefined)
    assert.notEqual(call(...done).status,0)
    assert.match(bash('git add .',''),/finish/)
    verdict(stamp,'R1=PASS R2=PASS')
    run(...done)
    assert.equal(bash('git add .',''),undefined)
  })

  test(kind+' a rejected revision stays held across scope changes, notes and resume',t=>{
    const {run,call,id,token,cwd}=scenario(t)
    mkdirSync(join(cwd,'tests'))
    run('hold',id,token,'notice still missing')
    assert.match(call('revise',id,token,'blocker','repair','tests|show|fix|test').stderr,/regular file/)
    for(const args of [['add',id,'another scope'],['note',id,'working'],['revise',id,token,'required','skip edits'],['verify',id,'none','--full']])
      assert.match(call(...args).stderr,/blocker|hold/i)
    run('resume',kind,'next-session',id)
    assert.ok(run('report',id).run.verification.hold)
    assert.match(call('verify',id,'none').stderr,/blocker/)
    run('revise',id,token,'blocker','fix notice','form.js|show|display|test')
    run('add',id,'new scope')
    assert.match(call('verify',id,'none').stderr,/F1.1/)
    writeFileSync(join(cwd,'form.js'),'fixed')
    run('resolved',id,'F1.1','notice passed')
    assert.equal(run('verify',id,'none').criteria.length,3)
  })

  test(kind+' requires a matching user decision and independent scope verdict to defer one requirement',t=>{
    const {run,call,hook,id,stamp,verdict,done}=scenario(t)
    const row='DEFERRED|notice|officers lack read access'
    const deferred=[...done.slice(0,-1),row]
    const reply=(prompt,extra={})=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt,...extra})
    verdict(stamp,'R1=PASS R2=PASS','delivery:tester','PARTIAL')
    assert.match(call(...done).stderr,/SCOPE=PARTIAL/)
    assert.notEqual(call(...deferred).status,0)
    const {approval}=run('defer',id,'R2','officers lack read access')
    assert.match(approval,/R2/)
    for(const text of ['yes','do not '+approval,approval.replace('R2','R1')])reply(text)
    reply(approval,{session_id:'other'})
    reply(approval,{hook_event_name:'PreToolUse'})
    assert.match(call(...done).stderr,/approval|pending/)
    reply(approval)
    const state=run('report',id)
    assert.equal(state.run.deferrals.R2.status,'approved')
    assert.notEqual(state.checks.checkId,stamp)
    assert.match(call(...done).stderr,/DEFERRED/)
    assert.notEqual(call(...deferred).status,0)
    verdict(state.checks.checkId,'R1=PASS R2=DEFERRED')
    const result=run(...deferred)
    assert.equal(result.phase,'complete')
    assert.equal(run('report',id).run.evidence[1].status,'DEFERRED')
  })
}

test('a user can defer a specific scope gap but cannot remove a second independent blocker',t=>{
  const {run,call,hook,verdict}=fixture(t)
  const {id}=run('start','fix-bug',session,'standard','local','none','save','store file','notify')
  const {candidate}=run('verify',id,'none')
  const approve=prompt=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt})
  const hold=(...args)=>run('hold',id,candidate.token,...args)
  hold('notification needs access','R2')
  assert.match(call('defer',id,'R1','wrong item').stderr,/blocker/)
  const first=run('defer',id,'R2','needs approval')
  run('withdraw',id,'R2')
  const second=run('defer',id,'R2','separate access change')
  approve(first.approval)
  assert.equal(run('report',id).run.deferrals.R2.status,'pending')
  hold('data loss on save')
  approve(second.approval)
  assert.match(call('verify',id,'none').stderr,/blocker/)
  assert.match(call('defer',id,'R1','do not clear').stderr,/blocker/)
  assert.match(run('report',id).run.verification.hold,/data loss/)
})

test('approval for the sole named scope gap still requires independent confirmation',t=>{
  const {run,call,hook,verdict}=fixture(t)
  const {id}=run('start','build-feature',session,'standard','local','none','save','store file','notify')
  const {candidate}=run('verify',id,'none')
  run('hold',id,candidate.token,'notification needs access','R2')
  const {approval}=run('defer',id,'R2','separate access change')
  hook('approval',{hook_event_name:'UserPromptSubmit',prompt:approval})
  const state=run('report',id)
  const done=['finish',id,candidate.token,'tester,reviewer','PASS|save|tested','DEFERRED|notify|access']
  assert.match(call(...done).stderr,/tester/)
  verdict(state.checks.checkId,'R1=PASS R2=DEFERRED')
  assert.equal(run(...done).phase,'complete')
})

test('a held snapshot refreshed after file drift stays blocked until a real repair',t=>{
  const {run,call,cwd}=fixture(t)
  const {id}=run('start','fix-bug',session,'standard','local','none','save','store file')
  const {candidate}=run('verify',id,'none')
  run('hold',id,candidate.token,'data loss')
  writeFileSync(join(cwd,'temp'),'changed')
  const fresh=run('verify',id,'none')
  assert.notEqual(fresh.candidate.token,candidate.token)
  assert.match(fresh.verification.hold,/data loss/)
  assert.match(call('final',id,fresh.candidate.token,'reviewer').stderr,/blocker/)
})

test('an existing v1.7 run still accepts the original gate list and footer',t=>{
  const {run,hook,cwd,bash}=fixture(t)
  const {id}=run('start','fix-bug',session,'standard','local','none','save','store file')
  const data=run('report',id).run
  data.workflowVersion=4
  writeFileSync(join(cwd,'.git','delivery-v1',id+'.json'),JSON.stringify(data))
  run('implement',id,'handoff','node --version')
  const {candidate}=run('verify',id,'none')
  const {checks}=run('final',id,candidate.token,'reviewer')
  assert.equal(checks.footer,'DELIVERY '+checks.checkId+' R1=? G1=?')
  assert.equal(bash('node --version'),undefined)
  hook('usage',{hook_event_name:'SubagentStop',agent_type:'delivery:tester',agent_id:'worker',
    last_assistant_message:'DELIVERY '+checks.checkId+' R1=PASS G1=PASS'})
  assert.equal(run('finish',id,candidate.token,'reviewer,tester','PASS|code|tested').phase,'complete')
})

test('local verification can publish a PR before documenting it but cannot release a ticket without the PR proof',t=>{
  const {run,call,verdict,head,original}=fixture(t)
  const issue=url+'17'
  const {id}=run('start','build-feature',session,'simple','default','none','--ticket='+issue,'Documentation','verified change')
  const read=original(id,issue)
  run('ticket',id,issue,'InProgress')
  run('acceptance',id,issue,'R1|pr|Include the results in the PR description')
  const {candidate,verification}=run('verify',id,'none')
  read()
  verdict(verification.checkId,'R1=PASS')
  run('finish',id,candidate.token,'reviewer,tester','PASS|code|checked')
  const link=run('link',id,pr,'main',head)
  assert.equal(link.pendingReceipts[0].url,pr)
  const sync=['sync',id,'build-feature',pr,'main',head,'completed',merge,new Date().toISOString(),'--release']
  const blocked=run(...sync)
  assert.deepEqual(blocked.tickets,[])
  assert.match(blocked.blocked,/receipt/i)
  assert.notEqual(call('receipt',id,'R1',issue,'comment 7','Results visible').status,0)
  run('receipt',id,'R1',pr,'description','Recorded successful build in the checks section')
  assert.deepEqual(run(...sync).tickets,[issue])
})

for(const kind of ['build-feature','fix-bug'])test(kind+' preserves the original tracker destination when the coordinator rewrites it in the checklist',t=>{
  const {run,call,hook}=fixture(t)
  const issue=url+'42'
  const data={id:42,url:'https://dev.azure.com/example/01234567-89ab-cdef-0123-456789abcdef/_apis/wit/workItems/42',
    fields:{'System.TeamProject':'Example Project','Microsoft.VSTS.Common.AcceptanceCriteria':
      'The engine matches the workbook, recorded on this story.'}}
  const event={hook_event_name:'PostToolUse',tool_name:'mcp__azure-devops__wit_work_item',
    tool_input:{action:'get',id:42,project:'Example Project'},
    tool_response:[{type:'text',text:'<<id>> Untrusted content\n'+JSON.stringify(data)+'\n<</id>>'}]}
  assert.equal(hook('source',event),undefined)
  hook('approval',{hook_event_name:'UserPromptSubmit',prompt:'/'+kind+' --plan '+issue})
  assert.equal(hook('source',event),undefined)
  hook('approval',{hook_event_name:'UserPromptSubmit',prompt:'/delivery:'+kind+' '+issue})
  assert.equal(hook('source', {...event,agent_id:'developer'}),undefined)
  assert.equal(hook('source', {...event,tool_input:{action:'list_comments'}}),undefined)
  assert.match(hook('source',event).additionalContext,/ticket/)
  const {id}=run('start',kind,session,'simple','default','none','--ticket='+issue,'Documentation','verified change')
  assert.deepEqual(run('handoff',id).run.ticketTargets[issue],['ticket'])
  run('ticket',id,issue,'InProgress')
  const misdirected=run('acceptance',id,issue,'R1|check|The workbook exception is recorded in the PR')
  assert.deepEqual(misdirected.missingSources,[issue])
  for(const op of ['implement','verify'])assert.match(call(op,id,'none').stderr,/ticket/)
  const corrected=run('acceptance',id,issue,'R1|ticket|The workbook exception is recorded on this story')
  assert.deepEqual(corrected.missingSources,[])
  run('implement',id,'verified mapping')
  assert.ok(!JSON.stringify(run('report',id)).includes('The engine matches the workbook'))
  const other=run('start',kind,session+'2','simple','default','none','--ticket='+issue,'Different session','R1')
  assert.equal(other.ticketTargets,undefined)
})

test('tracked verification requires an original ticket Read before independent sign-off',t=>{
  const {run,call,verdict,original}=fixture(t)
  const issue=url+'103'
  const {id}=run('start','fix-bug',session,'simple','default','none','--ticket='+issue,'Fix access','show record')
  const read=original(id,issue)
  run('ticket',id,issue,'InProgress')
  run('acceptance',id,issue,'R1|check|an authorized customer can view the changed record')
  const {candidate,verification}=run('verify',id,'none')
  const finish=['finish',id,candidate.token,'reviewer,tester','PASS|record|authorized customer sees the change']
  verdict(verification.checkId,'R1=PASS')
  assert.match(call(...finish).stderr,/original ticket/)
  read()
  assert.match(call(...finish).stderr,/SCOPE=MISSING/)
  verdict(verification.checkId,'R1=PASS')
  assert.equal(run(...finish).phase,'complete')
})
