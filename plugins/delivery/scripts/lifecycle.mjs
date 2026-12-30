import {pending} from './followup.mjs'
import {parse} from './ticket.mjs'

// Tracker and Git requests stay in the coordinator's authenticated tools.
// This module checks normalized metadata only. No shell execution or credentials.
function check(ok,message) { if(!ok) throw Error(message) }
const sha = value => typeof value==='string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value)
function cleanURL(value) {
  const u=new URL(value)
  check(u.protocol==='https:' && !u.username && !u.password && !u.port &&
    !u.search && !u.hash && u.href===value && !/['\x00-\x20]/.test(value),
    'Use a canonical HTTPS URL without credentials, query or fragment')
  return u
}
function validateTicket(url) {
  cleanURL(url)
  const t=parse(url)
  if(t.tracker==='azure') {
    check(t.org && t.project && !/[/\\\x00-\x1f]/.test(t.project),'Invalid Azure project')
  }
}

// These limits narrow the coordinator's scope. Authorization must still be
// checked against the actual project and tracker before every transition.
function policy(access) {
  check(['both','start-only','close-only','read-only'].includes(access),'Invalid ticket access')
  return {start:access==='both'||access==='start-only',close:access==='both'||access==='close-only'}
}

function scope(entry) {
  // Earlier checkpoints had no explicit scope. Never promote a read-only entry.
  return entry.access ?? (entry.action==='read-only'?'read-only':'both')
}

// Requiring explicit scope never turns a string in a goal into permission to write.
export function declareTickets(run,refs,untracked){
  if(run.scope==='local') {
    check(!refs.length,'Local runs do not register tickets')
    return
  }
  check(!untracked || !refs.length,'Choose tickets or --untracked')
  refs.forEach(validateTicket)
  run.ticketScope=[...new Set(refs)]
  const ids=refs.map(ref=>{const t=parse(ref);return t.tracker==='azure'?'AB#'+t.key:t.key})
  // Match Jira's positive, unpadded issue numbers. A rule like DL-07 is not a ticket key.
  const hints=run.goal.match(/\b(?:[Aa][Bb]#\d+|[A-Z][A-Z0-9_]*-[1-9]\d*)\b/g)??[]
  const urls=run.goal.match(/https:\/\/[^\s]+\/(?:_workitems\/edit\/\d+|browse\/[A-Z][A-Z0-9_]*-\d+)/gi)??[]
  check(untracked || (hints.every(key=>ids.includes(key.toUpperCase())) && urls.every(url=>refs.includes(url))),
    'Declare every requested ticket before the goal with --ticket=<canonical-URL>. For incidental references only, use --untracked or omit them from the goal.')
}

export function track(run,url,category,...targets) {
  validateTicket(url)
  check(!run.ticketScope || run.ticketScope.includes(url),'Ticket outside declared scope')
  check(['Proposed','InProgress','Resolved','Completed','Removed','Unknown'].includes(category),'Invalid status category')
  const tickets=run.tickets??=[]
  const existing=tickets.find(t=>t.url===url)
  const entry=existing??{url}
  const access=targets[0]?.startsWith('--access=') ? targets.shift().slice('--access='.length) : scope(entry)
  const destination=targets[0]?.startsWith('--merge-state=') ? targets.shift().slice('--merge-state='.length) : undefined
  const atMerge=targets[0]==='--on-merge'
  if(atMerge)targets.shift()
  check(!targets.some(t=>t.startsWith('--')),'Invalid ticket option')
  const permissions=policy(access)
  // A new destination needs its own rule. Never carry an earlier one over.
  const onMerge=atMerge || (destination===undefined && entry.onMerge===true)
  const mergeState=destination ?? entry.mergeState
  check(!atMerge || (permissions.close && mergeState!==undefined),'Use --on-merge only with an authorized --merge-state')
  if(permissions.close && mergeState!==undefined){
    check(mergeState.trim() && mergeState.length<=128 && !/[\x00-\x1f]/.test(mergeState),'Invalid project merge state')
    entry.mergeState=mergeState
  } else delete entry.mergeState
  if(onMerge && entry.mergeState)entry.onMerge=true
  else delete entry.onMerge
  const eligible=permissions.start || permissions.close
  let action='read-only'
  if(eligible && ['Completed','Removed'].includes(category)) action='terminal'
  else if(eligible && category==='Unknown') action='blocked'
  else if(permissions.start) {
    if(category==='Proposed') {
      const names=[...new Set(targets)]
      const usual=names.filter(name=>/^(active|in progress|doing|committed)$/i.test(name))
      const target=usual.length===1?usual[0]:names.length===1?names[0]:null
      if(target && target.trim() && target.length<=128 && !/[\x00-\x1f]/.test(target)) {
        action='transition'
        entry.target=target
      } else action='blocked'
    } else action='preserve'
  }
  if(action!=='transition') delete entry.target
  Object.assign(entry,{category,action,access})
  if(!existing) tickets.push(entry)
  return {...entry,afterMerge:permissions.close && !['terminal','blocked'].includes(action)}
}

export function ready(run) {
  check(!run.ticketScope?.some(url=>!run.tickets?.some(t=>t.url===url)),
    'Register every scoped ticket with ticket before work, including already active tickets')
  check(!run.tickets?.some(t=>['transition','blocked','terminal'].includes(t.action)),
    'Verify the ticket start status before work. Do not reopen terminal tickets.')
}

function pull(url,base,head) {
  const u=cleanURL(url)
  const path=u.pathname
  const host=u.hostname==='github.com' && /^\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(path)?'github':
    u.hostname==='dev.azure.com' && /^\/[^/]+\/[^/]+\/_git\/[^/]+\/pullrequest\/[1-9]\d*$/i.test(path)?'azure':
    /^\/(?:[^/]+\/)+-\/merge_requests\/[1-9]\d*$/.test(path)?'gitlab':null
  check(host && sha(head) && typeof base==='string' && /^[\w][\w./+-]*$/.test(base),'Invalid PR, target branch or head SHA')
  return {url,base,head,host}
}

export function link(run,url,base,head) {
  check((run.phase==='complete' || (run.phase==='ready-to-publish' && run.ci?.tree)) && run.scope!=='local' && (run.workflowVersion>=3 || run.tickets?.length),'Need a verified publishable run')
  ready(run)
  const pr=pull(url,base,head)
  if(run.pr) check(run.pr.url===url && run.pr.base===base && run.pr.head===head,'Already bound to a different PR, target or head')
  run.pr??={...pr,linkedAt:new Date().toISOString()}
  return run.pr
}

// A finished acceptance matrix is distinct from a merged pull request.
// Match the provider's fresh source SHA, even for a squash or rebase merge.
export function sync(run,kind,...facts) {
  const observing=['ci-verified','deployment-pending'].includes(run.phase) && run.postChecks?.length && run.ci?.results?.head===run.pr?.head
  check(kind===run.kind && (run.phase==='complete'||observing) && run.scope!=='local' && run.pr,'No matching verified PR handoff')
  const {url,base,head}=run.pr
  const pr=pull(url,base,head)
  ready(run)
  if(!facts.length) return {pr,check:'Read the live PR before any ticket action'}
  const [liveURL,target,source,status,merge]=facts
  check(liveURL===url && target===base && source===head,'PR, target or source revision changed. Recheck the reviewed work.')
  const merged={github:'MERGED',azure:'completed',gitlab:'merged'}[pr.host]
  if(status!==merged) return {pr,merged:false,tickets:[]}
  check(facts.length===5 && sha(merge),'Missing merge commit evidence')
  // While acceptance is open only a ticket whose own rule applies at the merge is eligible.
  const open=observing || pending(run,head,merge).length>0
  const eligible=(run.tickets??[]).filter(t=>{
    validateTicket(t.url)
    return (!run.ticketScope||run.ticketScope.includes(t.url)) && policy(scope(t)).close &&
      (!open || (t.onMerge===true && !!t.mergeState))
  })
  const projectTargets=eligible.filter(t=>t.mergeState).map(t=>({url:t.url,state:t.mergeState}))
  return {pr,merged:true,merge,tickets:[...new Set(eligible.map(t=>t.url))],projectTargets}
}
