// A review round may contain many findings. Each developer owns one file at a
// time, with at most three corrections. Independent files can be repaired in
// parallel. File changes are a progress signal only, never a test verdict.
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {closeSync,constants,lstatSync,openSync,readFileSync,readSync,writeFileSync,writeSync} from 'node:fs'
import {hash} from './store.mjs'
import {repairDelta} from './tree.mjs'

function fingerprint(root,path){
  let file=root
  for(const part of path.split('/')){
    if(!part || part==='.' || part==='..' || part.toLowerCase()==='.git' || /[\\:]/.test(part))
      throw Error('Use a checkout-relative file path without traversal')
    file=join(file,part)
    try {
      if(lstatSync(file).isSymbolicLink())throw Error('Use a real file inside the checkout')
    } catch(error){if(error.code!=='ENOENT')throw error}
  }
  let stat
  try {stat=lstatSync(file)} catch(error){if(error.code==='ENOENT')return null;throw error}
  if(!stat.isFile())throw Error('Use a regular file as the repair target')
  return hash(readFileSync(file))
}

function item(root,id,description){
  const fields=description.split('|').map(x=>x.trim())
  if(fields.length!==4 || fields.some(x=>!x))throw Error('Expected path|line or symbol|one fix|focused check')
  const [path,anchor,fix,check]=fields
  return {id,path,anchor,fix,check,before:fingerprint(root,path)}
}

export function planRepairs(run,descriptions,group=false){
  if(!descriptions.length)throw Error('Supply one path|line or symbol|one fix|focused check per confirmed blocker')
  run.repairs=descriptions.map((description,i)=>item(run.root,'F'+run.round+'.'+(i+1),description))
  // Launch receipts belong to this list only. A later list may reuse the IDs.
  run.repairPlan=randomBytes(6).toString('hex')
  if(!group || !(run.workflowVersion>=7))return
  for(const [i,first] of run.repairs.entries()){
    if(first.group || !first.before)continue
    const members=[first]
    for(const task of run.repairs.slice(i+1)){
      if(task.group || task.path!==first.path)continue
      // Keep the order within a file. Overlapping anchors stay separate.
      if(members.length===3 || task.before!==first.before || members.some(r=>r.anchor===task.anchor) ||
        [...members,task].map(line).join('\n').length>1650)break
      members.push(task)
    }
    if(members.length>1)for(const task of members)task.group=first.id
  }
}

export function currentRepair(run){
  return run.repairs?.find(r=>!r.evidence)
}

// A related gap found while exercising a repair belongs to the still-open
// revision. Re-snapshot the target so earlier edits cannot count as the fix.
export function extendRepair(run,description){
  const reopened=run.ci?.history?.at(-1)
  const current=run.round>0 && (run.previous?.round===run.round ||
    (reopened?.round===run.round && reopened.offset===(run.repairHistory?.length??0)))
  if(!(run.workflowVersion>=7) || !current || run.phase!=='working' || run.timeline?.at(-1)?.stage!=='revision' ||
     !run.repairs?.length)
    throw Error('Use extend only during an open local revision.')
  const task=item(run.root,'F'+run.round+'.'+(run.repairs.length+1),description)
  if(run.repairs.some(other=>other.path===task.path && other.anchor===task.anchor && (!other.evidence || other.fix===task.fix)))
    throw Error('This correction is already covered. Check the existing evidence.')
  if(run.previous)delete run.previous.approvedNote
  task.extended=true
  run.repairs.push(task)
}

// Only the first assignment for this file in the immediate failed PR
// round can use a change that predates reopen. Older runs have reviewBase.
function existingChange(run,task){
  const ci=run.ci,prior=ci?.history?.at(-1),pr=ci?.previousPR,head=pr?.head
  if(task.extended || !head || !/^[0-9a-f]{40}$/.test(head) || run.previous || prior?.pr?.head!==head ||
    prior.pr.url!==pr.url || prior.pr.base!==pr.base || prior.results?.head!==head ||
    !prior.results.builds.some(b=>b.status==='FAIL'))return
  const base=prior.round===undefined?ci.reviewBase:prior
  if(!base || (base===prior?prior.round!==run.round:base.head!==head) ||
    base.offset!==(run.repairHistory?.length??0) || run.repairs.find(r=>r.path===task.path)!==task)return
  return repairDelta(run.root,head,task.path)
}

