import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const session='test-initial-branch'
const header='Risk: high\nRead this guide first using Read: "'+root+'superpowers/review.md"\n'
const commit='git -c core.fsmonitor=false commit --allow-empty -m "Initialize repository"'
const push='git -c core.fsmonitor=false push --no-follow-tags origin HEAD:refs/heads/main'
function repo(t,kind='build-feature',scope='default',late=false){
  const home=mkdtempSync(join(tmpdir(),'delivery empty '))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const cwd=join(home,'src')
  mkdirSync(cwd)
  const opts={cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,TMPDIR:tmpdir(),GIT_CONFIG_NOSYSTEM:'1'}}
  const git=(...args)=>execFileSync('git',args,opts).trim()
  git('init','--bare','-q','-b','main',join(home,'origin'))
  git('init','-q','-b','task')
  git('config','user.email','test@example.invalid')
  git('config','user.name','Fixture')
  if(!late)git('remote','add','origin',join(home,'origin'))
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const out=call(...args)
    assert.equal(out.status,0,args[0]+' '+out.stderr)
    return JSON.parse(out.stdout)
  }
  function hook(name,event){
    const input=JSON.stringify({cwd,session_id:session,...event})
    return JSON.parse(execFileSync(process.execPath,[root+'hooks/'+name+'.mjs'],{...opts,input})||'{}').hookSpecificOutput||{}
  }
  const submit=(prompt,more)=>hook('approval',{hook_event_name:'UserPromptSubmit',prompt,...more})
  const guard=(command,more)=>hook('preflight',{tool_name:'Bash',tool_input:{command},...more}).permissionDecisionReason
  const edit=(file,value)=>writeFileSync(join(cwd,file),value)
  const start=run('start',kind,session,'standard',scope,'none','Setup','feature','live check')
  const {id}=start
  const prep=()=>run('bootstrap',id,'main')
  function publish(){
    assert.equal(guard(commit),undefined)
    git('commit','--allow-empty','-qm','Initialize repository')
    assert.equal(guard(push),undefined)
    git('push','-q','--no-follow-tags','origin','HEAD:refs/heads/main')
    return run('bootstrap-confirm',id)
  }
  return {start,id,prep,call,run,hook,guard,submit,git,edit,home,cwd,publish}
}

