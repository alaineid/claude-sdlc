// A tester that started beside the reviewers can still be working when they
// approve. Final goes ahead and adds the registered commands. That tester may
// finish its focused checks until its next handback, never longer. A hold, the
// registered commands and the verdict keep their own rules.
import {closeSync,constants,lstatSync,openSync,readFileSync,writeSync} from 'node:fs'
import {join} from 'node:path'
import {hash,usage} from './store.mjs'
import {worker,workers} from './workers.mjs'

const receipt=(p,run)=>join(p.dir,run.id+'.early-'+hash(JSON.stringify([run.session,run.candidate.token])))

// Usage records the observed route only at a handback. Until then keep the
// route of each accepted launch for this exact candidate, and the agent of each
// accepted message, which can give a tester that is already at work this candidate.
export function recordTester(p,run,entry){
  if(run.phase!=='review' || !run.candidate?.token || run.verification?.final)return
  const fd=openSync(receipt(p,run),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600)
  try{writeSync(fd,JSON.stringify({...entry,at:Date.now()})+'\n')}finally{closeSync(fd)}
}
function recorded(p,run){
  const file=receipt(p,run)
  if(!lstatSync(file,{throwIfNoEntry:false})?.isFile())return []
  return readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line))
}

// Only a tester that is still in its first assignment on this candidate.
// Launches with different routes cannot be told apart, so report none.
export function testerRoute(p,run,id){
  try{
    const now=worker(run.session,id)
    if(now?.role!=='tester' || now.returned)return
    const routes=new Set(recorded(p,run).filter(({route,at})=>route && at<=now.started).map(({route})=>route))
    return routes.size===1?[...routes][0]:undefined
  }catch{ /* No launch is known. */ }
}

// Runs frozen by 1.12.0 have only stage times. A return from a wait repeats the
// review stage there, so take the first one since the work before it.
export function frozenAt(run){
  const events=run.timeline??[]
  const before=events.findLastIndex(({stage})=>stage!=='review' && !stage.startsWith('waiting-'))
  return run.verification?.frozenAt??(Date.parse(events.slice(before+1).find(({stage})=>stage==='review')?.at)||0)
}
// Testers that started on this candidate, or were given it while they worked,
// and have not handed back. One that pauses for its own background command still
// works. A tester left over from an earlier candidate does not count.
export function testersAtWork(p,run){
  const since=frozenAt(run)
  let given=[]
  try{given=recorded(p,run).map(({to})=>to)}catch{ /* The start time still counts. */ }
  return workers(run.session).filter(({id,role,returned,state})=>role==='tester' &&
    (!returned || state==='waiting-task') && (given.includes(id) || worker(run.session,id)?.started>=since)).map(({id})=>id)
}
export const paused=(session,id)=>workers(session).some(row=>row.id===id && row.state==='waiting-task')

// A handback in this final round ends the exception, also after a resume. A stop
// beside a background command that still runs is a pause, unless it is signed.
export function finishing(p,run,id){
  const v=run.verification
  return !!v?.final && !!v.focusing?.includes(id) &&
    !usage(p,run.id).some(row=>row.agent===id && row.batch===v.batch)
}

// The early tester that final continues, or why the coordinator has to choose.
// Never leave the choice out: a second tester could sign off without the
// findings of the first.
export function continuing(p,run){
  const ids=(run.verification?.focusing??[]).filter(id=>finishing(p,run,id))
  if(!ids.length)return {}
  const rows=usage(p,run.id),again='dispatch '+run.id+' tester <risk> <assignment> --to='
  const known=ids.filter(id=>testerRoute(p,run,id) || rows.some(row=>row.agent===id && row.role==='tester' && row.session===run.session))
  if(ids.length===1 && known.length)
    return {id:ids[0],next:'Still working. Continue it now with '+again+ids[0]+'. Do not wait for its focused report or start another tester.'}
  return {problem:(ids.length===1?'Tester '+ids[0]+' is still working, but its launch on this candidate is unknown. Wait for its handback, then use '+again+ids[0]+'.':
    'Testers '+ids.join(', ')+' are still working. Continue one with '+again+'<id> and collect the findings of the others first.')+
    ' Start another tester only if '+(ids.length===1?'it no longer runs':'none of them runs')+'.'}
}