export function checkRepairEvidence(run){
  for(const task of run.repairs??[]){
    if(!task.prEvidence || run.repairs.findLast(r=>r.path===task.path)!==task)continue
    const delta=existingChange(run,task)
    if(!delta || delta.before!==task.prEvidence.before || delta.after!==task.prEvidence.after ||
       delta.head!==task.prEvidence.head)throw Error(task.id+' changed since the PR comparison. Inspect this repair again.')
  }
}

const line=({id,path,anchor,fix,check})=>'Repair: '+[id,path,anchor,fix,check].join(' | ')
const ids=tasks=>tasks.map(task=>task.id)
export const parallelRepairs=4

// An accepted Agent call leaves a line in a private receipt for this exact
// assignment. The first line keeps the target as that developer received it, so
// only a later edit counts. A receipt outlives a resume. The epoch tells whether
// the launch belongs to this session. It never records progress or permission.
const epoch=run=>run.repairEpoch??run.session
function receipt(p,run,tasks){
  return join(p.dir,run.id+'.repair-'+hash(JSON.stringify([run.repairPlan,tasks.map(task=>[line(task),task.before])])))
}
function launches(p,run,tasks){
  try{
    const file=receipt(p,run,tasks)
    if(!lstatSync(file).isFile())return
    const rows=readFileSync(file,'utf8').trim().split('\n').map(row=>JSON.parse(row))
    return {before:rows[0].before,current:rows.some(row=>row.epoch===epoch(run))}
  }catch{ /* No launch is known. */ }
}
// A list saved before receipts existed may already hold a finished first repair.
const unrecorded=(run,tasks)=>!run.repairPlan && tasks.includes(currentRepair(run))
export function recordLaunch(p,run,tasks){
  const before=unrecorded(run,tasks)?tasks[0].before:fingerprint(run.root,tasks[0].path)
  const row=JSON.stringify({epoch:epoch(run),before})+'\n'
  const fd=openSync(receipt(p,run,tasks),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600)
  try{writeSync(fd,row)}finally{closeSync(fd)}
}

// Two spellings can name one file on a case-insensitive disk.
function identity(root,path){
  try{
    const stat=lstatSync(join(root,path))
    if(stat.isFile())return stat.dev+':'+stat.ino
  }catch{ /* A missing file has only its name. */ }
  return path.toLowerCase()
}

// Every open assignment in review order. Grouped corrections stay together.
// received: a developer had it at some point. launched: one has it now.
function assignments(run,p){
  const open=(run.repairs??[]).filter(task=>!task.evidence),seen=new Set(),sets=[]
  for(const task of open){
    if(seen.has(task))continue
    const tasks=task.group?open.filter(other=>other.group===task.group):[task]
    for(const member of tasks)seen.add(member)
    const launch=launches(p,run,tasks),carried=tasks.every(member=>member.received)
    sets.push({ids:ids(tasks),path:task.path,tasks,prompt:tasks.map(line).join('\n'),key:identity(run.root,task.path),
      before:launch && !carried?launch.before:task.before,received:carried || !!launch,launched:!!launch?.current})
  }
  return sets
}
export function setChanged(run,set){
  return fingerprint(run.root,set.path)!==set.before
}

// One developer per file. A half-finished edit breaks the build of its
// neighbors in compiled code, so those files take turns within a top-level
// folder. A compiled file in the root can affect every folder.
const compiled=/\.(?:cs|csproj|fs|fsproj|vb|vbproj|sln|props|targets|java|kt|scala|go|rs|swift|m|mm|c|cc|cpp|h|hpp)$/i
export function readyRepairs(run,p){
  const sets=assignments(run,p),files=new Set(),areas=new Set()
  if(!(run.workflowVersion>=7))return sets.slice(0,1)
  const free=({path,key})=>{
    const area=compiled.test(path) && (path.includes('/')?path.split('/')[0].toLowerCase():'.')
    if(files.has(key) || area && (area==='.'?areas.size:areas.has(area) || areas.has('.')))return false
    files.add(key)
    if(area)areas.add(area)
    return true
  }
  const rank=set=>set.launched?0:set.received?1:2
  const ready=new Set([0,1,2].flatMap(value=>sets.filter(set=>rank(set)===value)).filter(free))
  return sets.filter(set=>ready.has(set))
}

// What can start now. A repair changed by an earlier session's developer needs
// inspection first, so it is never handed out again without --repair.
export function repairQueue(run,p){
  const ready=readyRepairs(run,p),assigned=ready.filter(set=>set.launched)
  const inspect=ready.filter(set=>{
    try{return (set.received || unrecorded(run,set.tasks)) && !set.launched && setChanged(run,set)}catch{return false}
  })
  const start=ready.filter(set=>!set.launched && !inspect.includes(set)).slice(0,Math.max(0,parallelRepairs-assigned.length))
  return {ready,assigned,inspect,start}
}

