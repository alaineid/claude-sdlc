// Bounded local inspection. Never run user shell text or load repository code.
import {execFileSync} from 'node:child_process'
import {realpathSync,statSync} from 'node:fs'
import {isAbsolute,relative,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {nativeFilter} from '../hooks/globs.mjs'
import {project} from './store.mjs'

export const checkoutAdvice='Use one command per Bash call. For authorized local status, branch, head and upstream use node '+JSON.stringify(fileURLToPath(import.meta.url))+' checkout once. Use separate host reads for PR revisions. Avoid branch listings, redundant -C, --git-dir and chains. Run timing separately.'
export const readAdvice='Use git -c core.fsmonitor=false in the same checkout without -C. One command per call. Skip branch listings. Check paths first. If Grep or Glob is absent use node '+JSON.stringify(fileURLToPath(import.meta.url))+' paths <relative...> or search <dir> <text> "*.ts" from root. Quote every filter, e.g. --include="*.cs". For timestamps use inspect.mjs stat <relative...> instead of stat -f or ls -lT.'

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
function checkout(root){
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

function inspect(op,...args){
  const {root,git}=project(process.cwd())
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
  const [path,term,...filters]=args
  if(op!=='search' || !git || !safe(root,path) || !term || term.length>400 || /[\x00-\x1f]/.test(term) ||
    filters.some(f=>!/^\*[\w.*?-]{1,80}$/.test(f)))throw Error('Use search <existing relative path> <literal text> [quoted file filters]. Check paths first.')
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
