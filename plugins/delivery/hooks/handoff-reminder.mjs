// Only ask the coordinator to reconcile claims. Never turn prose into a
// verdict, run a command, access a host, or grant permission for a new check.
import {implementing,reviewing} from './invocation.mjs'
import {active,project} from '../scripts/store.mjs'
import {ciAdvice} from '../scripts/commands.mjs'
import {followup} from '../scripts/followup.mjs'
import {ticketHold} from '../scripts/ticket-hold.mjs'

export function handoffReminder(event){
  const text=event.last_assistant_message.slice(-12000)
  // A permission decision belongs in the host UI. Never offer a terminal
  // workaround or infer that permission was granted by a previous request.
  const manual=/\b(?:can you|could you|please|you (?:must|need to)|I need you to)\s+(?:copy(?: and paste)?|paste|run|execute)\s+(?:this|the following|that|the|one)\s+(?:command|line|script|snippet)\b/i.test(text) ||
    /\b(?:push (?:it |this |the branch )?(?:yourself|manually)|(?:you (?:must|need to)|please) push\b.{0,120}\b(?:command|terminal)|(?:next step is yours|your turn).{0,50}\bpush\b)/i.test(text) ||
    /\b(?:terminal (?:panel|window)|separate terminal)\b.{0,95}\b(?:bypass|go(?:ing)? around|work around)\b/i.test(text)
  if(manual && (reviewing(event) || implementing(event) || active(project(event.cwd)).some(r=>r.session===event.session_id)))
    return 'Do not ask for manual execution or a pasted approval. For authorized work submit the exact tool call for Claude’s normal permission check. For a user decision use AskUserQuestion with Allow and Decline. Respect review-only mode, project policy and denials. Never bypass a restriction or retry an unchanged denial. If a required prompt is unavailable, report the blocker.'
  const merge=/\b(?:ready (?:to|for) merge|can (?:now )?merge|auto[- ]?complete|approve (?:the )?merge|merge (?:it|now|the PR))\b/i.test(text)
  const green=/\b(?:builds?|checks?|polic(?:y|ies)|CI|validation|PR)\b[^\n.]{0,55}\b(?:passed|succeeded|green|successful)\b/i.test(text)
  const negative=/\b(?:fail(?:ed|ure)?|blocked|disabled|is off|is false|is null|missing|did not pass|does not match)\b/i.test(text)
  const positive=/\b(?:live|smoke|post[- ]merge|DEV|step \d+|checks?)\b[^\n.]{0,65}\b(?:passed|succeeded|verified|green)\b/i.test(text)
  if(!(merge || green || negative || positive) || reviewing(event))return
  const session=event.session_id
  const runs=active(project(event.cwd),true).filter(r=>(r.syncSession??r.session)===session)
  const live=runs.filter(r=>r.phase!=='complete')
  const candidates=live.length?live:runs
  if(candidates.length!==1)return
  const [run]=candidates
  if(!run.pr || run.scope==='local' || !['build-feature','fix-bug'].includes(run.kind))return
  if(!run.mergedAt){
    if(!merge && !green)return
    const notes=[]
    if(run.phase==='ci-pending')notes.push(ciAdvice(run))
    else if(run.publicationText?.needsSync && !/\b(?:stale|unverified|blocked|cannot update)\b/i.test(text))
      notes.push('Before recommending merge use pr-sync '+run.id+' with fresh open ready PR facts and verify the description. Report a blocker if it cannot be refreshed.')
    const hold=ticketHold(run)
    if(hold && !/(?:unchecked|uncheck|transition-work-items false|do not (?:complete|close) (?:linked|associated))/i.test(text))notes.push(hold)
    if(notes.length)return notes.join(' ')+' Use existing evidence only. If it is unavailable, report the gap. Do not merge.'
    return
  }

  const post=followup(run)
  if(!post?.record || !(positive || negative))return
  // A refusal to push another branch is not a deployment observation.
  if(/\b(?:push(?:ing)?|git push)\b/i.test(text) &&
    !/\b(?:live|smoke|DEV|deploy(?:ment|ed)?|checks?)\b/i.test(text) &&
    !post.checks.some(c=>text.includes(c.name)))return
  const waiting=post.checks.filter(c=>c.status==='PENDING')
  // A recorded failure plus other untouched scenarios is a valid stopping point.
  if(!positive && post.checks.some(c=>['FAIL','BLOCKED','SKIP'].includes(c.status)) &&
     !waiting.some(c=>text.includes(c.name)))return
  if(!positive && /\b(?:awaiting|waiting for|before running|not (?:yet )?run|unrun)\b/i.test(text) &&
     !/\b(?:failed|disabled|is off|is false|is null)\b/i.test(text))return
  return post.record+' Pending attempts include '+waiting.slice(0,8).map(c=>c.name+' '+c.attempt).join(', ')+
    '. If no observation exists say so. Do not launch a test or repair, infer a verdict or change tickets.'
}
