// Sample names, ancestry, state and CPU counters, never argv or environment.
// A job must own its output file, or a foreground shell in the current session.
// Failure to inspect a process is not evidence that it is stuck.
import {execFileSync} from 'node:child_process'
import {basename,join} from 'node:path'
import {lstatSync,readFileSync,statSync} from 'node:fs'
import {sessionDir} from '../hooks/shell.mjs'

function seconds(value){
  let [clock,days]=value.split('-').reverse()
  return Number(days??0)*86400+clock.split(':').reduce((n,t)=>60*n+Number(t),0)
}

export function processes(text){
  const rows=new Map()
  for(const line of text.split('\n')){
    const m=/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.:]+)\s+([\d:-]+)\s+(.+)$/.exec(line)
    if(!m)continue
    const [,pid,parent,state,time,age,name]=m
    const cpu=seconds(time),elapsed=seconds(age)
    if(!Number.isFinite(cpu+elapsed)||state.startsWith('Z'))continue
    rows.set(pid,{pid,parent,cpu,elapsed,active:state.startsWith('R'),git:/^git(?:\.exe)?$/.test(basename(name.trim()))})
  }
  return rows
}

function inspect(path,args){
  return execFileSync(path,args,{encoding:'utf8',timeout:4500,maxBuffer:4*1024*1024,stdio:['ignore','pipe','ignore']})
}

function shells(rows,session){
  const file=join(sessionDir(session),'shells')
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.size>1024*1024)return []
  const recorded=new Set(readFileSync(file,'utf8').trim().split('\n'))
  return [...rows.values()].filter(p=>recorded.has(p.pid))
}

function owners(rows,path,session){
  const candidates=shells(rows,session).map(p=>p.pid)
  if(!candidates.length)return new Set()
  if(process.platform==='darwin'){
    // Only the writers of this exact native output file. Claude may have its
    // own read handle. Never select Claude itself as an ancestor of all jobs.
    const open=inspect('/usr/sbin/lsof',['-nP','-a','-p',candidates.join(','),'-d','1,2','-Fpfa','--',path])
    const ids=new Set()
    let pid,stdout
    for(const line of open.split('\n')){
      if(line.startsWith('p')){pid=line.slice(1);stdout=false}
      if(line.startsWith('f'))stdout=/^f[12]$/.test(line)
      if(stdout && /^a[uw]$/.test(line))ids.add(pid)
    }
    return ids
  }
  const file=lstatSync(path),ids=new Set()
  if(process.platform==='linux' && file.isFile())for(const pid of candidates){
    for(const fd of [1,2])try{
      const out=statSync('/proc/'+pid+'/fd/'+fd)
      if(file.ino===out.ino && file.dev===out.dev){ids.add(pid);break}
    }catch{ /* exited or inaccessible */ }
  }
  return ids
}

function foreground(rows,session,age){
  const ids=shells(rows,session).filter(p=>Math.abs(p.elapsed-age)<=4)
  // Concurrent shells with unknown output ownership cannot be disambiguated.
  return new Set(ids.length===1?[ids[0].pid]:[])
}

export function tree(rows,roots){
  const selected=new Set([...roots].filter(pid=>rows.has(pid)))
  if(!selected.size)return
  const children=new Map()
  for(const p of rows.values()){
    if(!children.has(p.parent))children.set(p.parent,[])
    children.get(p.parent).push(p.pid)
  }
  for(const pid of selected)for(const id of children.get(pid)??[])selected.add(id)
  const members=[...selected].sort().map(pid=>rows.get(pid))
  return {members:members.map(p=>p.pid).join(','),active:members.some(p=>p.active),
    cpu:members.reduce((n,p)=>n+p.cpu,0),git:members.filter(p=>p.git)}
}

export function sample({path,session,age}){
  try{
    if(!process.getuid || !['linux','darwin'].includes(process.platform))return
    const rows=processes(inspect('/bin/ps',['-ww','-U',String(process.getuid()),'-o','pid=,ppid=,state=,time=,etime=,comm=']))
    return tree(rows,path?owners(rows,path,session):foreground(rows,session,age))
  }catch{ /* Deferred hosts or inaccessible process trees stay unverified. */ }
}
