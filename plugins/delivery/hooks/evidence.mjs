// Allow only individual literal reads of the linked PR and its recorded builds.
// No execution, expansion, generic API access, scripts, pipes or output files.
import {githubCLI} from '../scripts/github.mjs'
import {fileURLToPath} from 'node:url'
import {realpathSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import {git} from '../scripts/store.mjs'
import {verifiedResults} from '../scripts/published.mjs'

function words(command){
  if(command.length>4096 || /[\x00-\x1f\x7f$\x60;|<>()!]/.test(command))return []
  const input=command.trim()
  const token=/(?:'([^'\\]*)'|"((?:[^"\\]|\\")*)"|(HEAD\^|[a-zA-Z0-9_%./:=,-]+))(?: +|$)/y
  const args=[]
  while(token.lastIndex<input.length){
    const m=token.exec(input)
    if(!m)return []
    args.push(m[1]??m[2]?.replace(/\\"/g,'"')??m[3])
  }
  return args
}

function gitRead(args,head,root,final=false){
  let located=false
  while(args.length){
    if(args[0]==='-C'&&!located){
      const path=args[1]
      if(!root || !isAbsolute(path) || realpathSync(path)!==realpathSync(root))return false
      located=true
      args.splice(0,2)
    }else if(['--no-optional-locks','--no-pager'].includes(args[0]))args.shift()
    else if(args[0]==='-c' && args[1]==='core.fsmonitor=false')args.splice(0,2)
    else break
  }
  const op=args.shift()
  if(final && op==='status')args=args.filter(s=>!['--untracked-files=all','--untracked-files=no','-uall'].includes(s))
  if(final && op==='diff'){
    const separator=args.indexOf('--')
    if(separator>=0){
      const paths=args.splice(separator).slice(1)
      if(!paths.length || paths.length>32 ||
        paths.some(path=>!/^[\w.][\w./ @+-]*$/.test(path) || path.split('/').some(s=>s==='..'||s.toLowerCase()==='.git')))return false
    }
    const rev=args.at(-1)
    if(rev==='HEAD' || (/^[a-f0-9]{7,64}$/i.test(rev) && head?.startsWith(rev)))args.pop()
    const summary=['--stat','--name-status','--name-only','--shortstat','--numstat']
    if(args.every(s=>['--cached','--staged','--no-ext-diff','--no-textconv','--no-color'].includes(s)))return true
    return args.some(s=>summary.includes(s)) && args.every(s=>summary.includes(s) ||
      ['--cached','--staged','--no-ext-diff','--no-textconv','--no-color'].includes(s))
  }
  if(final && op==='worktree')return args.length===1 && args[0]==='list'
  if(op==='status')return args.every(s=>['-s','-sb','--short','--branch','--porcelain','--porcelain=v1'].includes(s))
  if(op==='rev-parse')return ['HEAD','--verify HEAD','HEAD HEAD^'].includes(args.join(' '))
  if(op==='show'){
    if(['HEAD',head].includes(args.at(-1)))args.pop()
    const summary=v=>['--stat','--name-only','--name-status','--no-patch','-s'].includes(v) ||
      /^--stat=[1-9]\d{0,2}$/.test(v)
    return args.some(summary) && args.every(v=>summary(v) ||
      ['--oneline','--format=%H%n%P%n%s','--no-ext-diff','--no-textconv'].includes(v))
  }
  return false
}

// The scheduler may hold capacity. It cannot launch a test, reserve a gate
// attempt or change the post-publication CI allowlist.
export function capacityRead(run,command){
  const [node,file,id,session,...keys]=words(command)
  if(node!=='node'||file!==fileURLToPath(new URL('../scripts/schedule.mjs',import.meta.url))||
    !run.coordinated||id!==run.id||session!==run.session)return false
  if(keys.at(-1)==='--wait')keys.pop()
  return keys.length>0 && keys.every(k=>/^G[1-9]\d*$/.test(k)&&run.work?.capture?.[Number(k.slice(1))-1])
}

// Only the installed inspection helper, with literal arguments. A quoted
// search term may legitimately contain parentheses or a wildcard filter.
export function inspectionRead(command){
  const match=/^node +(?:"([^"$\x60\\]+)"|'([^']+)'|([\w./-]+)) +(paths|search|stat|files|checkout|docs|glob)((?: +(?:[\w./:=+-]+|"[^"$\x60\\]*"|'[^']*'))*)$/.exec(command.trim())
  return !!match && !/[\x00-\x1f]/.test(command) &&
    (match[1]??match[2]??match[3])===fileURLToPath(new URL('../scripts/inspect.mjs',import.meta.url))
}

// Descriptions describe intent only. Accept a single bounded evidence read,
// never a program, script, compound command or arbitrary interpreter flags.
export function supportRead(command){
  const [tool,...args]=words(command)
  if(tool==='pwd')return !args.length
  if(['node','python','python3','dotnet','go','npm','java'].includes(tool))
    return args.length===1 && args[0]==='--version'
  if(tool==='ls' && ['-l','-la','-al'].includes(args[0]))args.shift()
  if(['head','tail'].includes(tool) && args[0]==='-n' && /^[1-9]\d?$/.test(args[1]))args.splice(0,2)
  const literal=path=>/^[\w./][\w./ @+-]*$/.test(path) && !path.split('/').includes('..')
  if(tool==='cmp' || tool==='diff'){
    if(tool==='cmp' && ['-s','-l'].includes(args[0]))args.shift()
    if(tool==='diff'){
      if(['-rq','-qr','-q','-r'].includes(args[0]))args.shift()
      while(args[0]==='-x' && /^[\w.][\w.-]*$/.test(args[1]??''))args.splice(0,2)
    }
    return args.length===2 && args.every(literal)
  }
  if(tool==='shasum' && args[0]==='-a' && args[1]==='256')args.splice(0,2)
  if(!['cat','ls','head','tail','shasum','sha256sum'].includes(tool))return false
  return args.length>=1 && args.length<=8 && args.every(literal)
}

export function finalGitRead(run,command){
  try{
    const [cli,...args]=words(command)
    return cli==='git' && gitRead(args,run.baseline?.head,run.root,true)
  }catch{return false}
}

function options(args,names){
  const flags=new Map()
  for(let i=0;i<args.length;i++){
    const key=({'--organization':'--org','-o':'--output','-R':'--repo'})[args[i]]??args[i]
    if(!names.includes(key) || flags.has(key))return
    const value=key==='--only-show-errors'?true:args[++i]
    if(!value || /^[-@]/.test(value))return
    flags.set(key,value)
  }
  return Object.fromEntries(flags)
}

// URLs from the built-in watcher or an explicit leading ID from the project watcher.
function recorded(builds,id,canonical){
  return /^[1-9]\d*$/.test(id) && builds.some(({ref})=>ref===canonical ||
    /^(?:run|build) #?([1-9]\d*)(?:\s|$)/i.exec(ref)?.[1]===id)
}

function azure(args,pr,builds){
  const path=/^https:\/\/dev\.azure\.com\/([\w-]+)\/([^/]+)\/_git\/[^/]+\/pullrequest\/([1-9]\d*)$/i.exec(pr.url)
  if(!path)return false
  const [,org,project,number]=path
  const base='https://dev.azure.com/'+org
  const projectURL=base+'/'+project
  const isBuild=id=>recorded(builds,id,projectURL+'/_build/results?buildId='+id)
  const verb=args.splice(0,args.findIndex(s=>s.startsWith('-'))).join(' ')
  const rest=verb==='rest'
  const opts=options(args,['--only-show-errors','--output','--query',...(rest?
    ['--resource','--url','--method']:['--id','--org','--project'])])
  if(!opts || !['json','tsv','table',undefined].includes(opts['--output']) ||
    (opts['--query'] && !/^[\w."' :,[\]{}-]+$/.test(opts['--query'])))return false
  if(rest){
    if(opts['--resource']!=='499b84ac-1321-427f-aa17-267ca6975798' ||
      (opts['--method']??'get').toLowerCase()!=='get')return false
    const prefix=projectURL+'/_apis/build/builds'
    const url=opts['--url']
    if(!url?.startsWith(prefix))return false
    const route=url.slice(prefix.length)
    const ids=/^\?buildIds=([\d,]+)&api-version=7\.[01]$/.exec(route)?.[1]
    if(ids)return ids.split(',').every(isBuild)
    const id=/^\/(\d+)(?:\/timeline|\/logs(?:\/\d+)?)?\?api-version=7\.[01]$/.exec(route)?.[1]
    return isBuild(id)
  }
  if(opts['--org']!==base)return false
  if(verb==='repos pr show' || verb==='repos pr policy list')return !opts['--project'] && opts['--id']===number
  return ['pipelines build show','pipelines runs show'].includes(verb) &&
    opts['--project']===decodeURIComponent(project) && isBuild(opts['--id'])
}

function github([cli,object,action,id,...args],run,builds){
  const path=/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(run.pr.url)
  if(!path)return false
  const [,owner,name,number]=path
  const repo=owner+'/'+name
  const opts=options(args,['--repo','--json'])
  if(!opts || ![repo,'github.com/'+repo].includes(opts['--repo']) ||
    (opts['--json'] && !/^[A-Za-z]\w*(?:,[A-Za-z]\w*)*$/.test(opts['--json'])))return false
  const remote=git(run.root,'remote','get-url','origin').replace(/\.git$/,'')
  if(cli!==githubCLI(remote,run.root,owner,name))return false
  if(object==='pr')return ['view','checks'].includes(action) && id===number
  return object==='run' && action==='view' && recorded(builds,id,'https://github.com/'+repo+'/actions/runs/'+id)
}

export function evidenceRead(run,command){
  try{
    const [cli,...args]=words(command)
    const {pr,ci}=run
    if(!verifiedResults(run))return false
    if(cli==='git')return gitRead(args,pr.head,run.root)
    if(cli==='az' && pr.host==='azure')return azure(args,pr,ci.results.builds)
    if((cli==='gh'||cli==='ghp'||cli==='ghw') && pr.host==='github')return github([cli,...args],run,ci.results.builds)
  }catch{ /* Missing remote, malformed refs or unsupported arguments. */ }
  return false
}
