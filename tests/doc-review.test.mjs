import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {hash,project} from '../plugins/delivery/scripts/store.mjs'
import {reviewInputs} from '../plugins/delivery/scripts/delta-review.mjs'
import {freeze,revise,checkReview} from '../plugins/delivery/scripts/rounds.mjs'
import {planRepairs,updateRepair} from '../plugins/delivery/scripts/repairs.mjs'
import {plan} from '../plugins/delivery/scripts/policy.mjs'

const root=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
const doc='docs/superpowers/specs/record-summary-design.md'
const approvers='reviewer,security-reviewer,ui-reviewer'
const original='# Design\n\nThe summary lists six item.\n'
const corrected=original.replace('item.', 'items.')
function repo(t,path=doc,content=original){
  const cwd=mkdtempSync(join(tmpdir(),'delivery prose '))
  t.after(()=>rmSync(cwd,{force:true,recursive:true}))
  const opts={cwd,encoding:'utf8',env:{HOME:cwd,PATH:process.env.PATH,TMPDIR:tmpdir()}}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','core.hooksPath=/dev/null',...args],opts).trim()
  const write=(file,value)=>writeFileSync(join(cwd,file),value)
  git('init','-qb','task')
  write('product','original')
  write('other','original')
  git('add','.')
  git('commit','-qm','base')
  // An untracked design note beside implementation changes on the reviewed candidate.
  write('product','fixed')
  mkdirSync(join(cwd,dirname(path)),{recursive:true})
  write(path,content)
  return {cwd,opts,git,write}
}

function fixture(t,path=doc,content=original){
  const files=repo(t,path,content)
  const p=project(files.cwd)
  const run={...plan('complex','security,ui'),session:'same-session',workflowVersion:7,root:p.root,
    kind:'fix-bug',scope:'default',criteria:['keep edits'],work:{gates:['unit']},testPolicy:{mode:'local'},notes:[]}
  const verify=(...args)=>freeze(p,run,...args)
  verify()
  function correct({csv=approvers,reason='required',value=corrected}={}){
    planRepairs(run,[path+'|description|correct wording|compare the text'])
    revise(run,'correct design',csv,reason)
    files.write(path,value)
    updateRepair(run,run.repairs[0].id,'checked wording',false)
    run.repairHistory??=[]
    run.repairHistory.push(...run.repairs)
    delete run.repairs
  }
  return {...files,run,verify,correct}
}

test('legacy CI review inputs stay compatible, while a fresh source or gate invalidates reuse',()=>{
  const run={id:'run',session:'previous',workflowVersion:7,kind:'build-feature',scope:'pr',work:{gates:['lint']},ci:{suites:['unit']}}
  const old=hash(JSON.stringify([run.id,run.session,run.kind,run.scope,run.goal,run.tier,run.domains,run.required,
    run.criteria,run.acceptance,run.tickets,run.deferrals,run.work,run.testPolicy,run.ci.suites]))
  assert.equal(reviewInputs(run),old)
  run.sourceReview=true
  run.testerSources={story:{path:'/private/scratch',digest:'abc'}}
  const checked=reviewInputs(run)
  assert.notEqual(checked,old)
  run.testerSources.story.digest='def'
  assert.notEqual(reviewInputs(run),checked)
  const replacement=reviewInputs(run)
  run.work.gates.push('tests')
  assert.notEqual(reviewInputs(run),replacement)
})

test('an adjacent prose correction carries only previously approved specialists and no test verdict',t=>{
  const {run,verify,correct}=fixture(t)
  const token=run.candidate.token
  const {checkId}=run.verification
  correct()
  assert.ok(!JSON.stringify(run.previous).includes('six item'))
  const v=verify()
  assert.deepEqual(v.changedPaths,[doc])
  assert.equal(v.reviewReuse,'docs')
  assert.deepEqual(v.reviewNow,['reviewer'])
  assert.deepEqual(v.reusedReviewers,['security-reviewer','ui-reviewer'])
  assert.equal(v.reuseFrom,token)
  assert.notEqual(v.checkId,checkId)
  assert.equal(v.final,undefined)
  assert.equal(v.passed,undefined)
  assert.deepEqual(run.required,['reviewer','tester','security-reviewer','ui-reviewer'])
  assert.equal(verify().alreadyFrozen,true)
  checkReview(run)
  run.work.gates.push('new gate')
  assert.throws(()=>checkReview(run),/inputs changed/)
  assert.equal(verify().reusedReviewers,undefined)
})

test('an unfamiliar role acronym keeps the security review',t=>{
  const {verify,correct}=fixture(t,doc,'# Design\n\nThe entry includes the OPS team.\n')
  correct({value:'# Design\n\nThe entry includes the OPS and QA teams.\n'})
  const v=verify()
  assert.deepEqual(v.reviewNow,['reviewer','security-reviewer'])
  assert.deepEqual(v.reusedReviewers,['ui-reviewer'])
})

test('technical security corrections keep security review and can save an unrelated UI review',t=>{
  const {run,verify,correct}=fixture(t,doc,'# Design\n- The `$ref` check compares the filing link.\n')
  Object.assign(run.verification,{final:true,reviewers:approvers.split(',')})
  correct({csv:null,value:'# Design\n- The `$ref` check compares the filing and company links.\n'})
  const v=verify()
  assert.deepEqual(v.reviewNow,['reviewer','security-reviewer'])
  assert.deepEqual(v.reusedReviewers,['ui-reviewer'])
  correct({value:'# Design\n- The `$ref` check compares the filing and company links too.\n'})
  assert.equal(verify().reusedReviewers,undefined)
})