// Resolve only the first open assignment or one a developer received. Prior
// edits to a file nobody was assigned must not count as its repair. A wrong
// assignment can be corrected before anyone receives it.
function eligible(run,p,id,retarget=false){
  const current=currentRepair(run)
  if(!current)throw Error('No pending repair')
  const set=readyRepairs(run,p).find(set=>set.ids.includes(id))
  if(set && (retarget || set.ids.includes(current.id) || set.received))return set
  throw Error('Current repair is '+current.id+(run.repairs.some(r=>r.id===id && !r.evidence)?'. '+id+
    (set?' has no developer yet. Dispatch it first.':' waits for an earlier repair in the same file or build area.'):''))
}

// Earlier work cannot count as a later fix. Refresh each target that shares
// the file, and every target that no developer has received.
function refresh(run,p,paths){
  const keys=new Set([...paths].map(path=>identity(run.root,path)))
  for(const {tasks,path,key,received} of assignments(run,p)){
    if(received && !keys.has(key))continue
    try{
      const before=fingerprint(run.root,path)
      for(const task of tasks){
        task.before=before
        delete task.received
      }
    }catch{ /* repairProgress reports an unusable target. */ }
  }
}

const repairId=/^F\d+\.\d+$/
function recorded(run,values){
  const prior=run.repairs.find(task=>task.evidence && values.includes(task.evidence))
  if(prior)throw Error('This observation already belongs to '+prior.id+'. Describe the focused check and result of this repair.')
}
export function resolveRepairs(run,p,values){
  const separate=values.filter(value=>repairId.test(value)).length>1
  const entries=[]
  if(separate){
    for(let i=0;i<values.length;i+=2){
      if(!repairId.test(values[i]) || !values[i+1] || repairId.test(values[i+1]) || values[i+1].startsWith('--from-pr='))
        throw Error('Pair each repair ID with its own focused observation. Resolve a --from-pr comparison alone.')
      entries.push([values[i],values[i+1]])
    }
  }else{
    const [id,...observations]=values
    const members=eligible(run,p,id).ids
    if(members.length===1)return updateRepair(run,id,observations[0],false,observations[1],p)
    if(members[0]!==id || observations.length!==members.length || observations.some(value=>value.startsWith('--from-pr=')))
      throw Error('Provide one distinct focused observation per grouped correction in the listed order: '+members.join(', ')+'.')
    members.forEach((member,i)=>entries.push([member,observations[i]]))
  }
  if(new Set(entries.map(([id])=>id)).size!==entries.length || new Set(entries.map(([,text])=>text)).size!==entries.length)
    throw Error('Provide one distinct focused observation per repair ID.')
  recorded(run,entries.map(([,text])=>text))
  const sets=entries.map(([id])=>eligible(run,p,id))
  const tasks=entries.map(([id],i)=>sets[i].tasks.find(task=>task.id===id))
  const unchanged=tasks.filter((task,i)=>!setChanged(run,sets[i]))
  if(unchanged.length)throw Error(ids(unchanged).join(', ')+' target unchanged since assignment. Inspect the actual diff. Nothing was recorded.')
  tasks.forEach((task,i)=>task.evidence=entries[i][1])
  refresh(run,p,new Set(tasks.map(task=>task.path)))
}

export function repairProgress(run,p){
  if(!run.repairs)return
  const current=currentRepair(run)
  const total=run.repairs.length
  const completed=run.repairs.filter(task=>task.evidence).length
  if(!current)return {total,completed,
    beforeReview:'Check adjacent cases, a repeat, the reverse order and a negative control where relevant. For a related confirmed gap use extend before verify. Otherwise refreeze now.'}
  const {id,path,anchor,fix,check}=current
  const sets=assignments(run,p),{ready,assigned,inspect,start}=repairQueue(run,p)
  const own=sets.find(set=>set.ids.includes(id)),waiting=sets.length-ready.length
  let status
  try {
    status={targetChanged:setChanged(run,own)}
    if(!status.targetChanged){
      const delta=existingChange(run,current)
      if(delta)Object.assign(status,{existingChange:delta,compareOption:'--from-pr='+delta.head})
    }
  }
  catch {status={targetChanged:null,blocked:'Check the target path before proceeding. Use retarget for a corrected location.'}}
  return {total,completed,current:{id,path,anchor,fix,check},...status,
    ...(own.ids.length>1?{batch:own.ids}:{}),prompt:own.prompt,
    ...(sets.length>1?{ready:ready.map(set=>({ids:set.ids,path:set.path,
      ...(set.launched?{assigned:true}:inspect.includes(set)?{inspect:true}:{})})),waiting,
      ...(start.length>1?{parallel:'Prepare every unassigned ready repair in one call: dispatch '+run.id+' developers <risk> <task>. Send the returned Agent calls together.'}:{})}:{}),
    ...(assigned.length?{assigned:assigned.map(set=>set.ids.join('+')).join(', ')+'. If its developer is not running, inspect the file, then resolve it or replace the developer with dispatch '+run.id+' developer <risk> <task> --repair=<F id>.'}:{}),
    ...(inspect.length?{inspect:inspect.map(set=>set.ids.join('+')).join(', ')+' changed since an earlier developer started. Inspect the diff and focused check, then resolve it or use --repair for a new developer.'}:{})}
}

