// Resolve the repository named by a PR, never a same-named branch on a fork.
// Read literal SSH aliases only. Do not invoke SSH, evaluate Match exec or
// follow arbitrary includes. Unsupported/ambiguous mappings fail closed.
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {git} from './store.mjs'

function sshHost(alias,config){
  if(config===undefined){
    try{config=readFileSync(join(homedir(),'.ssh','config'),'utf8')}catch{return alias}
  }
  let match=false
  for(const line of config.split(/\r?\n/)){
    const [key,...values]=line.split('#')[0].trim().toLowerCase().split(/\s+|\s*=\s*/)
    if(key==='host')match=values.includes(alias)
    if(key==='match')match=false
    if(match && key==='hostname')return values[0]
  }
  return alias
}

export function repository(value,config){
  try{
    if(typeof value!=='string'||/[\x00-\x1f\\?#]/.test(value))return
    const scp=/^(?:[\w.-]+@)?([\w.-]+):([^/].*)$/.exec(value)
    const url=new URL(scp?'ssh://'+scp[1]+'/'+scp[2]:value)
    if(!['ssh:','https:'].includes(url.protocol)||url.port)return
    let host=url.protocol==='ssh:'?sshHost(url.hostname.toLowerCase(),config):url.hostname.toLowerCase()
    const parts=url.pathname.replace(/\/$/,'').slice(1).split('/').map(decodeURIComponent)
    if(parts.some(s=>!s||s==='.'||s==='..'||/[\x00-\x1f/\\]/.test(s)))return
    if(host==='ssh.dev.azure.com' && parts.length===4 && parts[0]==='v3'){
      host='dev.azure.com'
      parts.shift()
      parts.splice(2,0,'_git')
    }
    if(host==='dev.azure.com' && (parts.length!==4 || parts[2].toLowerCase()!=='_git'))return
    if(host==='github.com' && parts.length!==2)return
    if(parts.length<2 || !/^[\w.-]+$/.test(host))return
    const path=parts.join('/').replace(/\.git$/i,'')
    return host+'/'+(['github.com','dev.azure.com'].includes(host)?path.toLowerCase():path)
  }catch{return}
}

export function azureURL(url){
  const repo=typeof url==='string' && repository(url.replace(/\/pullrequest\/[1-9]\d*$/i,''))
  return !!repo && /^(?:dev\.azure\.com|[\w-]+\.visualstudio\.com)\//.test(repo)
}

// Identify the destination without contacting any host. An existing PR takes
// precedence over Git defaults, which can point at a mirror or fork.
export function onAzure(root,run={},selected=run.prRemote){
  const linked=run.pr??run.ci?.previousPR
  if(linked)return linked.host==='azure' || azureURL(linked.url)
  const names=git(root,'remote').split('\n').filter(Boolean)
  const branch=run.candidate?.branch
  const configured=key=>{
    try{return git(root,'config','--get',key)}catch{return undefined}
  }
  const preferred=selected??(branch && configured('branch.'+branch+'.pushRemote'))??
    configured('remote.pushDefault')??(branch && configured('branch.'+branch+'.remote'))
  if(selected!==undefined && (!names.includes(selected)||!/^[\w][\w./-]*$/.test(selected)))
    throw Error('Use --pr-remote=<name> with the verified PR destination from git remote.')
  const remote=names.includes(preferred)?preferred:names.includes('origin')?'origin':undefined
  const targets=(remote?[remote]:names).flatMap(name=>
    git(root,'remote','get-url','--push','--all','--',name).split('\n').map(azureURL))
  if(targets.includes(true)&&targets.includes(false))
    throw Error('Ambiguous Azure PR destination. Specify a single verified --pr-remote=<name> before publishing.')
  return targets.includes(true)
}

export function prRemote(root,url,pinned,read=(...args)=>git(root,...args)){
  if(!/^https:\/\//i.test(url))return
  const source=url.replace(/\/(?:pull|pullrequest|-\/merge_requests)\/[1-9]\d*$/i,'')
  const expected=repository(source)
  if(!expected || source===url)return
  const matches=read('remote').split('\n').filter(name=>{
    if(!/^[\w][\w.-]*$/.test(name)||pinned && name!==pinned)return false
    const addresses=read('remote','get-url','--all',name).split('\n')
    return addresses.length===1 && repository(addresses[0])===expected
  })
  if(matches.length===1)return matches[0]
}
