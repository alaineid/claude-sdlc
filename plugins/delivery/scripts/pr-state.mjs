// Work only with verified coordinator read-backs. Never call a host, merge,
// change policy, persist a human PR body in the checkpoint or issue credentials.
import {openSync,fstatSync,readFileSync,closeSync,constants} from 'node:fs'
import {isAbsolute} from 'node:path'
import {hash} from './store.mjs'
import {ticketHold} from './ticket-hold.mjs'
import {isDeepStrictEqual} from 'node:util'

function check(ok,message){if(!ok)throw Error(message)}
const full=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const start='<!-- delivery:verification '
const end='<!-- /delivery:verification -->'
const clean=text=>text.replaceAll('\r\n','\n')
// Azure DevOps refuses a longer PR description.
export const azureLimit=4000

export function readFacts(path){
  check(typeof path==='string' && isAbsolute(path),'Use an absolute path to a private JSON snapshot of the live PR.')
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    check(stat.isFile() && stat.size<=524288,'Expected a small regular JSON file.')
    return JSON.parse(readFileSync(fd,'utf8'))
  }finally{closeSync(fd)}
}

export function section(text,head){
  check(full.test(head),'Use the full published source commit.')
  return start+head+' '+hash(clean(text))+' -->\n'+text+'\n'+end
}

export function inspectBody(body,head){
  check(typeof body==='string' && full.test(head),'Expected PR description and full source commit.')
  if(!body.includes(start) && !body.includes(end))return {status:'unmanaged'}
  const matches=[...body.matchAll(/<!-- delivery:verification ([a-f0-9]{40,64}) ([a-f0-9]{64}) -->\r?\n([\s\S]*?)\r?\n<!-- \/delivery:verification -->/g)]
  if(matches.length!==1 || body.split(start).length!==2 || body.split(end).length!==2)return {status:'ambiguous'}
  const [block,source,digest,text]=matches[0]
  if(!full.test(source)||digest!==hash(clean(text)))return {status:'edited'}
  return {status:source===head?'current':'stale',source,block}
}

function samePR(run,facts){
  const pr=run.pr
  check(pr && pr.url===facts.url && pr.head===facts.head && pr.base===facts.base && full.test(facts.head),
    'PR URL, base or head changed. Re-read the linked PR before preparing an update.')
  return pr
}

// Replace only the previous verified block. Never append conflicting facts
// to a legacy description or overwrite a human edit.
export function refresh(run,facts,postCI){
  const pr=samePR(run,facts),copy=run.publicationText
  check(copy && copy.token===run.candidate?.token && copy.head===pr.head,'No matching managed text for the linked head. Preserve the description and reconcile manually.')
  const current=inspectBody(facts.body,pr.head)
  if(postCI){
    check(facts.isDraft===false && typeof facts.status==='string' && /^(open|opened|active)$/i.test(facts.status),
      'Read the current open, non-draft PR including status and isDraft before refreshing CI facts.')
    const text=postCI()
    if(text!==copy.text){
      if(copy.confirmed===hash(section(copy.text,pr.head)))copy.priorCI=copy.confirmed
      copy.text=text
    }
    copy.session=run.session
  }
  const local=section(copy.text,pr.head)
  const result={head:pr.head,url:pr.url,base:pr.base}
  if(current.status==='current' && clean(current.block)===clean(local)){
    copy.confirmed=hash(clean(local))
    delete copy.priorCI
    delete copy.needsSync
    return {...result,status:'verified'}
  }
  delete copy.confirmed
  const expected=postCI?(current.status==='current'?copy.priorCI:undefined):
    current.status==='stale' && current.source===run.ci?.previousPR?.head?copy.previous:undefined
  if(!expected || hash(clean(current.block))!==expected)
    return {...result,status:'manual',reason:current.status,section:local,
      next:'Unverified. Preserve human edits and reconcile manually. Include the complete section, then re-read and require pr-sync verified.'}
  const body=facts.body.replace(current.block,()=>local)
  if(pr.host==='azure' && body.length>azureLimit)return {...result,status:'manual',reason:'Azure description length',section:local}
  return {...result,status:'update',body,before:hash(facts.body),
    next:'Confirm the same PR, source and unchanged body before the authorized edit. Read back and run pr-sync again.'}
}

