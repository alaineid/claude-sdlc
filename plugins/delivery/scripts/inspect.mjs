// Bounded local inspection. Never run user shell text or load repository code.
import {execFileSync} from 'node:child_process'
import {closeSync,constants,fstatSync,openSync,readSync,realpathSync,statSync} from 'node:fs'
import {isAbsolute,relative,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {nativeFilter} from '../hooks/globs.mjs'
import {project} from './store.mjs'

const committedPaths='Use the verified diff for changed paths. Skip git ls-tree. For other paths at a commit, use inspect.mjs files <full-sha> only when needed. Search checkout-relative paths only. For Delivery guides use inspect.mjs docs <literal>.'
export const checkoutAdvice='Use one command per Bash call. For authorized local status, branch, head and upstream use node '+JSON.stringify(fileURLToPath(import.meta.url))+' checkout once. Use separate host reads for PR revisions. Avoid branch listings, redundant -C, --git-dir and chains. Run timing separately. '+committedPaths
export const readAdvice='Read known paths directly. One command per call. Use git -c core.fsmonitor=false in the same checkout without -C. Prefer the diff. Skip ls-tree. Quote filters. From root use node '+JSON.stringify(fileURLToPath(import.meta.url))+' with paths <relative...>, search <dir> <text> "*.ts", stat <relative...>, files <full-sha> or docs <literal>.'

function safe(root,file){
  if(!file || file.length>512 || isAbsolute(file) || /^-|[\x00-\x1f\\]/.test(file) ||
    file.split('/').some(p=>p==='..'||p.toLowerCase()==='.git'))throw Error('Use a literal path inside the checkout.')
  try{
    const actual=realpathSync(resolve(root,file))
    if(relative(root,actual).split('/').some(p=>p==='..'||p.toLowerCase()==='.git'))return false
    const stat=statSync(actual)
    return stat.isDirectory() || stat.isFile()
  }catch{return false}
}

// Only local state, never remote proof. One fixed Git read. No optional
// locks, lazy fetches, checkout changes, shell, user options or remote URLs.
export function checkout(root){
  let raw
  try{
    raw=execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','status',
      '--porcelain=v2','--branch','--no-renames','-z','--untracked-files=normal'],
      {cwd:root,encoding:'utf8',timeout:5000,maxBuffer:2097152,stdio:['ignore','pipe','ignore'],
        env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}})
  }catch{throw Error('Local status unavailable. Report the gap. Do not assume a clean checkout.')}
  const fields=new Map(),changes=[]
  let dirty=false,truncated=false
  for(const line of raw.split('\0')){
    if(!line)continue
    const match=/^# branch\.(oid|head|upstream|ab) (.+)$/.exec(line)
    if(match){fields.set(match[1],match[2]);continue}
    if(line.startsWith('# '))continue
    dirty=true
    const path=line.split(' ').slice(line.startsWith('? ')?1:line.startsWith('u ')?10:8).join(' ')
    if(!path || changes.length>=40 || path.length>512){truncated=true;continue}
    changes.push({status:line.startsWith('? ')?'?':line.slice(2,4),path})
  }
  const branch=fields.get('head'),head=fields.get('oid')
  if(!branch||!head)throw Error('Cannot establish the current Git revision.')
  return {root,branch:branch==='(detached)'?null:branch,head:head==='(initial)'?null:head,
    upstream:fields.get('upstream')??null,aheadBehind:fields.get('ab'),dirty,changes,truncated}
}

// Compare a fixed commit with the repository's empty tree. No checkout,
// index, remote lookup, filters or replacement refs supply file names.
function files(root,args){
  const input=[...args]
  const commit=input.shift()?.toLowerCase()
  const option=input.at(-1)?.match(/^--offset=(0|[1-9]\d{0,7})$/)
  if(option)input.pop()
  const offset=Number(option?.[1]??0)
  const prefix=input[0]
  if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || input.length>1 ||
     (prefix!==undefined && (prefix.length>512 || /^-|[:\\\x00-\x1f]/.test(prefix) ||
       prefix.split('/').some(s=>!s || ['.','..','.git'].includes(s.toLowerCase())))))
    throw Error('Use files <full-sha> [literal checkout-relative directory] [--offset=N].')
  const deadline=performance.now()+5000
  const read=(...argv)=>{
    const timeout=Math.ceil(deadline-performance.now())
    if(timeout<=0)throw Error('Timed out')
    return execFileSync('git',['--no-optional-locks','--no-replace-objects','--literal-pathspecs',
      '-c','core.fsmonitor=false',...argv],{cwd:root,timeout,maxBuffer:4194304,input:Buffer.alloc(0),
      env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'},stdio:['pipe','pipe','pipe']})
  }
  try{
    // No -w. Let Git choose the object format, including SHA-256 repositories.
    const empty=read('hash-object','-t','tree','--stdin').toString().trim()
    if(empty.length!==commit.length || read('cat-file','-t',commit).toString().trim()!=='commit')
      throw Error('Missing exact commit')
    const raw=read('diff','--no-ext-diff','--no-textconv','--no-renames','--no-relative',
      '--ignore-submodules=none','--name-only','-z',empty,commit,'--',...input)
    const names=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw).split('\0').filter(Boolean)
    const paths=names.slice(offset,offset+40)
    const next=offset+paths.length
    return {status:'available',commit,prefix,total:names.length,paths,truncated:next<names.length,
      nextOffset:next<names.length?next:undefined}
  }catch{
    return {status:'unavailable',commit,prefix,
      next:'Cannot verify a bounded local inventory. Use a narrower directory or authorized host reads at this commit. Report missing coverage.'}
  }
}

