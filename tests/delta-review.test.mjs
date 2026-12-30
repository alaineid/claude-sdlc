import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {project} from '../plugins/delivery/scripts/store.mjs'
import {freeze,invalidate,revise,rememberReview,checkReview} from '../plugins/delivery/scripts/rounds.mjs'
import {planRepairs,updateRepair} from '../plugins/delivery/scripts/repairs.mjs'
import {plan} from '../plugins/delivery/scripts/policy.mjs'

const testFile='tests/api/test_submit.py'
const roles=['reviewer','ui-reviewer','security-reviewer','correctness-reviewer']
const reuse='ui-reviewer,security-reviewer'
function setup(t,file=testFile){
  const testFile=file
  const cwd=mkdtempSync(join(tmpdir(),'delivery delta '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',['-c','user.email=test@example.invalid','-c','user.name=Test',
    '-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8'}).trim()
  const write=(file,source)=>writeFileSync(join(cwd,file),source)
  git('init','-q','-b','topic')
  mkdirSync(join(cwd,'tests/api'),{recursive:true})
  mkdirSync(join(cwd,'app/src/components'),{recursive:true})
  write(testFile,'assert api.active()\n')
  write('product','initial')
  git('add','.')
  git('commit','-qm','initial')
  const p=project(cwd)
  const run={...plan('complex','ui,security,concurrency'),id:'abcdef1234',root:p.root,session:'testsession',
    workflowVersion:7,criteria:['authorized submissions'],acceptance:{story:['R1']},work:{gates:['lint']},
    ci:{suites:['project-build'],history:[]},notes:[],repairHistory:[]}
  write('product','changed')
  freeze(p,run)
  function publish(){
    Object.assign(run.verification,{final:true,reviewers:[...roles]})
    git('add','.')
    git('commit','-qm','reviewed')
    run.pr={head:git('rev-parse','HEAD'),base:'main'}
    run.ci.local={token:run.candidate.token,approvals:roles.concat('tester')}
    run.ci.tree={token:run.candidate.token}
    run.ci.results={head:run.pr.head}
    run.phase='ci-failed'
  }
  function reopen(){
    planRepairs(run,[testFile+'|submit|add case|parse'])
    rememberReview(run)
    run.ci.previousPR=run.pr
    run.ci.history.push({reason:'failed case'})
    delete run.pr
    invalidate(run)
  }
  function repair(source='assert api.active()\nassert api.message()\n'){
    write(testFile,source)
    updateRepair(run,run.repairs[0].id,'parse ok')
    run.repairHistory.push(...run.repairs)
    delete run.repairs
  }
  const verify=(csv=reuse,full=false)=>freeze(p,run,full,false,csv)
  publish()
  return {run,git,write,publish,reopen,repair,verify}
}

test('reuse requires explicit eligible specialists and leaves current primary, tester and other roles intact',t=>{
  const {run,reopen,repair,verify}=setup(t)
  const head=run.pr.head, checkId=run.verification.checkId
  reopen()
  repair('"""Compare only the selected columns."""\nassert api.active()\nassert api.message()\n')
  const v=verify()
  assert.equal(v.mode,'focused')
  assert.deepEqual(v.changedPaths,[testFile])
  assert.deepEqual(v.reviewNow,['reviewer','correctness-reviewer'])
  assert.deepEqual(v.reusedReviewers,['ui-reviewer','security-reviewer'])
  assert.equal(v.reuseFrom,head)
  assert.deepEqual(run.required,['reviewer','tester',...roles.slice(1)])
  assert.notEqual(v.checkId,checkId)
  assert.equal(v.final,undefined)
  assert.equal(verify().alreadyFrozen,true)
  checkReview(run)
  run.acceptance.story.push('R2')
  assert.throws(()=>checkReview(run),/inputs changed/)
  assert.equal(verify().mode,'full')
})

test('multiple repairs compare against the published head, including across intermediate freezes',t=>{
  const {run,reopen,repair,verify,publish}=setup(t)
  reopen()
  repair()
  const initial=verify('')
  assert.equal(initial.mode,'full')
  assert.equal(initial.reusedReviewers,undefined)
  planRepairs(run,[testFile+'|read|omit row version|parse'])
  revise(run,'repair the row comparison')
  repair('assert api.active()\nassert api.message()\nassert api.history()\n')
  const second=verify()
  assert.equal(second.reusedLines,2)
  publish()
  reopen()
  repair('assert api.active()\nassert api.message()\nassert api.history()\nassert api.date()\n')
  const third=verify()
  assert.equal(third.reusedLines,3)
  assert.deepEqual(third.reviewNow,['reviewer','correctness-reviewer'])
})

for(const issue of ['stale session','changed scope','hold','missing approval','missing evidence','gates','drift',
  'hidden product change','untracked','staged','large','skip','only','tester','reviewer','unknown','full']){
  test('test-only approval reuse falls back to every reviewer on '+issue,t=>{
    const {run,git,write,reopen,repair,verify}=setup(t)
    if(issue==='hold')run.verification.hold='blocking concern'
    if(issue==='missing approval')run.verification.reviewers.pop()
    reopen()
    repair()
    let csv=reuse
    if(issue==='stale session')run.session='different'
    if(issue==='changed scope')run.acceptance.story.push('R2')
    if(issue==='missing evidence')delete run.repairHistory[0].evidence
    if(issue==='gates')run.work.gates.push('other')
    if(issue==='drift')write('product','more changes')
    if(issue==='hidden product change'){
      git('update-index','--assume-unchanged','product')
      write('product','hidden')
    }
    if(issue==='untracked')write('tests/api/test_extra.py','new')
    if(issue==='staged')git('add',testFile)
    if(issue==='large')write(testFile,'assert api.active()\n'.repeat(99))
    if(issue==='only')write(testFile,'test.only("focus")\n')
    if(issue==='skip')write(testFile,'@unittest.skip("broken")\nassert api.active()\n')
    if(['tester','reviewer','unknown'].includes(issue))csv+=','+issue
    const v=verify(csv,issue==='full')
    assert.equal(v.mode,'full')
    assert.deepEqual(v.reviewNow,roles)
    assert.deepEqual(v.reusedReviewers,[])
  })
}
test('eligible colocated TSX test repairs retain only explicitly unaffected specialists',t=>{
  const {reopen,repair,verify}=setup(t,'app/src/components/Search.test.tsx')
  reopen()
  repair('test("renders the selected result", () => expect(row).toBeVisible())\n')
  assert.deepEqual(verify().reviewNow,['reviewer','correctness-reviewer'])
})