const allowed=new Set(['mergeCommitMessage','deleteSourceBranch','mergeStrategy','squashMerge',
  'transitionWorkItems','autoCompleteIgnoreConfigIds','bypassPolicy','bypassReason','triggeredByAutoComplete'])
function options(o){
  check(o && typeof o==='object' && !Array.isArray(o) && Object.keys(o).every(k=>allowed.has(k)),
    'Review unrecognized or missing completion settings manually.')
  check(!o.bypassPolicy && !o.bypassReason && !o.autoCompleteIgnoreConfigIds?.length,'Never restore policy overrides.')
  const result={}
  for(const key of ['mergeCommitMessage','deleteSourceBranch','mergeStrategy','squashMerge','transitionWorkItems']){
    const v=o[key]
    if(v==null)continue
    check(key==='mergeCommitMessage'?typeof v==='string' && v.length<=65536:
      key==='mergeStrategy'?['noFastForward','squash','rebase','rebaseMerge'].includes(v):typeof v==='boolean',
      'Invalid Azure completion setting '+key)
    result[key]=v
  }
  return result
}

// The caller supplies the authenticated user's ID independently of the PR.
// The output is a proposed PATCH body only. Never infer consent from a vote.
export function completion(run,facts,mode,actor){
  const pr=samePR(run,facts)
  check(pr.host==='azure' && facts.status==='active' && facts.isDraft===false &&
    Object.hasOwn(facts,'autoCompleteSetBy') && Object.hasOwn(facts,'completionOptions'),
    'Need full active, ready Azure PR metadata including autocomplete and completion options.')
  check(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actor),'Verify the authorized Azure user ID.')
  const enabled=facts.autoCompleteSetBy!=null
  check(!enabled || facts.autoCompleteSetBy.id===actor,'Another user controls autocomplete. Preserve their settings.')
  const current=options(facts.completionOptions??{})
  const previous=run.azureCompletion
  const hold=ticketHold(run)
  const warning=hold && enabled && current.transitionWorkItems!==false?{ticketHold:hold}:{}
  if(mode==='capture'){
    if(enabled){
      check(facts.completionOptions,'Read the complete options before capture.')
      run.azureCompletion={url:pr.url,base:pr.base,head:pr.head,actor,options:current}
    }
    return {status:enabled?'saved':'off',head:pr.head,hasSnapshot:!!run.azureCompletion,...warning}
  }
  check(previous && previous.url===pr.url && previous.base===pr.base && previous.actor===actor &&
    [pr.head,run.ci?.previousPR?.head].includes(previous.head),'Require saved settings from this PR and authorized user.')
  if(enabled){
    check(isDeepStrictEqual(previous.options,current),'Completion options changed. Preserve the live settings and reconcile manually.')
    previous.head=pr.head
    return {status:'verified',head:pr.head,...warning}
  }
  check(mode==='restore' && facts.mergeStatus==='succeeded','Require explicit authorization and a conflict-free active head.')
  check(!hold || previous.options.transitionWorkItems===false,hold)
  if(run.publicationFlow){
    const copy=run.publicationText
    const body=typeof facts.body==='string'?inspectBody(facts.body,pr.head):null
    check(!copy?.needsSync && copy?.head===pr.head && copy.token===run.candidate?.token && body?.status==='current' &&
      copy.confirmed===hash(clean(body.block)),'Verify the current description with pr-sync before restoring autocomplete.')
  }
  check(Object.keys(current).every(k=>current[k]===previous.options[k]),'A completion option changed. Check the user choice first.')
  return {status:'proposed',url:pr.url,head:pr.head,
    patch:{autoCompleteSetBy:{id:actor},completionOptions:{...previous.options}},
    next:'Confirm authorization, exact head and settings immediately before updating. Verify with a fresh read and pr-options verify.'}
}