// Only shipped Markdown can be searched outside the checkout. Ignore caller
// paths, environment overrides and links, including linked parent directories.
const pluginRoot=resolve(fileURLToPath(new URL('../',import.meta.url)))
const guides=[
  'README.md','workflow.md','publication.md','tracking.md','lifecycle.md','ci.md','ci-watch.md',
  ...['build-feature','fix-bug','review-pr'].map(name=>'skills/'+name+'/SKILL.md'),
  ...['README','debugging','design','pr','review','verification'].map(name=>'superpowers/'+name+'.md'),
  ...['analyst','architect','compatibility-reviewer','correctness-reviewer','data-reviewer','developer',
    'diagnostician','performance-reviewer','pr-assistant','reviewer','security-reviewer','tester','ui-reviewer']
    .map(name=>'agents/'+name+'.md')
]
function docs(term){
  if(!term || term.length>200 || /[\x00-\x1f]/.test(term))throw Error('Use docs <literal> with 1 to 200 characters.')
  const matches=[]
  let truncated=false
  for(const name of guides){
    const file=resolve(pluginRoot,name)
    let fd
    try{
      if(realpathSync(file)!==file){truncated=true;continue}
      fd=openSync(file,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
      const stat=fstatSync(fd)
      if(!stat.isFile()||stat.size>262144){truncated=true;continue}
      const data=Buffer.alloc(stat.size)
      if(readSync(fd,data,0,data.length,0)!==data.length){truncated=true;continue}
      for(const [i,line] of data.toString('utf8').split('\n').entries()){
        const at=line.indexOf(term)
        if(at<0)continue
        if(matches.length===40)return {matches,truncated:true}
        const prefix=name+':'+(i+1)+':'
        const width=300-prefix.length
        const start=Math.max(0,at-Math.min(40,width-term.length))
        matches.push(prefix+line.slice(start,start+width))
        if(line.length>width)truncated=true
      }
    }catch{truncated=true}
    finally{if(fd!==undefined)closeSync(fd)}
  }
  return {matches,truncated}
}

function inspect(op,...args){
  if(op==='docs' && args.length===1)return docs(args[0])
  // Accept the old invocation only for this exact installation and Markdown.
  if(op==='search' && (args[0]===pluginRoot||args[0]===pluginRoot+'/') &&
      args.length===3 && args[2]==='*.md')return docs(args[1])
  const {root,git}=project(process.cwd())
  if(op==='files'){
    if(!git)throw Error('Use files in the intended repository.')
    return files(root,args)
  }
  if(op==='checkout'){
    if(args.length || !git)throw Error('Use checkout alone in an existing Git worktree.')
    return checkout(root)
  }
  if(!args.length || args.length>32)throw Error('Supply 1 to 32 arguments.')
  if(op==='stat' && args.length && args.length<=32){
    return args.map(file=>{
      if(!safe(root,file))return {file,available:false}
      const stat=statSync(resolve(root,file))
      return {file,modified:stat.mtime.toISOString(),size:stat.size}
    })
  }
  if(op==='paths'){
    const missing=args.filter(file=>!safe(root,file))
    return {existing:args.filter(p=>!missing.includes(p)),missing}
  }
  if(op==='glob' && args.length===1){
    const value=nativeFilter('Glob',{pattern:args[0]})
    if(typeof value==='string')throw Error(value)
    return value??{pattern:args[0]}
  }
  const [path,term,...patterns]=args
  const filters=patterns.filter(value=>value!=='*').flatMap(value=>{
    const extensions=/^\*\.\{([\w-]{1,24}(?:,[\w-]{1,24}){1,7})\}$/.exec(value)
    return extensions?extensions[1].split(',').map(ext=>'*.'+ext):[value]
  })
  if(op==='search' && term==='')throw Error('Supply the text to find. To list files use Glob or inspect.mjs files <literal text>.')
  if(op!=='search' || !git || !safe(root,path) || !term || term.length>400 || /[\x00-\x1f]/.test(term) ||
    filters.length>30 || filters.some(f=>!(/^[\w*.][\w.*?-]{0,127}$/).test(f)))throw Error('Use search <existing relative path> <literal text> [quoted file filters]. Check paths first. Pass separate "*.js" "*.ts" filters without braces.')
  const dir=relative(root,resolve(root,path))
  if(filters.length && /[?*\[\]]/.test(dir))throw Error('Use a literal directory without glob characters for filtered searches.')
  const specs=filters.length?filters.map(f=>':(glob)'+(dir?dir+'/':'')+'**/'+f):[':(literal)'+(dir||'.')]
  let data
  try{
    data=execFileSync('git',['--no-pager','--no-optional-locks','-c','core.fsmonitor=false','grep','--no-textconv','--no-color','--untracked','-n','-I','-F','-e',term,'--',...specs],
      {cwd:root,env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'},timeout:8000,maxBuffer:2097152,encoding:'utf8',stdio:['ignore','pipe','pipe']})
  }catch(err){
    if(err.status!==1)throw Error('Search could not complete. Narrow the directory or term.')
    data=''
  }
  const lines=data.split('\n').filter(Boolean)
  return {matches:lines.slice(0,40).map(s=>s.slice(0,300)),truncated:lines.length>40 || lines.some(s=>s.length>300)}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(inspect(...process.argv.slice(2))))}
  catch(e){console.error(e.message);process.exitCode=1}
}