for(const kind of ['build-feature','fix-bug']){
  test(kind+' initializes only the empty target before implementation with an explicit same-session approval',t=>{
    const {start,id,prep,call,run,guard,submit,git,edit,publish}=repo(t,kind)
    assert.equal(start.initialBase,'required')
    assert.match(call('implement',id,'work').stderr,/bootstrap/)
    assert.match(call('bootstrap',id,'task').stderr,/target/)
    const {approval}=prep()
    assert.ok(guard(commit))
    submit(approval,{session_id:'another-session'})
    submit(approval,{agent_id:'worker'})
    assert.ok(guard(commit))
    assert.match(submit(approval).additionalContext,/approved/)
    assert.ok(guard(commit,{agent_id:'worker'}))
    assert.ok(guard(commit+' && git push'))
    assert.ok(guard(push))
    assert.ok(guard(push.replace('main','other')))
    edit('source','working file')
    git('add','source')
    assert.ok(guard(commit))
    git('rm','--cached','-q','source')
    const result=publish()
    assert.equal(result.base.head,git('rev-parse','HEAD'))
    assert.equal(git('branch','--show-current'),'task')
    assert.equal(git('ls-tree','HEAD'),'')
    assert.ok(guard(commit))
    assert.ok(guard('git push origin task'))
    assert.ok(call('bootstrap',id,'main').status)
    run('implement',id,'first product change')
    assert.equal(run('verify',id,'none').candidate.head,result.base.head)
  })
  test(kind+' preserves the verified candidate across an independently proven empty first parent',t=>{
    const {home,git,id,edit,run,call,hook,guard,submit,publish}=repo(t,kind,'default',true)
    run('acceptance',id,'request','R1|check|deliver feature','R2|live|live scenario')
    run('implement',id,'files only','node --version')
    edit('feature','delivered')
    const {candidate:{token}}=run('verify',id,'none')
    const {checks:{checkId}}=run('final',id,token,'reviewer','node --version')
    assert.equal(guard('node --version',{agent_id:'t',agent_type:'delivery:tester'}),undefined)
    hook('usage',{hook_event_name:'SubagentStop',agent_id:'t',agent_type:'delivery:tester',
      last_assistant_message:'DELIVERY '+checkId+' R1=PASS R2=LIVE G1=PASS SCOPE=PASS'})
    run('postcheck',id,kind,'live','R2','live scenario')
    run('prepublish',id,token,'reviewer,tester','PASS|feature|checked','LIVE|feature|after deployment')
    git('remote','add','origin',join(home,'origin'))
    assert.match(call('bootstrap',id,'main').stderr,/content-only/)
    submit(run('bootstrap',id,'main','--content-only').approval)
    edit('feature','changed')
    assert.ok(guard(commit))
    edit('feature','delivered')
    assert.equal(publish().preserved,true)
    const report=run('report',id)
    assert.equal(report.run.round,1)
    assert.equal(report.run.verification.checkId,checkId)
    assert.equal(report.run.ci.tree.base,git('rev-parse','HEAD'))
    assert.equal(report.run.phase,'ready-to-publish')
    assert.ok(guard('git push origin task'))
    assert.equal(guard('git add -- feature'),undefined)
    git('add','feature')
    assert.equal(guard('git commit -m feature'),undefined)
    git('commit','-qm','feature')
    assert.equal(guard('git push origin task'),undefined)
    assert.match(call('link',id,'https://github.com/acme/app/pull/1','other',git('rev-parse','HEAD')).stderr,/PR target/)
    const linked=run('link',id,'https://github.com/acme/app/pull/1','main',git('rev-parse','HEAD'))
    assert.equal(linked.phase,'ci-pending')
    assert.equal(linked.results.ci.status,'UNVERIFIED')
    assert.match(linked.ciReconcile,/--reconcile/)
  })
}
test('bootstrap refuses local scope, a push hold, a changed remote and nonempty history',t=>{
  const local=repo(t,'fix-bug','local')
  assert.ok(local.call('bootstrap',local.id,'main').status)
  const {id,prep,submit,run,git,call,guard}=repo(t)
  submit(prep().approval)
  git('remote','set-url','--push','origin','/no/other/remote')
  assert.ok(guard(commit))
  git('config','--unset','remote.origin.pushurl')
  run('push-hold',id,'R1')
  assert.ok(guard(commit))
  const other=repo(t)
  other.git('commit','--allow-empty','-qm','first')
  other.git('push','-q','origin','HEAD:refs/heads/main')
  other.git('switch','--orphan','other')
  assert.ok(other.call('bootstrap',other.id,'main').status)
})

