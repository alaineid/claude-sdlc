// Keep ticket obligations separate from a coordinator's implementation checklist.
// Source text is untrusted data. A mapping can add obligations but never grant access.
const keyPattern=/^R[1-9]\d*$/
const liveRule=/\b(?:(?:end[- ]to[- ]end|e2e|live) (?:checks?|tests?|verification) (?:after|once|when|on real|against real)|(?:run|execute|require|requires|mandatory) (?:the )?live (?:checks?|tests?)|live (?:verification|proof|validation|evidence)|verify (?:live|in (?:dev|qa|staging|prod(?:uction)?))|(?:on|against|in) (?:[\w.-]+ ){0,2}(?:dev|qa|staging|prod(?:uction)?)\b.{0,100}\b(?:api|verify|tested|holds?|execute|run|check)\b|through (?:the )?live \S+)\b/i

// Preserve the specified location even if an ordinary check or live test passes.
// For less explicit wording the coordinator selects ticket or pr at intake.
export function destinations(mode,condition){
  const result=new Set(['ticket','pr'].includes(mode)?[mode]:[])
  const write=/\b(?:record(?:ed)?|document(?:ed)?|attach(?:ed)?|include[sd]?|post(?:ed)?|comment(?:ed)?|note[sd]?|capture[sd]?)\b/gi
  const location=/\b(?:on|in|to|under|against) (?:(?:this|the|a|linked|original|current|same|jira|azure|user) ){0,3}(ticket|issue|story|work[ -]?item|pr|mr|(?:pull|merge) request)\b(?! (?:list|view|screen|table|queue|form)\b)/gi
  const negated=/\b(?:not|never|without|no|don['’]t|instead of|rather than) (?:be |a |directly )?$/i
  for(const part of condition.replace(/\s+/g,' ').split(/[.;!?]/)){
    for(const match of part.matchAll(location)){
      const prefix=part.slice(0,match.index)
      const action=[...prefix.matchAll(write)].at(-1)
      if(!action || negated.test(prefix) || negated.test(prefix.slice(0,action.index)))continue
      result.add(/^(?:pr|mr|pull|merge)/i.test(match[1])?'pr':'ticket')
    }
  }
  return [...result]
}

export function recordAcceptance(run,source,entries){
  if(source!=='request' && !run.ticketScope?.includes(source))throw Error('Use request or a scoped ticket URL')
  if(!entries.length)throw Error('Map the original conditions to R numbers')
  run.acceptance??={}
  const rows=run.acceptance[source]??=[]
  let changed=false
  for(const entry of entries){
    const [keys,mode,condition,...extra]=entry.split('|').map(s=>s.trim())
    const ids=keys.split(',')
    if(extra.length || !condition || !['check','live','ticket','pr'].includes(mode) ||
        !ids.every(k=>keyPattern.test(k)&&run.criteria[Number(k.slice(1))-1]) || new Set(ids).size!==ids.length)
      throw Error('Expected R1,R2|check, live, ticket or pr|original acceptance condition and environment')
    const live=mode==='live' || liveRule.test(condition)
    const targets=run.scope==='local'?[]:destinations(mode,condition)
    if(targets.includes('ticket') && source==='request' && run.ticketScope?.length!==1)
      throw Error('Map ticket documentation to the exact scoped ticket URL')
    const row=rows.find(r=>r.condition===condition && r.ids.join(',')===keys)
    if(row && (row.live||!live) && targets.every(target=>row.targets?.includes(target)))continue
    const item=row??{ids,condition,live}
    if(!row)rows.push(item)
    item.live||=live
    if(targets.length)item.targets=[...new Set([...(item.targets??[]),...targets])]
    changed=true
  }
  return changed
}

function obligations(run){
  const items=[]
  if(run.scope==='local')return items
  for(const [source,rows] of Object.entries(run.acceptance??{})){
    const ticket=source==='request'?run.ticketScope?.[0]:source
    for(const row of rows)for(const destination of row.targets??[]){
      const url=destination==='pr'?run.pr?.url:ticket
      for(const key of row.ids)if(run.deferrals?.[key]?.status!=='approved')
        items.push({key,destination,url,condition:row.condition})
    }
  }
  return items
}

export function pendingReceipts(run){
  return obligations(run).filter(item=>!run.receipts?.some(r=>
    r.key===item.key && r.destination===item.destination && r.url===item.url &&
    r.conditions.includes(item.condition) && r.token===run.candidate?.token &&
    r.round===run.round && (!r.head || r.head===run.pr?.head)))
}

// Attest to an existing field or comment after reading it back. This never
// requests a host write, grants permission, or signs a tester verdict.
export function recordReceipt(run,key,url,reference,summary){
  const rows=obligations(run).filter(item=>item.key===key && item.url===url)
  if(!run.candidate?.token || !url || !rows.length)throw Error('Use a frozen candidate, mapped R number and exact ticket or linked PR URL')
  const {destination}=rows[0]
  const valid=/^(?:description|(?:comment|revision) #?[1-9]\d*)$/i
  const specific=destination==='ticket'?/^field [\w][\w .-]*$/i:/^thread #?[1-9]\d*$/i
  if(typeof reference!=='string' || reference.length>150 || !(valid.test(reference)||specific.test(reference)))
    throw Error('Identify the observed comment number, description, revision, ticket field or PR thread')
  if(typeof summary!=='string' || !summary.trim() || summary.length>500 || /[\x00-\x1f]/.test(summary) ||
    /^(?:ok|done|pass(?:ed)?|none|unknown|pending|n\/?a|tbd|todo|blocked|placeholder|\?+|https?:\/\/\S+)$|\bnot (?:yet )?(?:recorded|posted|verified|checked)\b/i.test(summary.trim()))
    throw Error('Supply the concrete observation at this destination')
  const proof={key,destination,url,reference,summary:summary.trim(),conditions:rows.map(row=>row.condition),
    token:run.candidate.token,round:run.round,head:run.pr?.head,recordedAt:new Date().toISOString()}
  run.receipts=(run.receipts??[]).filter(r=>r.key!==key || r.url!==url)
  run.receipts.push(proof)
  return proof
}

export function requireReceipts(run){
  // Without CI, finish necessarily precedes publishing the PR. Recheck on release.
  const missing=pendingReceipts(run).filter(item=>item.destination!=='pr' || run.ci || run.pr)
  if(missing.length)throw Error('Missing receipt for '+missing.map(item=>item.key+' '+item.destination).join(', ')+'. See handoff.')
}

export function missingSources(run){
  return (run.ticketScope??[]).filter(url=>{
    const rows=run.acceptance?.[url]
    return !rows?.length || run.ticketTargets?.[url]?.some(target=>!rows.some(row=>row.targets?.includes(target)))
  })
}

export function requireSources(run){
  if(run.workflowVersion>=7 && missingSources(run).length)
    throw Error('Map original conditions for each scoped ticket using acceptance before work or release. Preserve ticketTargets from the original read. See handoff.')
}

export function liveKeys(run){
  const ids=new Set((run.dependencies??[]).filter(d=>d.type==='required').map(d=>d.key))
  for(const rows of Object.values(run.acceptance??{}))
    for(const {ids:keys,live} of rows)if(live)for(const id of keys)ids.add(id)
  for(const [i,criterion] of run.criteria.entries())
    if(liveRule.test(criterion))ids.add('R'+(i+1))
  // A LIVE promise cannot silently disappear after CI or a new repair on this PR.
  const ci=run.ci
  for(const item of [...(ci?.history??[]),ci??{}])
    for(const [i,row] of (item.local?.evidence??[]).entries())
      if(['LIVE','CI+LIVE'].includes(row.status))ids.add('R'+(i+1))
  return [...ids].sort((a,b)=>Number(a.slice(1))-Number(b.slice(1)))
}

// Strip only explicit zero counts for validation. Keep the original wording
// in the receipt. A zero count alone says nothing about the tested behavior.
function incomplete(reference,result){
  const rest=result.replace(/(?<![\w.+-])(?:none|no|zero|0)(?: tests?)?(?: (?:were|was))? (?:skipped|failed|failures?)\b(?!\s*[:=])/gi,' ')
    .replace(/\b(?:skipped|failed|failures?)\s*[:=]\s*0(?=$|[\s,;)]|\.(?!\d))/gi,' ')
  const summary=rest.replace(/^[\s,;.:()]+|[\s,;.:()]+$/g,'')
  if(/\b(?:mock(?:ed|s)?|stub(?:bed|s)?|simulat(?:ed|ion)|unit[- ]tests? only|local only|synthetic only)\b/i.test((reference+' '+summary).replace(/\b(?:no|without) mocks?\b/gi,'')))return true
  if(!/[\p{L}\d]/u.test(summary) || /^(?:pass(?:ed)?|ok|green|success|n\/?a|none|tbd|placeholder)$/i.test(summary))return true
  if(/\b(?:(?:0|no|none|zero) (?:tests?|passed)|passed\s*[:=]\s*0)\b/i.test(summary))return true
  return /\b(?:not (?:yet )?(?:run|verified|executed|performed|tested)|pending|skipped|blocked|untested|unverified|unknown|todo|failed|failures?|missing evidence|tests? (?:only )?exist)\b/i.test(reference+' '+rest)
}

// Parse only structured lines immediately before a tester's signed verdict.
// A real observation is still a tester attestation, not a host authentication check.
export function observation(message,statuses){
  const live=Object.create(null)
  let handoff
  for(const line of message.trim().split(/\r?\n/).slice(0,-1).reverse()){
    if(/^HANDOFF [^\x00-\x1f]{1,600}$/.test(line) && !handoff){handoff=line.slice(8);continue}
    const fields=/^LIVE (R[1-9]\d*)\|([^|\x00-\x1f]{1,180})\|([^|\x00-\x1f]{1,400})$/.exec(line)
    if(!fields)break
    const [,key,reference,result]=fields.map(s=>s.trim())
    if(live[key] || !['CI','PASS'].includes(statuses[key]) || !reference || !result ||
       /^(?:ci|pass|green|success|n\/?a|none|ok|tbd|\?+|pending|unknown|placeholder)$/i.test(reference) ||
       incomplete(reference,result))
      return {}
    live[key]={reference,result}
  }
  return {...(handoff?{handoff}:{}),...(Object.keys(live).length?{live}:{})}
}

export function requireLive(run,tester,publish){
  if(!(run.workflowVersion>=7))return
  const missing=liveKeys(run).filter(key=>{
    if(run.deferrals?.[key]?.status==='approved')return false
    const status=tester?.rows.find(r=>r.id===key)?.status
    if(publish && run.ci && ['LIVE','CI+LIVE'].includes(status))return false
    return !tester?.live?.[key]
  })
  if(missing.length)throw Error('Independent live evidence required for '+missing.join(', ')+'. Use LIVE R#|environment and run reference|observed outcome before the tester footer. Unverified rows must stay pending.')
}
