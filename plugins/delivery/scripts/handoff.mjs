import {ciAdvice,livePlan,reconcileCommand} from './commands.mjs'
import {pendingRefresh} from './ci.mjs'
import {ticketHold} from './ticket-hold.mjs'
import {workers} from './workers.mjs'
import {coverage} from './coverage.mjs'
import {operational,operationalPlan} from './review-context.mjs'
import {missingSources,pendingReceipts} from './acceptance.mjs'
import {progress} from './rounds.mjs'
import {repairProgress} from './repairs.mjs'
import {followup} from './followup.mjs'
import {monitorStatus} from './monitor.mjs'
import {results} from './reporting.mjs'
import {checks} from './checks.mjs'

// Resumes need decisions and the next assignment, not every old patch, input
// hash, build log or agent transcript. The full report remains available.
export function handoff(p,run,agents){
  const {id,kind,phase,scope,tier,domains,goal,criteria,required,ticketScope,tickets,testPolicy,acceptance,
    baseline,workflowVersion,candidate,verification:v,ci,pr,work,notes,deferrals,pushConditions}=run
  const summary={id,kind,phase,scope,tier,domains,goal,criteria,required,ticketScope,tickets,testPolicy,acceptance,
    baseline,workflowVersion,candidate,pr,delegation:run.delegation,dependencies:run.dependencies,protectedPaths:run.protectedPaths,exportReview:run.exportReview,deferrals,pushConditions,agreements:run.agreements,bootstrap:run.bootstrap,
    ticketTargets:run.ticketTargets,missingSources:missingSources(run),pendingReceipts:pendingReceipts(run),receipts:run.receipts,
    ciHandoff:ci?.results?.testerPrompt,
    work:work && {handoff:work.handoff,gateCount:work.gates?.length},
    notes:notes?.slice(-2),earlierNotes:Math.max(0,(notes?.length??0)-2),
    ci:ci && {deploymentOnly:ci.deploymentOnly,suites:ci.suites,results:ci.results && {...ci.results,testerPrompt:undefined},previousPR:ci.previousPR,repairs:ci.history?.length},
    verification:v && {final:v.final,reviewers:v.reviewers,hold:v.hold,holdFor:v.holdFor,
      checklistDelta:v.checklistDelta,focus:v.focus,changedPaths:v.focus?v.changedPaths:undefined,reviewNow:v.reviewNow,reusedReviewers:v.reusedReviewers,mode:v.mode,round:v.round}}
  const tester=checks(p,run,agents)
  return {run:summary,ticketHold:ticketHold(run),ciAdvice:ciAdvice(run),ciReconcile:reconcileCommand(run),...pendingRefresh(run),
    deploymentPlan:livePlan(run,tester),workers:workers(run.session),coverage:coverage(run),results:results(p,run,tester),operationalPlan:operationalPlan(run,agents),operational:operational(run,agents),postMerge:followup(run),watch:monitorStatus(p,run),checks:tester,progress:progress(run),repair:repairProgress(run,p)}
}