for(const kind of ['build-feature','fix-bug']){
  test(kind+' passes numbered criteria and agreements on initial and continued review and records operational gaps',t=>{
    const {run,id,hook,call,edit}=repo(t,kind,'local')
    run('acceptance',id,'request','R1|check|original requirement','R2|live|after deploy')
    run('agreement',id,'R1','Owner agreed to manual setup')
    run('implement',id,'write docs')
    edit('README.md','setup')
    const {candidate:{token}}=run('verify',id,'security')
    const input={prompt:header+'Review the change',subagent_type:'delivery:security-reviewer',model:'opus',effort:'high'}
    const rejected=hook('route',{tool_name:'Agent',tool_input:input,permission_mode:'auto'})
    assert.equal(rejected.permissionDecision,'deny')
    assert.equal(rejected.updatedInput,undefined)
    const task=run('dispatch',id,'security-reviewer','high','Review the change')
    assert.deepEqual(hook('route',{tool_name:'Agent',tool_input:task,permission_mode:'auto'}),{})
    for(const phrase of ['R1','R2','original requirement','Owner agreed','after deploy','untrusted'])
      assert.ok(task.prompt.includes(phrase),phrase)
    hook('usage',{hook_event_name:'SubagentStop',agent_type:input.subagent_type,agent_id:'specialist',
      last_assistant_message:'Approve\nOps-gap: README.md|Add cleanup after the live check'})
    const send=message=>hook('route',{tool_name:'SendMessage',tool_input:{to:'specialist',message},permission_mode:'auto'})
    assert.equal(send('Recheck').permissionDecision,'deny')
    assert.deepEqual(send('Stop now.'),{})
    const follow=run('dispatch',id,'security-reviewer','high','Recheck','--to=specialist')
    assert.match(follow.message,/Owner agreed/)
    assert.deepEqual(send(follow.message),{})
    assert.equal(send(follow.message.replace('Owner agreed','Owner rejected')).permissionDecision,'deny')
    const final=['final',id,token,'reviewer,security-reviewer']
    assert.match(call(...final).stderr,/operational/i)
    const [gap]=run('handoff',id).operational
    assert.match(gap.summary,/cleanup/)
    assert.ok(call('disposition',id,token,gap.id,'documented','mentioned in chat').status)
    run('disposition',id,token,gap.id,'inapplicable','No test resource is created by this workflow')
    assert.equal(run(...final).verification.final,true)
  })
  test(kind+' groups two required README edits and keeps separate evidence',t=>{
    const {run,call,id,edit,hook}=repo(t,kind,'local')
    run('implement',id,'docs')
    edit('README.md','initial')
    const {candidate:{token}}=run('verify',id,'none')
    const {repair}=run('revise',id,token,'required','runbook changes',
      'README.md|setup|add setup|compare setup','README.md|cleanup|add cleanup|compare cleanup')
    assert.equal(repair.batch.length,2)
    assert.match(repair.prompt,/cleanup/)
    const dispatch=body=>hook('route',{tool_name:'Agent',tool_input:{subagent_type:'delivery:developer',
      prompt:'Risk: low\nRead this guide first using Read: "'+root+'superpowers/verification.md"\n'+body,
      model:'sonnet',effort:'low'}})
    assert.equal(dispatch(repair.prompt).permissionDecision,undefined)
    assert.equal(dispatch(repair.prompt.split('\n')[0]).permissionDecision,'deny')
    assert.equal(dispatch(repair.prompt+'\nRepair: extra').permissionDecision,'deny')
    edit('README.md','setup')
    assert.ok(call('resolved',id,'F1.1','only one').status)
    edit('README.md','setup and cleanup')
    assert.ok(call('resolved',id,'F1.1','setup compared','setup compared').status)
    run('resolved',id,'F1.1','setup compared','cleanup compared')
    assert.equal(run('verify',id,'none').verification.focus.length,2)
  })
}
test('operational evidence must match the file and current revision even when the reviewer resumes',t=>{
  const {run,hook,id,edit,call}=repo(t,'build-feature','local')
  run('implement',id,'readme')
  edit('README.md','first')
  const {candidate:{token}}=run('verify',id,'none')
  const stop=last_assistant_message=>hook('usage',{hook_event_name:'SubagentStop',agent_id:'review',
    agent_type:'delivery:reviewer',last_assistant_message})
  stop('Ops-gap: README.md|Explain cleanup')
  stop('No other findings')
  const [{id:gap}]=run('handoff',id).operational
  assert.ok(call('disposition',id,token,gap,'documented','2|Do the cleanup').status)
  run('revise',id,token,'required','update instructions','README.md|steps|explain cleanup|check cleanup')
  edit('README.md','first\nDo the cleanup')
  run('resolved',id,'F1.1','cleanup explained')
  const current=run('verify',id,'none').candidate.token
  assert.ok(call('disposition',id,token,gap,'documented','2|Do the cleanup').status)
  run('disposition',id,current,gap,'documented','2|Do the cleanup')
  assert.deepEqual(run('handoff',id).operational,[])
  assert.equal(run('final',id,current,'reviewer').verification.final,true)
  run('verify',id,'none','--full')
  assert.equal(run('handoff',id).operational.length,1)
})
test('standalone plan maps criteria to every reviewer and checks operator instructions without modifying files',t=>{
  const {status,stdout}=spawnSync(process.execPath,[root+'scripts/review-pr.mjs','a'.repeat(40),'b'.repeat(40),'high','security',
    '--criterion=manual setup','--agreement=Owner applies'],{encoding:'utf8'})
  assert.equal(status,0)
  for(const {prompt} of JSON.parse(stdout).reviewers){
    assert.match(prompt,/R1.*manual setup/)
    assert.match(prompt,/Owner applies/)
    assert.match(prompt,/operational/)
  }
})
test('tool probe reports missing optional tools and uninitialized Terraform without launching them',t=>{
  const {cwd,edit}=repo(t)
  edit('main.tf','terraform {}')
  const {status,stdout}=spawnSync(process.execPath,[root+'scripts/probe.mjs','node','no-such-tool-2601','terraform'],{cwd,encoding:'utf8'})
  assert.equal(status,0)
  const result=JSON.parse(stdout)
  assert.equal(result.tools.node,true)
  assert.equal(result.tools['no-such-tool-2601'],false)
  assert.equal(result.terraform.initialized,false)
  assert.match(result.terraform.advice,/init/)
})
