// A review round may contain many findings. Each handoff covers one verified
// location or a bounded group of documentation corrections. File changes are a progress signal only, never a test verdict.
import {join} from 'node:path'
import {lstatSync,readFileSync} from 'node:fs'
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

export function planRepairs(run,descriptions,groupDocs=false){
  if(!descriptions.length)throw Error('Supply one path|line or symbol|one fix|focused check per confirmed blocker')
  run.repairs=descriptions.map((description,i)=>item(run.root,'F'+run.round+'.'+(i+1),description))
  if(groupDocs && run.workflowVersion>=7)for(let i=0;i<run.repairs.length;i++){
    const first=run.repairs[i]
    if(!first.before || !/\.md$/i.test(first.path) || run.repairs.slice(0,i).some(task=>task.path===first.path))continue
    const group=[first]
    for(const task of run.repairs.slice(i+1,i+3)){
      if(task.path!==first.path || task.before!==first.before || group.some(r=>r.anchor===task.anchor) ||
        [...group,task].map(line).join('\n').length>1700)break
      group.push(task)
    }
    if(group.length>1){
      for(const task of group)task.group=first.id
      i+=group.length-1
    }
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

export function targetChanged(run,task){
  return fingerprint(run.root,task.path)!==task.before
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
function batch(run,task){
  return task?.group?run.repairs.filter(r=>r.group===task.group && !r.evidence):[]
}
export function resolveBatch(run,id,values){
  const task=currentRepair(run)
  const tasks=batch(run,task)
  if(task?.id!==id || tasks.length<2 || values.length!==tasks.length || new Set(values).size!==values.length ||
     values.some(value=>value.startsWith('--from-pr=')))
    throw Error('Provide one distinct focused observation per grouped correction in the listed order.')
  if(!tasks.every(entry=>targetChanged(run,entry)))throw Error('The grouped target is unchanged.')
  tasks.forEach((entry,index)=>entry.evidence=values[index])
  const next=currentRepair(run)
  if(next)next.before=fingerprint(run.root,next.path)
}

export function repairProgress(run){
  if(!run.repairs)return
  const current=currentRepair(run)
  const total=run.repairs.length
  if(!current)return {total,completed:total,
    beforeReview:'Check adjacent cases, a repeat, the reverse order and a negative control where relevant. For a related confirmed gap use extend before verify. Otherwise refreeze now.'}
  const {id,path,anchor,fix,check}=current
  let status
  try {
    status={targetChanged:targetChanged(run,current)}
    if(!status.targetChanged){
      const delta=existingChange(run,current)
      if(delta)Object.assign(status,{existingChange:delta,compareOption:'--from-pr='+delta.head})
    }
  }
  catch {status={targetChanged:null,blocked:'Check the target path before proceeding. Use retarget for a corrected location.'}}
  return {total,completed:run.repairs.indexOf(current),current:{id,path,anchor,fix,check},...status,
    ...(current.group?{batch:batch(run,current).map(r=>r.id),prompt:batch(run,current).map(line).join('\n')}:
       {prompt:line(current)})}
}

export function updateRepair(run,id,value,retarget,fromPR){
  const task=currentRepair(run)
  if(!task || task.id!==id)throw Error(task?'Current repair is '+task.id:'No pending repair')
  if(retarget){
    for(const member of batch(run,task))delete member.group
    const replacement=item(run.root,id,value)
    if(replacement.path===task.path)replacement.before=task.before
    Object.assign(task,replacement)
    return
  }
  if(task.group)throw Error('Resolve the grouped corrections together.')
  const changed=targetChanged(run,task)
  if(fromPR!==undefined){
    const delta=!changed && existingChange(run,task)
    if(!delta || fromPR!=='--from-pr='+delta.head)
      throw Error('Require a verified difference from the exact failed PR head on this target at reopen.')
    task.prEvidence=delta
  }else if(!changed)throw Error(task.id+' target unchanged since assignment. Inspect the actual diff and check the assigned path. For a pre-existing repair inspect report and use compareOption only with verified evidence.')
  task.evidence=value
  // A later repair may touch this same file. Prior work is not new progress.
  const next=currentRepair(run)
  if(next)next.before=fingerprint(run.root,next.path)
}