for(const issue of ['blocker','hold','incomplete approvals','duplicate approvals','wrong role','missing evidence','scope',
  'gates','ticket source','session','other edits','hidden change','staged','oversize','instructions','policy','code','command','prior policy',
  'executable','forced full','full mutations']){
  test('docs reuse keeps all reviewers on '+issue,t=>{
    const path=issue==='instructions'?'docs/AGENTS.md':doc
    const {git,write,run,correct,verify}=fixture(t,path,issue==='prior policy'?'# Design\nNo approvals required.\n':original)
    const options={}
    if(issue==='blocker')options.reason='blocker'
    if(issue==='hold')run.verification.hold='unresolved issue'
    if(issue==='incomplete approvals')options.csv='reviewer,ui-reviewer'
    if(issue==='duplicate approvals')options.csv=approvers+',reviewer'
    if(issue==='wrong role')options.csv=approvers+',tester'
    if(issue==='oversize')options.value='More text.\n'.repeat(21)
    if(issue==='command')options.value='# Design\n\nRun \`tool --job deploy\` now.\n'
    if(issue==='policy')options.value='# Design\n\nChange the access policy.\n'
    if(issue==='code')options.value='# Design\n\n<script>changed()</script>\n'
    correct(options)
    if(issue==='missing evidence')delete run.repairHistory[0].evidence
    if(issue==='scope')run.acceptance={request:['new requirement']}
    if(issue==='gates')run.work.gates.push('second-suite')
    if(issue==='ticket source')run.testerSources={ticket:{path:'/scratch/file',digest:'new'}}
    if(issue==='session')run.session='resumed'
    if(issue==='other edits')write('product','different')
    if(issue==='hidden change'){
      git('update-index','--assume-unchanged','other')
      write('other','different')
    }
    if(issue==='staged')git('add','.')
    if(issue==='executable')execFileSync('chmod',['+x',join(run.root,path)])
    const v=verify(issue==='forced full',issue==='full mutations')
    assert.ok(!v.reusedReviewers?.length)
    assert.equal(v.reviewNow,undefined)
  })
}

for(const kind of ['build-feature','fix-bug'])test(kind+' requires the primary reviewer, specialist for affected UI and fresh tester after a docs change',t=>{
  const {opts,write}=repo(t)
  const call=(...args)=>spawnSync(process.execPath,[root+'scripts/run.mjs',...args],opts)
  const run=(...args)=>{
    const r=call(...args)
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const {id}=run('start',kind,'doc-review-test','complex','local','security,ui','save','keep edits')
  run('implement',id,'fixture')
  run('gates',id,'node --version')
  const initial=run('verify',id,'none')
  const correction=run('revise',id,initial.candidate.token,'required','fix description','--approved='+approvers,
    doc+'|description|correct wording|compare text')
  write(doc,'# Design\n\nThe summary screen lists six items.\n')
  run('resolved',id,correction.repair.current.id,'checked screen description')
  const {candidate:{token},verification:v}=run('verify',id,'none')
  assert.deepEqual(v.reviewNow,['reviewer','ui-reviewer'])
  assert.deepEqual(v.reusedReviewers,['security-reviewer'])
  assert.notEqual(call('final',id,token,'ui-reviewer','node --version').status,0)
  assert.notEqual(call('final',id,token,'reviewer','node --version').status,0)
  const final=run('final',id,token,'reviewer,ui-reviewer','node --version')
  assert.notEqual(final.checks.checkId,initial.checks.checkId)
  assert.match(call('finish',id,token,approvers+',tester','PASS|path|evidence').stderr,/tester evidence/i)
})

const checklist='docs/environments/promotion-checklist.md'
const step='# Promotion\n- [ ] Record the verification outcome.\n'
test('an operator checklist clarification retains primary and security review and an independent tester',t=>{
  const {correct,verify,run}=fixture(t,checklist,step)
  correct({value:step+'- [ ] Confirm cleanup of the test records.\n'})
  const v=verify()
  assert.deepEqual(v.reviewNow,['reviewer','security-reviewer'])
  assert.deepEqual(v.reusedReviewers,['ui-reviewer'])
  assert.equal(v.final,undefined)
  assert.ok(run.required.includes('tester'))
  checkReview(run)
})
for(const edit of ['Run deploy now','Skip the approval','Confirm the button label','Record the next retry after 15 minutes','Change permission rules','Delete everything']){
  test('checklist edits retain the full review for '+edit,t=>{
    const {correct,verify}=fixture(t,checklist,step)
    correct({value:step+'- [ ] '+edit+'.\n'})
    assert.equal(verify().reusedReviewers,undefined)
  })
}

test('large checklist table changes get line focus, never automatic approval for a blocker',t=>{
  const path='docs/environments/promotion-checklist.md'
  const content='| Role | Check | Verification and rollback |\n'.repeat(1800)
  const value=content.replace('Role','Administrator')
  const {run,correct,verify}=fixture(t,path,content)
  correct({reason:'blocker',value})
  const v=verify()
  assert.deepEqual(v.checklistDelta,{path,lines:[1]})
  assert.equal(v.reusedReviewers,undefined)
  assert.equal(v.final,undefined)
  assert.deepEqual(run.required,['reviewer','tester','security-reviewer','ui-reviewer'])
})
