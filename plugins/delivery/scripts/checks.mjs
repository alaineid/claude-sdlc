// No shell evaluation. Match only simple literal argv and common npm directory forms.
// Keep different workspaces, arguments, environments and dynamic syntax distinct.
import {resolve,relative,delimiter,basename} from 'node:path'
import {writeFileSync,existsSync,realpathSync,accessSync,statSync,constants} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {claim,schedule,scheduleCommand,weight} from './schedule.mjs'
import {hash} from './store.mjs'
import {gateAliases} from './gate-equivalence.mjs'
import {discoverInputs,missingInputs,sourceFiles,existingSources,checkSources} from './gate-inputs.mjs'
import {needsOutput,captured,launchKey,outputFor,hasOutput,reservation} from './gate-output.mjs'
import {sourceStatus} from './tester-source.mjs'
import {liveKeys,observation} from './acceptance.mjs'

export const pendingStates=['CI','LIVE','CI+LIVE']

function canonical(path){
  try {return realpathSync(path)} catch {return path}
}
function literal(command,cwd,root){
  const parts=command.trim().match(/'[^']*'|"[^"\x60$\\]*"|&&|[^\s'"\x60$\\;&|<>()*?\[\]{}~#]+/g)
  if(!parts || parts.join(' ')!==command.trim().replace(/\s+/g,' ') || /[\r\n]/.test(command))return
  const words=parts.map(s=>/^['"]/.test(s)?s.slice(1,-1):s)
  if(words[0]==='cd' && parts[2]==='&&'){
    cwd=resolve(cwd,words[1])
    words.splice(0,3)
  }
  if(!words.length || words.includes('&&'))return
  if(words[0]==='npm'){
    if(words[1]==='--prefix' && words[2]){
      cwd=resolve(cwd,words[2])
      words.splice(1,2)
    } else if(words[1]?.startsWith('--prefix=')){
      cwd=resolve(cwd,words[1].slice(9))
      words.splice(1,1)
    }
    if(words[1]==='run' && words[2]==='test')words.splice(1,1)
  }
  return [relative(root,canonical(cwd)),words]
}
export function gateId(command,root,cwd=root){
  cwd=canonical(cwd)
  return hash(JSON.stringify(literal(command,cwd,root)??[relative(root,cwd),command.trim()]))
}

// Exact keys control launches. Broader aliases are for denial only.
export function equivalentGate(run,command,cwd=run.root,except=-1){
  if(!run.work?.aliases)return -1
  const keys=gateAliases(command,run.root,cwd)
  return run.work.aliases.findIndex((list,i)=>i!==except && list?.some(key=>keys.includes(key)))
}
export function registerGate(run,command,key,index=run.work.gates.length){
  const w=run.work
  if(w.gates.includes(key) && index===w.gates.length)return
  if(w.gates.some((value,i)=>i!==index && value===key) || equivalentGate(run,command,run.root,index)!==-1)
    throw Error('Duplicate gate. Register one launch for the suite, including reporting variants.')
  w.gates[index]=key
  w.aliases??=[]
  w.capture??=[]
  w.aliases[index]=gateAliases(command,run.root)
  w.capture[index]=needsOutput(command)
  if(run.coordinated){
    (w.slots??=[])[index]=w.capture[index]?weight(command):0
    // Only default discovery at the root has a predictable file pool. Reset
    // the hint on rebind and never store the launch string.
    if(key===gateId('node --test',run.root))w.nodeDiscovery=index
    else if(w.nodeDiscovery===index)delete w.nodeDiscovery
  }
  const parsed=literal(command,run.root,run.root)
  const inputs=discoverInputs(run.root,parsed)
  const id='G'+(index+1)
  const paths=existingSources(run.root,sourceFiles(run.root,parsed))
  if(paths.length)(w.sources??={})[id]=paths
  else if(w.sources)delete w.sources[id]
  if(inputs.length)(w.inferred??={})[id]=inputs
  else if(w.inferred)delete w.inferred[id]
}

// Only inspect files. Never evaluate shell text or persist the command.
function runnable(name,cwd){
  const dirs=name.includes('/')?['']:(process.env.PATH??'').split(delimiter)
  return dirs.some(dir=>{
    try {
      const path=resolve(cwd,dir,name)
      accessSync(path,constants.X_OK)
      return statSync(path).isFile()
    } catch {return false}
  })
}

export function validateGate(command,root,key,cwd=root){
  const parsed=literal(command,cwd,root)
  if(!parsed)throw Error(key+' needs a literal command. Use resolved paths and explicit arguments.')
  const [dir,[bin,first]]=parsed
  const base=resolve(root,dir)
  let directory=false
  try {directory=statSync(base).isDirectory()} catch {}
  if(!directory)throw Error(key+' working directory is missing. Verify the checkout and prerequisites.')
  if(!bin || !runnable(bin,base))throw Error(key+' executable is unavailable. Use the installed executable path.')
  if(['mono','dotnet'].includes(basename(bin)) && /\.(exe|dll)$/i.test(first)){
    let ok=false
    try {ok=statSync(resolve(base,first)).isFile()} catch {}
    if(!ok)throw Error(key+' runner file is missing. Check the path and build prerequisites.')
  }
  return gateId(command,root,cwd)
}

export function validateFinal(run,commands){
  const gates=run.work?.gates??[]
  if(commands.length!==gates.length)throw Error('Supply all '+gates.length+' actual tester commands in G order before final.')
  const errors=[]
  for(const [i,key] of gates.entries()){
    const name='G'+(i+1)
    try {
      checkSources(run,name,run.candidate?.merging?sourceFiles(run.root,literal(commands[i],run.root,run.root)):undefined)
      if(validateGate(commands[i],run.root,name)!==key)
        errors.push(name+' does not match registration. Confirm the command or rebind that gate.')
    }catch(error){errors.push(error.message)}
  }
  if(errors.length)throw Error(errors.join(' '))
}

export function rebind(p,run,key,command,reason,agents,again=false){
  const v=run.verification
  const index=/^G[1-9]\d*$/.test(key)?Number(key.slice(1))-1:-1
  if(!v?.attempts[index])throw Error('Unknown gate')
  const state=checks(p,run,agents).gates[index]
  if(state.status==='PASS' || v.passed?.includes(key))throw Error(key+' already passed on this candidate')
  if(!again && state.status!=='PENDING')throw Error('Gate already reserved. Use retry for a failed launch.')
  if(command!==undefined){
    if(run.candidate?.merging)checkSources(run,key,sourceFiles(run.root,literal(command,run.root,run.root)))
    const replacement=validateGate(command,run.root,key)
    registerGate(run,command,replacement,index)
  }
  // Keep reservations and prior successful checks on this exact frozen candidate.
  // A new footer is still required from the tester for the complete list.
  retainPassed(p,run,agents)
  if(again)retry(p,run,key,reason)
  else{
    v.checkId=randomBytes(6).toString('hex')
    run.notes.push(key+' rebound: '+reason)
  }
}

// Native task logs can expire when a session closes. Preserve only gates
// already signed by the tester on this unchanged candidate.
export function retainPassed(p,run,agents){
  const v=run.verification
  const prior=checks(p,run,agents)
  const passed=prior?.gates.filter(g=>g.status==='PASS').map(g=>g.id)
  if(passed?.length)v.passed=[...new Set([...(v.passed??[]),...passed])]
  return prior
}

// Preserve gate reservations and earlier evidence, never a stale tester verdict.
export function recheck(p,run,agents){
  const v=run.verification
  if(!v)return
  const prior=retainPassed(p,run,agents)
  if(prior){
    if(prior.tester || !v.previousVerdict)
      v.previousVerdict={id:prior.checkId,rows:prior.rows,gates:prior.gates,scope:prior.scope,handoff:prior.handoff,live:prior.live}
  }
  v.checkId=randomBytes(6).toString('hex')
}

export function newCheck(run){
  const stamp=randomBytes(6).toString('hex')
  return {checkId:stamp,batch:stamp,attempts:run.work?.gates.map(()=>1)??[]}
}

export {reservation}

// This is a launch reservation only. It cannot establish permission, execution or success.
export function reserve(p,run,index,event){
  const key='G'+(index+1)
  if(existsSync(reservation(p,run,index)))return key+' is already reserved. Read its result. For a failed or denied launch give the coordinator the changed prerequisite for retry.'
  const missing=missingInputs(run,key)?.[key]
  if(missing)return key+' missing prerequisite files: '+missing.map(paths=>paths.join(' or ')).join(', ')+'. Build or obtain the required inputs first. No launch was reserved.'
  const gate=reservation(p,run,index)
  const background=captured(run,index)
  const stamp=background?launchKey(event):''
  if(background && (event?.tool_input?.run_in_background!==true || !stamp))
    return key+' needs native task output. Use Bash with run_in_background=true on the registered command. Wait for completion and read the saved output.'
  try{
    if(stamp && run.coordinated)return claim(run,index,stamp,gate)
    writeFileSync(gate,stamp,{flag:'wx',mode:0o600})
  }catch(error){
    if(error.code==='EEXIST')return 'G'+(index+1)+' is already reserved. Read its result. For a failed or denied launch give the coordinator the changed prerequisite for retry.'
    throw error
  }
}

// Results recorded while a foreign file was in the checkout prove nothing about
// this candidate. Every started command runs again and the tester signs again.
export function restartGates(p,run){
  const v=run.verification
  if(!v?.final)return []
  const started=v.attempts.map((_,i)=>i).filter(i=>existsSync(reservation(p,run,i)))
  for(const i of started)v.attempts[i]++
  delete v.passed
  delete v.previousVerdict
  v.checkId=randomBytes(6).toString('hex')
  return started.map(i=>'G'+(i+1))
}

export function retry(p,run,key,reason){
  const v=run.verification
  const index=/^G[1-9]\d*$/.test(key)?Number(key.slice(1))-1:-1
  if(!v.final || !v.attempts[index] || !existsSync(reservation(p,run,index)))throw Error('Expected a reserved final gate')
  v.attempts[index]++
  v.checkId=randomBytes(6).toString('hex')
  run.notes.push(key+' retry: '+reason)
}

// Only the tester stop hook contributes status. Discard prose and unrecognized data.
// The per-assignment nonce changes even when the Git token stays the same.
export function readVerdict(p,run,message){
  const v=run.verification
  if(typeof message!=='string' || !v?.checkId || !['review','ci-verified','deployment-pending'].includes(run.phase))return
  const [tag,id,...rows]=message?.trim().split(/\r?\n/).at(-1).trim().split(/\s+/)??[]
  const keys=[...run.criteria.map((_,i)=>'R'+(i+1)),...v.attempts.map((_,i)=>'G'+(i+1))]
  if(run.workflowVersion>=5)keys.push('SCOPE')
  if(tag!=='DELIVERY'||id!==v.checkId||keys.length!==rows.length)return
  const statuses={}
  const live=new Set(run.workflowVersion>=7?liveKeys(run):[])
  for(const [i,key] of keys.entries()){
    const [label,value,...extra]=rows[i].split('=')
    const deferred=run.workflowVersion>=5 && run.deferrals?.[key]?.status==='approved'
    if(key!==label || extra.length)return
    // A deployment dependency can outlive local checks or a green PR build.
    // Preserve the independent result without marking any pending row as PASS.
    const pending=(value==='LIVE' && live.has(key)) ||
      (run.ci && !run.ci.deploymentOnly && run.phase==='review' && v.final && key.startsWith('R') && pendingStates.includes(value))
    if(deferred ? value!=='DEFERRED' : !pending && !['PASS','PARTIAL','FAIL','BLOCKED','SKIP'].includes(value))return
    const gate=i-run.criteria.length
    if(key.startsWith('G') && value==='PASS' && (!existsSync(reservation(p,run,gate)) ||
      (captured(run,gate) && !v.passed?.includes(key) && !hasOutput(reservation(p,run,gate))))){
      if(!(run.workflowVersion>=5))return
      statuses[key]='MISSING'
      continue
    }
    statuses[key]=value
  }
  const proof=observation(message,statuses)
  for(const {type,key} of run.dependencies??[]){
    if(type==='required' && statuses[key]==='PASS' && !proof.live?.[key])statuses[key]='LIVE'
  }
  return {checkId:id,statuses,...proof}
}

export function checks(p,run,agents){
  const v=run.verification
  if(!v?.checkId)return
  const evidence=[...agents].reverse().find(a=>a.role==='tester'&&a.checkId===v.checkId)
  const statuses=evidence?.verdict?.statuses??{}
  const output={}
  const gates=v.attempts.map((attempt,i)=>{
    if(captured(run,i))output['G'+(i+1)]=outputFor(reservation(p,run,i))
    const id='G'+(i+1)
    const reserved=existsSync(reservation(p,run,i))
    return {id,attempts:attempt-1+Number(reserved),status:reserved?statuses[id]??'RESERVED':'PENDING'}
  })
  const rows=run.criteria.map((_,i)=>({id:'R'+(i+1),status:statuses['R'+(i+1)]??'MISSING'}))
  const sources=sourceStatus(p,run,evidence?.agent)
  const scope=run.workflowVersion>=5?{id:'SCOPE',status:statuses.SCOPE??'MISSING'}:undefined
  if(sources.required.length && scope?.status==='PASS' &&
    (sources.missing.length || evidence.verdict.sourceSession!==run.session))scope.status='MISSING'
  const list=[...rows,...gates,...(scope?[scope]:[])]
  const footer=['DELIVERY',v.checkId,...list.map(row=>row.id+'='+(run.deferrals?.[row.id]?.status==='approved'?'DEFERRED':'?'))].join(' ')
  const liveRequired=liveKeys(run)
  return {checkId:v.checkId,tester:evidence?.agent,rows,gates,scope,footer,
    sources:sources.required.length?sources:undefined,output:Object.keys(output).length?output:undefined,missingInputs:missingInputs(run),
    liveRequired:liveRequired.length?liveRequired:undefined,live:evidence?.verdict?.live,handoff:evidence?.verdict?.handoff,
    retained:v.passed?.length?v.passed:undefined,previousVerdict:v.previousVerdict}
}

export function requireTester(p,run,agents,publish=false){
  const result=checks(p,run,agents)
  if(!result)throw Error('Missing tester assignment. Freeze again.')
  if(result.gates.length&&!run.verification.final)throw Error('Obtain reviewer approval and run final before full checks')
  const open=[...result.rows,...result.gates,...(result.scope?[result.scope]:[])].filter(row=>
    !(publish && run.ci && row.id.startsWith('R') && pendingStates.includes(row.status)) &&
    row.status!==(run.deferrals?.[row.id]?.status==='approved'?'DEFERRED':'PASS'))
  if(result.sources?.missing.length)
    throw Error('Independent tester must Read the original ticket for '+result.sources.missing.join(', ')+'. Register the sanitized source with source, share checks.sources.paths, then request a fresh footer. Keep passed gates.')
  if(open.length)throw Error('Independent tester evidence required for '+result.checkId+': '+open.map(r=>r.id+'='+r.status).join(' ')+'. Send missing checks to the tester. Never upgrade partial results.')
}

// Return validated commands only on the call that supplied them. Checkpoint
// storage and follow-up prompts keep IDs, never the raw shell text.
// Exact equivalents only. No inferred directories and no shell rewriting by hooks.
export function launchCommand(root,command){
  if(!literal(command,root,root))return
  const quote=value=>"'"+value+"'"
  const dir=/^(cd\s+|npm\s+--prefix(?:=|\s+))('([^']+)'|"([^"]+)"|[^\s'"]+)(.*)$/.exec(command)
  const candidate=dir?dir[1].replace(/=$/,' ')+quote(resolve(root,dir[3]??dir[4]??dir[2]))+dir[5]:'cd '+quote(root)+' && '+command
  if(literal(candidate,root,root) && gateId(candidate,root)===gateId(command,root) &&
     gateId(candidate,root,resolve(root,'nested'))===gateId(command,root))return candidate
}
// Resolve only the commands supplied for this assignment. Never store raw
// commands in the checkpoint or grant permission to launch a gate here.
export function suppliedGates(run,commands){
  const provided=[]
  for(const cmd of commands){
    const i=run.work.gates.indexOf(gateId(cmd,run.root))
    if(i<0)throw Error('Supply each registered gate with its original command.')
    if(!provided[i] && !/[\r\n\x60]|(?:token|secret|password|authorization|api[_-]?key)\s*[:= ]/i.test(cmd))
      provided[i]=cmd
  }
  return provided
}
export function developerExclusions(run,commands){
  if(!run.work?.gates.length)return
  const provided=suppliedGates(run,commands)
  return 'Independent tester only. Do not run these commands or their equivalents. Use focused checks. '+
    JSON.stringify(run.work.gates.map((_,i)=>'G'+(i+1)+': '+(provided[i]??'registered gate, obtain the original exclusion before testing')))
}
export function testerPlan(run,current,commands=[]){
  if(!current || !run.verification?.final || run.phase!=='review' || run.verification.hold)return
  const pending=[],keep=[]
  for(const [i,g] of current.gates.entries()){
    if(g.status!=='PENDING' || current.retained?.includes(g.id)){keep.push(g.id);continue}
    const command=commands[i]
    const same=command && gateId(command,run.root)===run.work.gates[i]
    pending.push({id:g.id,command:same?command:undefined,launch:same?launchCommand(run.root,command):undefined,run_in_background:!!captured(run,i)})
  }
  const indexes=pending.filter(g=>g.run_in_background).map(g=>Number(g.id.slice(1))-1)
  const plan=schedule(run,indexes)
  return {candidate:run.candidate.token,checkId:current.checkId,cwd:run.root,pending,keep,
    schedule:plan && {...plan,preview:true,command:scheduleCommand(run,indexes)}}
}
