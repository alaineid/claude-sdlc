// Coordinator records host facts. These transitions neither call a host nor
// turn an unexecuted requirement into a pass.
import {prRemote} from './pr-remote.mjs'
import {verifiedResults} from './published.mjs'
import {snapshot} from './store.mjs'
import {checkCommit,reviewedTree} from './tree.mjs'
import {stage,invalidate,rememberReview,checkReview} from './rounds.mjs'
import {planRepairs} from './repairs.mjs'
import {ready,link} from './lifecycle.mjs'
import {recheck} from './checks.mjs'
import {ciPrompt} from './ci-handoff.mjs'
import {keepCheckedCommit} from './generated.mjs'

const requireValue=(ok,message)=>{if(!ok)throw Error(message)}
export function inPublication(run){
  return ['ready-to-publish','ci-pending','ci-failed','ci-verified','deployment-pending'].includes(run.phase)
}
export function preserveFinal(p,run){
  return run.workflowVersion>=5 && run.phase==='review' && run.scope!=='local' &&
    run.verification?.final && !run.verification.hold && p.git && !run.manifest?.manual &&
    run.candidate?.token===snapshot(p).token
}

// A project can run its entire suite locally and still require a real
// deployment. Bind those pending rows to the normal reviewed PR handoff,
// without scheduling CI or manufacturing a passing hosted build.
export function prepareDeployment(run,tester){
  if(run.ci?.localRepair)requireValue(tester?.rows.every(row=>!['LIVE','CI','CI+LIVE'].includes(row.status)),
    'A local PR repair cannot replace pending CI or deployment evidence.')
  if(run.ci && !run.ci.deploymentOnly)return
  // A reopened PR still owns the mapped follow-up if the user explicitly
  // deferred its acceptance row after publication. Keep the ticket on hold.
  const waiting=tester?.rows.filter(row=>row.status==='LIVE' ||
    (run.ci?.deploymentOnly && row.status==='DEFERRED' && run.deferrals?.[row.id]?.status==='approved' &&
      tester.liveRequired?.includes(row.id) && run.postChecks?.some(item=>item.rows.includes(row.id))))??[]
  requireValue(run.workflowVersion>=7 && run.scope!=='local' && run.testPolicy?.mode==='local' &&
    waiting.length && waiting.every(({id})=>tester.liveRequired?.includes(id)),
    'Prepublish needs registered CI or a mandatory deployment check on a publishable run')
  for(const {id} of waiting)requireValue(run.postChecks?.some(item=>item.status==='PENDING' && item.rows.includes(id)),
    'Register the deployment check with postcheck for '+id+' before prepublish. Keep the existing test results.')
  run.ci??={suites:[],deploymentOnly:true}
}

export function prepublish(p,run,evidence,approvals){
  requireValue(p.git && run.scope!=='local' && (run.ci?.suites.length || run.ci?.deploymentOnly || run.ci?.localRepair),'Register the required CI policy on a publishable Git checkout first')
  const v=run.verification
  requireValue(v?.final && run.required.every(r=>r==='tester'||v.reviewers?.includes(r)),'Require final reviewer signoff')
  requireValue(!v.hold && !run.repairs,'Resolve all review findings before publication')
  checkReview(run)
  const tree=reviewedTree(p,run)
  run.ci.tree=tree
  run.ci.local={evidence,approvals,token:run.candidate.token,at:new Date().toISOString()}
  run.phase='ready-to-publish'
  stage(run,'publication')
}

// A PR link is proof of publication only. Ticket sync still requires completion.
export function linkCI(p,run,url,base,head){
  requireValue(run.phase==='ready-to-publish' && run.ci.tree,'Run prepublish before binding a PR')
  checkCommit(p,run,run.ci.tree,head)
  const previous=run.ci.previousPR
  if(previous)requireValue(previous.url===url && previous.base===base,'Update the original PR and target')
  const remote=prRemote(p.root,url,previous?.remote)
  if(run.ci.tree.merge)requireValue(remote,'Cannot identify the reviewed PR remote')
  const pr=link(run,url,base,head)
  if(remote)pr.remote=remote
  if(run.ci.localRepair){
    run.phase='complete'
    run.completed=new Date().toISOString()
    run.evidence=run.ci.local.evidence
    run.approvals=run.ci.local.approvals
    delete run.manifest
    stage(run,'complete')
    return pr
  }
  // Local test policy says nothing about required PR policies.
  run.phase='ci-pending'
  stage(run,'waiting-ci')
  return pr
}

