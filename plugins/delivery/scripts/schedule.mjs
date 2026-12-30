// A per-user CPU budget for coordinated local suites. Never share gate results,
// test commands, permissions or checkout state across sessions.
import os,{homedir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,opendirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {reservation} from './gate-output.mjs'
import {hash,load,project} from './store.mjs'
import {taskState,validTask} from './native-task.mjs'

const dir=join(homedir(),'.claude','delivery-v1','test-slots')
const n=Number(process.env.DELIVERY_TEST_SLOTS)
const capacity=Number.isInteger(n)&&n>0&&n<=64?n:Math.max(1,Math.min(8,(os.availableParallelism?.()??os.cpus().length)-2))
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)
export function weight(command){
  const match=/(?:^|\s)(?:--(?:test-concurrency|maxWorkers|max-workers|workers|parallel)|-n)(?:=|\s+)([1-9]\d*)(?=\s|$)/i.exec(command)
  if(match)return Math.min(64,Number(match[1]))
  if(/(?:^|\s)(?:--runInBand|--no-file-parallelism|--workers=1|run\s+check)\b/.test(command))return 1
  // Uncapped parallel runners can already occupy most cores by themselves.
  return /(?:^|\s)(?:node\s+--test|vitest|jest|go\s+test|cargo\s+test)(?:\s|$)/.test(command)?capacity:2
}
// Default node --test launches file workers. Count a superset of possible
// test files, including ignored and untracked ones, without reading contents.
// Never traverse links or attempt an unbounded walk from a permission hook.
function nodeSlots(root){
  let entries=0,count=0,dirs=0
  const pending=[[root,false]],until=Date.now()+30
  try{
    while(pending.length){
      const [path,inside]=pending.pop()
      if(++dirs>48 || Date.now()>until || !lstatSync(path).isDirectory())return capacity
      const dir=opendirSync(path)
      try{
        for(let item;(item=dir.readSync());){
          if(++entries>512 || Date.now()>until || item.isSymbolicLink())return capacity
          const name=item.name
          if(item.isDirectory()){
            if(name==='node_modules'||name==='.git')continue
            pending.push([join(path,name),inside||/^tests?$/i.test(name)])
          }else if(!item.isFile())return capacity
          else if((inside || /test/i.test(name)) && ++count>=capacity)return capacity
        }
      }finally{dir.closeSync()}
    }
  }catch{return capacity}
  return count||capacity
}
function slots(run,index){
  if(run.work.nodeDiscovery===index && run.candidate?.token && run.candidate.token!=='manual' && !process.env.NODE_OPTIONS)
    return nodeSlots(run.root)
  const count=run.work.slots?.[index]
  return Math.min(capacity,Number.isInteger(count)&&count>0?count:2)
}
function locked(fn){
  mkdirSync(dir,{recursive:true,mode:0o700})
  if(!lstatSync(dir).isDirectory())throw Error('Unsafe schedule directory')
  const lock=join(dir,'.lock'),key=randomUUID(),until=Date.now()+600
  for(;;){
    try{writeFileSync(lock,key,{flag:'wx',mode:0o600});break}
    catch(e){
      if(e.code!=='EEXIST'||Date.now()>until)throw e
      try{
        const stat=lstatSync(lock)
        if(stat.isFile()&&Date.now()-stat.mtimeMs>15000)unlinkSync(lock)
      }catch(e){if(e.code!=='ENOENT')throw e}
      sleep(12)
    }
  }
  try{return fn()}finally{if(readFileSync(lock,'utf8')===key)unlinkSync(lock)}
}
// A scheduler hold is short lived and carries no test verdict. The filename
// binds it to one exact attempt. Older schedulers also count its weight.
const holdMs=30000
function holdFile(run,index){
  const {batch,attempts}=run.verification
  return fileFor(run,['hold',run.session,run.candidate.token,batch,index,run.work.gates[index],attempts[index]])
}
function available(clean,holds){
  let free=capacity
  if(!existsSync(dir))return free
  if(!lstatSync(dir).isDirectory())throw Error('Unsafe schedule directory')
  for(const name of readdirSync(dir)){
    if(!/^[a-f0-9]{64}$/.test(name))continue
    const file=join(dir,name)
    try{
      const stat=lstatSync(file)
      if(!stat.isFile())continue
      const item=JSON.parse(readFileSync(file,'utf8'))
      const state=taskState(item)
      // A lost launch and an orphaned native job have different timeouts.
      const age=Date.now()-Math.max(stat.mtimeMs,state.mtime??0)
      if(state.status==='ended'||age>(item.hold?holdMs:item.taskId?7200000:120000)){
        if(clean)unlinkSync(file)
      }else{
        const weight=Number.isInteger(item.weight)&&item.weight>0?item.weight:capacity
        free-=weight
        if(item.hold===true&&!item.taskId)holds.set(file,weight)
      }
    }catch(e){if(e.code!=='ENOENT')throw e}
  }
  return Math.max(0,free)
}
export function scheduleCommand(run,indexes){
  if(!run.coordinated||!indexes.length)return
  const path=fileURLToPath(import.meta.url)
  if(/["$\x60\\\r\n]/.test(path)||!/^\w[\w-]*$/.test(run.session))return
  return 'node '+JSON.stringify(path)+' '+run.id+' '+run.session+' '+indexes.map(i=>'G'+(i+1)).join(' ')+' --wait'
}
// Reports are previews. Only the explicit tester command calls planBatch
// with acquire=true, under the same lock as launch and settlement.
export function schedule(run,indexes){
  if(!run.coordinated||!indexes.length)return
  return planBatch(run,indexes,false,costs(run,indexes))
}
// Do any checkout work outside the shared pool lock.
function costs(run,indexes){
  return new Map(indexes.map(i=>[i,slots(run,i)]))
}
function planBatch(run,indexes,acquire,weights){
  if(!indexes.length)return
  const holds=new Map(),batch=[],waiting=[]
  const free=available(acquire,holds)
  let remaining=free
  for(const i of indexes){
    const cost=weights.get(i),file=holdFile(run,i),held=holds.get(file)??0
    if(cost>remaining+held){
      // An expanded suite cannot use its smaller hold to oversubscribe.
      if(held && acquire){unlinkSync(file);remaining+=held}
      waiting.push('G'+(i+1))
      continue
    }
    remaining-=cost-held
    if(acquire)write(file,{weight:cost,hold:true})
    batch.push('G'+(i+1))
  }
  const needed=waiting.length?Object.fromEntries(waiting.map(id=>[id,weights.get(Number(id.slice(1))-1)])):undefined
  return {capacity,free,batch,waiting,ready:waiting.length===0,needed}
}
function fileFor(run,key){return join(dir,hash(JSON.stringify([run.root,run.id,key])))}
function write(file,item){
  const tmp=file+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(item),{flag:'wx',mode:0o600})
  renameSync(tmp,file)
}
// One bounded wait per pending gate. A marker is private to the checkpoint
// and the exact session, candidate, batch, command and attempt. It takes
// neither a slot nor a gate receipt. A killed scheduler expires on its own.
const waitMs=90000
function waitFile(run,index,gate){
  return join(dirname(gate),run.id+'.wait-'+hash(holdFile(run,index)+':'+run.verification.checkId))
}
function waiter(file){
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if(!stat)return
  if(!stat.isFile()||stat.size>128)throw Error('Unsafe scheduler wait marker')
  if(Date.now()-stat.mtimeMs>=waitMs){unlinkSync(file);return}
  return JSON.parse(readFileSync(file,'utf8')).owner
}
const inProgress='The tester is already waiting. Await the original completion notification. No polling or additional waits.'
export function claim(run,index,key,gate){
  const cost=slots(run,index)
  return locked(()=>{
    if(waiter(waitFile(run,index,gate)))return inProgress
    const file=fileFor(run,key),hold=holdFile(run,index)
    const holds=new Map(),free=available(true,holds)
    if(free+(holds.get(hold)??0)<cost||existsSync(file))
      return 'Test capacity busy. No attempt spent. Wait with schedule.mjs for G'+(index+1)+' and launch only pending gates in batch.'
    // Publish the real gate receipt before releasing the pool lock so a
    // concurrent scheduler cannot reserve the same pending attempt again.
    if(holds.has(hold))unlinkSync(hold)
    write(file,{weight:cost})
    try{writeFileSync(gate,key,{flag:'wx',mode:0o600})}
    catch(error){unlinkSync(file);throw error}
  })
}
export function settle(run,key,output){
  if(!run.coordinated||!key)return
  locked(()=>{
    const file=fileFor(run,key)
    if(!existsSync(file)||!lstatSync(file).isFile())return
    const item=JSON.parse(readFileSync(file,'utf8'))
    if(item.taskId)return
    if(!output)unlinkSync(file)
    else if(validTask(output.taskId,output.path))write(file,{...item,taskId:output.taskId,path:output.path})
  })
}
function request(p,id,session,indexes,wait){
  const until=Date.now()+(wait?waitMs:0),owner=randomUUID(),owned=[]
  let original
  try{
    for(;;){
      const run=load(p,id)
      if(!indexes.length||!['build-feature','fix-bug'].includes(run.kind)||run.session!==session||run.phase!=='review'||!run.coordinated||
        !run.verification?.final||run.verification.hold||!run.suiteCapture||indexes.some(i=>i<0||!run.work.gates[i]))
        throw Error('Supply the active session and registered final suite IDs.')
      const files=new Map(indexes.map(i=>[i,waitFile(run,i,reservation(p,run,i))]))
      if(original && indexes.some(i=>files.get(i)!==original.get(i)))
        return {ready:false,batch:[],stale:true,next:'The assignment changed. Return for the current tester plan.'}
      original=files
      const weights=costs(run,indexes)
      const plan=locked(()=>{
        const pending=indexes.filter(i=>run.work.capture?.[i]&&!run.verification.passed?.includes('G'+(i+1))&&!existsSync(reservation(p,run,i)))
        if(!pending.length)return {ready:true,batch:[],waiting:[]}
        const markers=pending.map(i=>files.get(i))
        if(markers.some(file=>{
          const other=waiter(file)
          return other && other!==owner
        }))return {ready:false,batch:[],waiting:pending.map(i=>'G'+(i+1)),waitInProgress:true,next:inProgress}
        const batch=planBatch(run,pending,true,weights)
        if(!wait || batch.batch.length || batch.ready)return batch
        if(Date.now()>=until)return {...batch,next:'Capacity still busy. Report free and needed slots. Keep pending gates and the same tester. Do not loop or retry a gate.'}
        if(!owned.length)for(const file of markers){
          write(file,{owner})
          owned.push(file)
        }
      })
      if(plan)return plan
      sleep(Math.min(1200,until-Date.now()))
    }
  }finally{
    if(owned.length)locked(()=>{
      for(const file of owned)if(waiter(file)===owner)unlinkSync(file)
    })
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [id,session,...args]=process.argv.slice(2),p=project(process.cwd())
    const wait=args.at(-1)==='--wait'
    if(wait)args.pop()
    const indexes=[...new Set(args)].map(key=>/^G[1-9]\d*$/.test(key)?Number(key.slice(1))-1:-1)
    console.log(JSON.stringify(request(p,id,session,indexes,wait)))
  }catch(error){console.error(error.message);process.exitCode=1}
}
