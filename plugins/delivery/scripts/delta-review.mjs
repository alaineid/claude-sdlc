// Reuse is opt-in for named, unaffected specialists on a linked PR. It never
// changes the required role list, the primary review, the tester or the gates.
import {git,hash} from './store.mjs'
import {reviewedTree} from './tree.mjs'
import {specialists} from './policy.mjs'

export function reviewInputs(run){
  if(!(run.workflowVersion>=7 || (run.workflowVersion>=6 && run.ci)))return
  const inputs=[
    run.id,run.session,run.kind,run.scope,run.goal,run.tier,run.domains,run.required,run.criteria,
    run.acceptance,run.tickets,run.deferrals,run.work,run.testPolicy,run.ci?.deploymentOnly?undefined:run.ci?.suites
  ]
  // Preserve a pre-source-check CI fingerprint when resuming an existing run.
  if(run.sourceReview || run.testerSources || !run.ci || run.ci.deploymentOnly)
    inputs.push(run.ticketScope,run.ticketTargets,run.sourceReview,run.testerSources)
  if(run.agreements?.length)inputs.push(run.agreements)
  if(run.dependencies?.length)inputs.push(run.dependencies)
  if(run.protectedPaths?.length)inputs.push(run.protectedPaths)
  return hash(JSON.stringify(inputs))
}

// Called on reopen while the link and the previously verified approvals still
// exist. Never infer original approvals from a working tree or a changed HEAD.
export function rememberReview(run){
  const {ci,pr,candidate,verification:v}=run
  delete ci.reviewBase
  if(!pr?.head || !['ci-failed','ci-verified'].includes(run.phase) || ci.results?.head!==pr.head ||
     !candidate?.token || ci.tree?.token!==candidate.token || ci.local?.token!==candidate.token ||
     !v?.final || v.hold || !run.repairs?.length || !run.manifest?.reviewInputs ||
     run.manifest.reviewInputs!==reviewInputs(run) ||
     !run.required.every(role=>ci.local.approvals?.includes(role) && (role==='tester'||v.reviewers?.includes(role))))return
  ci.reviewBase={head:pr.head,branch:candidate.branch,token:candidate.token,inputs:run.manifest.reviewInputs,
    offset:run.repairHistory?.length??0,lines:v.reusedLines??0}
}

// Only existing, ordinary test sources. No support files, snapshots, fixtures,
// project settings, scripts, generated data, or discovery by name alone.
const testPath=/(?:^|\/)(?:tests?|__tests__|specs?)\/(?:[\w.-]+\/)*(?:test_[\w-]+\.py|[\w.-]+_test\.(?:py|go|rb)|[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w.-]+Tests?\.(?:cs|java|kt|swift))$/

// Existing colocated JS/TS tests are eligible on the same strict terms.
const colocated=/^(?:(?!fixtures?\/|scripts?\/|generated\/|__snapshots__\/)[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/
function testDelta(run,base,paths){
  if(!paths.length || paths.length>3 || paths.some(file=>!testPath.test(file) && !colocated.test(file)))return
  const repairs=run.repairHistory?.slice(base.offset)
  if(!repairs?.length || repairs.some(item=>!item.evidence || !paths.includes(item.path)) ||
     paths.some(file=>!repairs.some(item=>item.path===file)))return
  const diff=(...args)=>git(run.root,'--no-replace-objects','diff','--no-ext-diff','--no-textconv',
    '--no-color','--no-renames',...args,base.head,'--')
  if(diff('--cached','--name-only','-z'))return
  const raw=diff('--raw','-z').split('\0')
  if(raw.length!==paths.length*2+1)return
  for(let i=0;i<paths.length;i++){
    if(!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(raw[i*2]) || !paths.includes(raw[i*2+1]))return
  }
  const patch=diff('--unified=0')
  if(Buffer.byteLength(patch)>8192 || /^(?:Binary files|GIT binary patch)|^[+-].*(?:\b(?:skip\w*|xfail|ignore|disabled|todo)\b|\.only\b)/im.test(patch))return
  const changes=patch.split('\n').filter(line=>/^[+-]/.test(line) && !/^(?:---|\+\+\+) /.test(line))
  const lines=base.lines+changes.length
  if(lines>60 || !changes.some(line=>line.startsWith('+')))return
  return lines
}

export function targetReview(p,run,csv,allow){
  const v=run.verification
  const roles=run.required.filter(role=>role!=='tester')
  const requested=csv.split(',')
  const base=run.ci?.reviewBase
  const paths=Object.keys(run.manifest.paths??{}).sort()
  Object.assign(v,{mode:'full',reviewNow:roles,reusedReviewers:[],changedPaths:null,previous:undefined})
  if(!allow || !p.git || run.manifest.manual || !base || run.repairs ||
     base.inputs!==reviewInputs(run) || run.candidate.head!==base.head || run.candidate.branch!==base.branch ||
     base.head!==run.ci.previousPR?.head || new Set(requested).size!==requested.length ||
     requested.some(role=>!roles.includes(role)||!Object.values(specialists).includes(role)))return
  try {
    const lines=testDelta(run,base,paths)
    if(!lines)return
    // Confirm the full checkout, including changes hidden from git diff.
    reviewedTree(p,run)
    Object.assign(v,{mode:'focused',changedPaths:paths,previous:{token:base.token,summary:run.ci.history.at(-1).reason},
      reviewNow:roles.filter(role=>!requested.includes(role)),reusedReviewers:requested,reuseFrom:base.head,reusedLines:lines})
  }catch { /* Uncertain comparison requires fresh review by all roles. */ }
}

export function checkReview(run){
  const v=run.verification
  if(!v?.reusedReviewers?.length)return
  const valid=v.reviewReuse==='docs'
    ? run.manifest?.reviewInputs===reviewInputs(run) && v.previous?.token===v.reuseFrom
    : run.ci?.reviewBase?.inputs===reviewInputs(run) && v.reuseFrom===run.candidate?.head
  if(!valid)
    throw Error('Review inputs changed. Use verify --full and obtain fresh approvals.')
}
