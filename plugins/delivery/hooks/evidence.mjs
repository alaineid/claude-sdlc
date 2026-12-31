// Allow only individual literal reads of the linked PR and its recorded builds.
// No execution, expansion, generic API access, scripts, pipes or output files.
import {githubCLI} from '../scripts/github.mjs'
import {fileURLToPath} from 'node:url'
import {realpathSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import {git} from '../scripts/store.mjs'
import {verifiedResults} from '../scripts/published.mjs'

// Quoted text is literal data. Outside quotes accept only characters that no
// shell expands, plus a trailing Git ancestor such as HEAD~1 or main^.
function words(command){
  if(command.length>4096 || /[\x00-\x1f\x7f]/.test(command))return []
  const input=command.trim()
  const piece=/'([^']*)'|"((?:[^"\\$\x60]|\\[^\n])*)"|([a-zA-Z0-9_%./:=,@+-]+(?:[~^]\d*)*)|( +)/y
  const args=[]
  let word
  while(piece.lastIndex<input.length){
    const m=piece.exec(input)
    if(!m)return []
    if(m[4]){args.push(word);word=undefined;continue}
    if(m[3] && /[~^]/.test(m[3]) && (word!==undefined || !/^\w/.test(m[3])))return []
    word=(word??'')+(m[1]??m[2]?.replace(/\\(["\\$\x60])/g,'$1')??m[3])
  }
  if(word!==undefined)args.push(word)
  return args
}

// Evidence must name a fixed commit: HEAD, an ancestor or a commit ID. A branch
// can move or belong to other work. After CI only the recorded commits count.
const fixed=known=>s=>{
  const ends=s.split(/\.{2,3}/)
  return ends.length<=2 && ends.every(end=>known?/^HEAD(?:\^|~1)?$/.test(end) ||
    /^[a-f0-9]{7,64}$/.test(end) && known.some(sha=>sha?.startsWith(end)):
    /^(?:HEAD|MERGE_HEAD|[a-f0-9]{7,64})(?:[~^]\d*)*$/.test(end))
}
const inside=path=>/^[\w.][\w./ @+$()[\]-]*$/.test(path) && !path.split('/').some(s=>s==='..'||s.toLowerCase()==='.git')
// After -- a path can also be left out: ":(exclude)docs", ":!docs" or ":^docs".
const scoped=path=>inside(path.replace(/^:(?:\(exclude\)|[!^])/,''))
const summaries=['--stat','--name-status','--name-only','--shortstat','--numstat','--summary','--raw']
// Only options that select or format output. Never one that writes a file,
// starts a pager or runs an external diff, text converter or editor.
const display=s=>summaries.includes(s) || /^(?:--stat=[1-9]\d{0,2}(?:,\d{1,3})?|-U\d{1,3}|--unified=\d{1,3}|--abbrev=\d{1,2}|--(?:cached|staged|no-ext-diff|no-textconv|no-color|no-renames|ignore-all-space)|-[wbM])$/.test(s)
const header=s=>/^(?:-s|--no-patch|--oneline|--(?:format|pretty)=[\w%:;,./ |#()\[\]+-]{1,200})$/.test(s) && !/%[xG]/.test(s)

// One Git read with literal arguments. The caller has already removed -c, -C
// and pager options and checked that -C names this run's own checkout. Paths
// follow --, so a word before it can never select another branch.
function plainRead(op,args,known){
  const revision=fixed(known)
  const split=args.indexOf('--')
  const paths=split<0?[]:args.slice(split+1),rest=split<0?args:args.slice(0,split)
  if(split>=0 && !paths.length || paths.length>32 || !paths.every(scoped))return false
  const flags=rest.filter(s=>s.startsWith('-')),names=rest.filter(s=>!s.startsWith('-'))
  const all=test=>flags.every(test),targets=names.length<=2 && names.every(revision)
  if(op==='diff')return all(display) && targets
  if(op==='show')return all(s=>display(s) || header(s)) && names.length<=8 && names.every(s=>{
    const [rev,...path]=s.split(':')
    return path.length?revision(rev) && inside(path.join(':')):revision(rev)
  })
  if(op==='log')return all(s=>display(s) || header(s) || /^-\d{1,3}$/.test(s) || /^(?:--max-count=\d{1,3}|--first-parent|--no-merges|--merges)$/.test(s)) && targets
  if(op==='status')return all(s=>/^(?:-s|-sb|--short|--branch|--porcelain(?:=v[12])?|-u(?:all|no|normal)|--untracked-files=(?:all|no|normal))$/.test(s)) && names.every(inside)
  if(op==='ls-files')return all(s=>/^(?:-[ocmds]|--(?:others|cached|modified|deleted|stage|exclude-standard))$/.test(s)) && names.every(inside)
  // Prints a hash. Without -w nothing is stored, and --no-filters starts no
  // configured clean filter such as Git LFS.
  if(op==='hash-object')return flags.join()==='--no-filters' && names.length+paths.length>0 && names.length<=32 && names.every(inside)
  if(op==='rev-parse')return all(s=>/^--(?:verify|short|abbrev-ref|show-toplevel|show-prefix)$/.test(s)) && names.every(revision)
  if(op==='merge-base')return all(s=>s==='--is-ancestor') && names.length===2 && names.every(revision)
  if(op==='branch')return rest.join(' ')==='--show-current' && !paths.length
  if(op==='grep'){
    let pattern=false
    for(let i=0;i<rest.length;i++){
      if(rest[i]==='-e'){if(rest[++i]===undefined)return false;pattern=true}
      else if(/^-[ABCm]$/.test(rest[i])){if(!/^\d{1,3}$/.test(rest[++i]??''))return false}
      else if(/^(?:-[nEFGilwchIoP]+|-[ABC]\d{1,3}|--(?:untracked|cached|no-color|heading|break|count|files-with-matches))$/.test(rest[i]))continue
      else if(rest[i].startsWith('-'))return false
      else if(!pattern)pattern=true
      else if(!revision(rest[i]))return false
    }
    return pattern
  }
  return false
}

// A short commit ID can also be the name of a branch or tag, and a patch can
// start a configured external diff or text converter. Refuse both.
function plainHistory(root,op,args){
  const rest=args.includes('--')?args.slice(0,args.indexOf('--')):args
  const short=rest.filter(s=>!s.startsWith('-')).flatMap(s=>s.split(':')[0].split(/\.{2,3}/)).map(s=>s.replace(/[~^].*$/,''))
    .filter(s=>/^[a-f0-9]{7,39}$/.test(s))
  if(short.length && git(root,'for-each-ref','--count=1','--format=%(refname)',
    ...short.flatMap(s=>['refs/heads/','refs/tags/','refs/remotes/'].map(area=>area+s))).trim())return false
  const patch=rest.some(s=>/^(?:-U|--unified)/.test(s)) || op!=='log' && !rest.some(s=>summaries.includes(s) || /^(?:--stat=|-s$|--no-patch$)/.test(s))
  if(!['diff','show','log'].includes(op) || !patch || rest.includes('--no-ext-diff') && rest.includes('--no-textconv'))return true
  if(process.env.GIT_EXTERNAL_DIFF)return false
  try{return !git(root,'config','--get-regexp','^diff\\.(external|.*\\.(command|textconv))$').trim()}
  catch(error){return error.status===1}
}

function gitRead(args,head,root,final=false,known){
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
  if(!plainHistory(root,op,args))return false
  if(plainRead(op,args,known))return true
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
  const match=/^node +(?:"([^"$\x60\\]+)"|'([^']+)'|([\w./-]+)) +(paths|search|stat|files|checkout|docs|glob)((?: +(?:[\w./:=+-]+|"(?:[^"\\$\x60]|\\[^\n])*"|'[^']*'))*)$/.exec(command.trim())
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
  if(tool==='ls' && /^-[ladhtr1]{1,6}$/.test(args[0]??''))args.shift()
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
  // List or test an archive. Extraction needs other options.
  if(tool==='unzip')return /^-(?:l|v|t|Z1?)$/.test(args.shift()??'') && args.length>0 && args.length<=32 && args.every(literal)
  if(tool==='shasum' && args[0]==='-a' && args[1]==='256')args.splice(0,2)
  // Print a numbered range only. No other sed script, and never in place.
  if(tool==='sed'){
    if(args[0]!=='-n' || !/^\d{1,6}(?:,\d{1,6})?p$/.test(args[1]??''))return false
    args.splice(0,2)
  }
  if(tool==='wc' && /^-[lcw]$/.test(args[0]??''))args.shift()
  if(!['cat','ls','head','tail','sed','wc','shasum','sha256sum'].includes(tool))return false
  return args.length>=1 && args.length<=32 && args.every(literal)
}

export function finalGitRead(run,command){
  try{
    const [cli,...args]=words(command)
    const known=['ci-verified','deployment-pending'].includes(run.phase)?[run.pr?.head,run.baseline?.head]:undefined
    return cli==='git' && gitRead(args,run.baseline?.head,run.root,true,known)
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
    if(cli==='git')return gitRead(args,pr.head,run.root,false,[pr.head,run.baseline?.head])
    if(cli==='az' && pr.host==='azure')return azure(args,pr,ci.results.builds)
    if((cli==='gh'||cli==='ghp'||cli==='ghw') && pr.host==='github')return github([cli,...args],run,ci.results.builds)
  }catch{ /* Missing remote, malformed refs or unsupported arguments. */ }
  return false
}