export function recordCI(p,run,head,url,base,rows,agents){
  const {ci,pr}=run
  requireValue(['ci-pending','ci-failed'].includes(run.phase) && pr && pr.url===url && pr.head===head && pr.base===base,
    'CI must match the linked PR, target and current source head')
  checkCommit(p,run,ci.tree,head)
  const discovery=ci.deploymentOnly && !ci.suites.length && run.phase==='ci-pending'
  if(discovery && rows.length===1 && rows[0].startsWith('--no-required-builds=')){
    const proof=rows[0].slice('--no-required-builds='.length).trim()
    requireValue(proof.length>=12 && !proof.includes('|'),'Supply the verified host policy reference for this head.')
    ci.results={head,observed:new Date().toISOString(),builds:[],deploymentOnly:true,noRequiredBuilds:proof}
    run.phase='deployment-pending'
    recheck(p,run,agents)
    stage(run,'waiting-environment')
    return 'verify-merge-then-deployment'
  }
  requireValue(rows.length>=ci.suites.length,'One build result per registered policy is required')
  // Keep every registered policy in order. Permit explicit additions only,
  // including after a project watcher recorded a partial set on a failed PR.
  const suites=[...ci.suites]
  while(rows[suites.length]?.startsWith('--required=')){
    const entry=rows[suites.length].slice('--required='.length)
    const name=entry.split('|')[0].trim()
    requireValue(name && name.length<=180 && !suites.includes(name),'Supply a new required PR build name once')
    rows[suites.length]=entry
    suites.push(name)
  }
  requireValue(suites.length>0,'Discover all required PR checks first. Supply --required=name|status|reference for each or verified --no-required-builds=<policy reference>.')
  const results=rows.slice(0,suites.length).map((s,i)=>{
    const [name,status,ref,...rest]=s.split('|').map(v=>v.trim())
    requireValue(!rest.length && name===suites[i] && ['PENDING','PASS','FAIL','BLOCKED'].includes(status) && ref,
      'Expected registered build name|PASS, FAIL, BLOCKED or PENDING|verified build reference in policy order')
    return {name,status,ref}
  })
  const testerPrompt=ciPrompt(p,run,results,rows.slice(suites.length))
  if(discovery)delete ci.deploymentOnly
  ci.suites=suites
  ci.results={head,observed:new Date().toISOString(),builds:results,testerPrompt}
  const failed=results.some(b=>b.status==='FAIL')
  const green=results.every(b=>b.status==='PASS')
  run.phase=failed?'ci-failed':green?'ci-verified':'ci-pending'
  if(!green)stage(run,failed?'review':'waiting-ci')
  if(green){
    recheck(p,run,agents)
    stage(run,run.postChecks?.some(c=>c.status==='PENDING')?'waiting-environment':'review')
  }
  if(green && run.postChecks?.some(c=>c.status==='PENDING'))return 'verify-merge-then-deployment'
  return failed?'diagnose-failed-checks':green?'confirm-outcomes-with-tester':'await-build'
}

// Either CI recorder invalidates the previous description, including any
// unsubmitted update. A later handoff must see the same outstanding action.
export function prHandoff(run,next){
  if(!run.pr || run.mergedAt || !run.ci?.results || !run.publicationText)return {next}
  run.publicationText.needsSync=true
  delete run.publicationText.payload
  return pendingRefresh(run,next)
}

export function pendingRefresh(run,next){
  if(!run.pr || run.mergedAt || !run.publicationText?.needsSync)return {}
  const deployment=['ci-verified','deployment-pending'].includes(run.phase) && run.postChecks?.some(c=>c.status==='PENDING')
  const when=deployment?'Before recommending merge, while live checks are pending, ':
    run.phase==='ci-verified'?'After tester signoff and finish, ':'Before handoff, '
  return {next:deployment || run.phase==='complete'?'verify-pr-description':next,
    prRefresh:when+'read the open non-draft PR (url, base, head, status, isDraft, body) and use pr-sync '+run.id+
      ' <absolute JSON path>. Update only as authorized, then re-read and require verified. Report a blocked or stale description. Never edit a merged PR or rerun pr-agent or pr-text.'}
}

export function verifiedHead(p,run,head){
  const {ci}=run
  requireValue(['ci-verified','deployment-pending'].includes(run.phase) && head && verifiedResults(run,head),
    'Await all PR checks on the exact published head')
  checkCommit(p,run,ci.tree,head)
}

export function reopen(run,reason,items){
  requireValue(inPublication(run),'Reopen only a pending CI handoff')
  ready(run)
  const {ci}=run
  if(items.length)planRepairs(run,items)
  if(run.phase==='ci-failed' && !items.length)throw Error('Record a focused repair per failing product check')
  ci.history??=[]
  ci.history.push({pr:run.pr,local:ci.local,results:ci.results,reason,round:run.round,offset:run.repairHistory?.length??0})
  rememberReview(run)
  if(run.pr){
    ci.previousPR=run.pr
    if(run.exportReview){
      ci.history.at(-1).exportReview=run.exportReview
      delete run.exportReview
    }
    // linkCI has already matched the committed tree to the reviewed bytes.
    // Only changes after this head can need another project export.
    if(run.exportPlan){
      ci.history.at(-1).exportPlan=run.exportPlan
      ci.history.at(-1).exportHistory=run.exportHistory
      delete run.exportHistory
      delete run.exportPlan
    }
  }else keepCheckedCommit(run)
  delete run.pr
  delete ci.tree
  delete ci.local
  delete ci.results
  delete run.previous
  invalidate(run)
  stage(run,items.length?'revision':'implementation')
}