// What to do after a repair changes. A missing receipt never blocks work.
export function repairStep(run,p){
  if(!currentRepair(run))return 'refreeze-and-review'
  const {start,assigned}=repairQueue(run,p)
  return start.length>1?'dispatch-ready-repairs':start.length?'dispatch-one-repair':assigned.length?'await-assigned-repairs':'inspect-changed-repairs'
}

// Match a developer to its own repair through the prompt that started it, so
// parallel developers do not share an inspection limit. Cache the exact line.
export function agentRepair(run,p,event,sets){
  const {agent_id:agent,transcript_path:session}=event
  if(!/^[\w-]{1,128}$/.test(agent??''))return
  const file=join(p.dir,run.id+'.agent-'+hash(JSON.stringify([run.session,run.repairPlan,agent])))
  let text
  try{text=lstatSync(file).isFile()?readFileSync(file,'utf8'):''}
  catch{
    if(typeof session!=='string' || !session.endsWith('.jsonl'))return
    let fd
    try{
      const path=session.endsWith('/agent-'+agent+'.jsonl')?session:join(session.slice(0,-6),'subagents','agent-'+agent+'.jsonl')
      if(!lstatSync(path).isFile())return
      fd=openSync(path,'r')
      const data=Buffer.alloc(65536)
      const lines=data.toString('utf8',0,readSync(fd,data,0,data.length,0)).split('\n').slice(0,-1)
      for(const raw of lines){
        const row=JSON.parse(raw),content=row.type==='user' && row.agentId===agent && row.message?.content
        const prompt=(Array.isArray(content)?content.filter(part=>part.type==='text').map(part=>part.text):[content])
          .find(part=>typeof part==='string' && part.startsWith('Risk: '))
        if(prompt){text=prompt.split('\n').find(entry=>entry.startsWith('Repair: '))??'';break}
      }
      if(text===undefined)return
      writeFileSync(file,text,{flag:'wx',mode:0o600})
    }catch{ /* An unreadable prompt leaves the shared limit in place. */ }
    finally{if(fd!==undefined)closeSync(fd)}
  }
  return text===undefined?undefined:sets.find(set=>set.prompt.split('\n')[0]===text)??null
}

export function updateRepair(run,id,value,retarget,fromPR,p){
  const set=eligible(run,p,id,retarget),task=set.tasks.find(entry=>entry.id===id)
  if(retarget){
    const replacement=item(run.root,id,value)
    // Keep the state a developer received. Its edit still counts for the same
    // file, and a group that was handed out is still resolved together.
    for(const member of set.tasks){
      if(set.received)Object.assign(member,{before:set.before,received:true})
      else delete member.group
    }
    if(replacement.path===task.path)replacement.before=task.before
    else{
      delete task.received
      delete task.group
    }
    Object.assign(task,replacement)
    return
  }
  if(set.tasks.length>1)throw Error('Resolve the grouped corrections together.')
  recorded(run,[value])
  const changed=setChanged(run,set)
  if(fromPR!==undefined){
    const delta=!changed && existingChange(run,task)
    if(!delta || fromPR!=='--from-pr='+delta.head)
      throw Error('Require a verified difference from the exact failed PR head on this target at reopen.')
    task.prEvidence=delta
  }else if(!changed)throw Error(task.id+' target unchanged since assignment. Inspect the actual diff and check the assigned path. For a pre-existing repair inspect report and use compareOption only with verified evidence.')
  task.evidence=value
  // A later repair may touch this same file. Prior work is not new progress.
  refresh(run,p,new Set([task.path]))
}
