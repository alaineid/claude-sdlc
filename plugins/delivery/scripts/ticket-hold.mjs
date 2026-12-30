import {pendingReceipts} from './acceptance.mjs'
import {earlyChecks} from './followup.mjs'

// Azure's completion switch affects all linked work items. Before merge a
// PASS cannot be bound to the merge commit yet. Only first attempts can
// qualify for the same narrow --on-merge exception as sync --release.
export function ticketHold(run,host=run.pr?.host){
  if(host!=='azure' || run.scope==='local' || run.mergedAt)return
  const tickets=(run.tickets??[]).filter(t=>/^https:\/\/dev\.azure\.com\/[^/]+\/[^/]+\/_workitems\/edit\//i.test(t.url))
  if(!tickets.length)return
  const checks=run.postChecks??[]
  const accepted=run.phase==='complete'
  const early=(accepted || ['ci-verified','deployment-pending'].includes(run.phase)) && earlyChecks(run) &&
    tickets.every(t=>t.onMerge===true && t.mergeState && ['both','close-only'].includes(t.access) &&
      (!run.ticketScope || run.ticketScope.includes(t.url)))
  if(!run.postRequest && !pendingReceipts(run).length && (accepted && !checks.length || early))return
  return 'Keep “Complete associated work items” unchecked in Azure while verification is pending. Use --transition-work-items false for an authorized merge. Release each eligible ticket separately with sync --release after verifying the merge.'
}
