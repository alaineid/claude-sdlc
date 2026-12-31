import {execFileSync} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,readlinkSync,renameSync,writeFileSync,realpathSync,unlinkSync} from 'node:fs'

export function hash(x) {
  return createHash('sha256').update(x).digest('hex')
}
export function git(cwd,...args) {
  return execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:32*1024*1024}).trimEnd()
}
export function project(cwd) {
  let root
  try {root = realpathSync(git(cwd,'rev-parse','--show-toplevel'))} catch {root = realpathSync(cwd)}
  let metadata
  try {metadata = git(root,'rev-parse','--absolute-git-dir')} catch {}
  const dir = metadata ? join(metadata,'delivery-v1') :
    join(homedir(),'.claude','delivery-v1',hash(root))
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw Error('Unsafe checkpoint directory')
  return {root,dir,git:!!metadata}
}
export function revision(p) {
  if (!p.git) return {branch:null,head:null}
  let head = null
  try {head = git(p.root,'rev-parse','--verify','HEAD')} catch {}
  return {branch:git(p.root,'branch','--show-current'),head}
}

// Commits an uncommitted merge will add as parents. More than one is an octopus.
export function mergeHeads(root) {
  const path=resolve(root,git(root,'rev-parse','--git-path','MERGE_HEAD'))
  return existsSync(path)?readFileSync(path,'utf8').split('\n').filter(Boolean):[]
}

// HEAD covers committed content. Hash working bytes too, including new files.
// No staging, file writes, or project-wide traversal outside a Git checkout.
export function snapshot(p,manifest,contents) {
  const rev = revision(p)
  if (!p.git) return {...rev,token:'manual'}
  const run = (...args) => git(p.root,...args)
  const paths = new Set()
  for (const args of [['diff','--no-renames','--name-only','-z'],
     ['diff','--cached','--no-renames','--name-only','-z'],
     ['ls-files','--others','--exclude-standard','-z']]) {
    for (const file of run(...args).split('\0')) if (file) paths.add(file)
  }
  const merging=mergeHeads(p.root)
  const digest = createHash('sha256').update(JSON.stringify(rev))
  if(merging.length)digest.update(JSON.stringify(merging))
  const index=run('ls-files','--stage','-z')
  digest.update(index)
  if(manifest) {
    manifest.index=hash(index)
    manifest.paths=Object.create(null)
    manifest.manual=false
  }
  for (const file of [...paths].sort()) {
    const path = resolve(p.root,file)
    let stat
    try {stat = lstatSync(path)} catch (e) {if (e.code!=='ENOENT') throw e}
    const content = !stat ? 'deleted' : stat.isSymbolicLink() ? readlinkSync(path) :
      stat.isFile() ? hash(readFileSync(path)) : 'directory'
    contents?.set(file,!stat || stat.isFile()?content:null)
    const record=JSON.stringify([file,stat?.mode,content])
    digest.update(record)
    if(manifest) {
      if(stat && !stat.isFile() && !stat.isSymbolicLink())manifest.manual=true
      manifest.paths[file]=hash(record)
    }
  }
  return {...rev,...(merging.length?{merging}:{}),token:digest.digest('hex').slice(0,16)}
}
export function load(p,id) {
  if (!/^[a-f0-9]{10}$/.test(id)) throw Error('Invalid run id')
  const path=join(p.dir,id+'.json')
  if (!lstatSync(path).isFile()) throw Error('Unsafe checkpoint')
  const run=JSON.parse(readFileSync(path,'utf8'))
  if (run.root!==p.root || run.id!==id) throw Error('Wrong project or run')
  // Older links synthesized a green CI result from an empty build list.
  // Recheck policy on unfinished runs without disturbing passed local gates.
  if(run.phase==='ci-verified' && run.ci?.deploymentOnly && run.ci.suites?.length===0 &&
     run.ci.results?.deploymentOnly && !run.ci.results.noRequiredBuilds){
    run.phase='ci-pending'
    delete run.ci.results
  }
  return run
}
// Commands that change one run take turns. Without this a slower command could
// save an older copy over a result recorded meanwhile. The lock ends with the
// process. One left by a stopped process, or far older than any command, is
// replaced by a single waiter.
const stale=180000
function claim(path,text){
  try{writeFileSync(path,text,{flag:'wx',mode:0o600});return true}
  catch(error){if(error.code!=='EEXIST')throw error}
}
function abandoned(path){
  let owner,age
  try{owner=Number(readFileSync(path,'utf8').split(' ')[0]);age=Date.now()-lstatSync(path).mtimeMs}
  catch(error){if(error.code==='ENOENT')return false;throw error}
  if(age>stale)return true
  if(!owner)return age>5000
  try{process.kill(owner,0);return false}catch(error){return error.code==='ESRCH'}
}
export function hold(p,id,limit=15000){
  const path=join(p.dir,id+'.lock'),pause=new Int32Array(new SharedArrayBuffer(4))
  const until=Date.now()+limit,mine=process.pid+' '+randomBytes(8).toString('hex')
  while(/^[a-f0-9]{10}$/.test(id??'') && existsSync(p.dir)){
    if(claim(path,mine)){
      let held=true
      const release=()=>{
        if(!held)return
        held=false
        try{if(readFileSync(path,'utf8')===mine)unlinkSync(path)}catch{ /* Already removed. */ }
      }
      process.once('exit',release)
      return release
    }
    if(abandoned(path)){
      // Look again while no other waiter can replace it.
      const guard=path+'.stale'
      const clear=file=>{try{unlinkSync(file)}catch{ /* Already removed. */ }}
      if(claim(guard,mine)){
        if(abandoned(path))clear(path)
        clear(guard)
      }else if(abandoned(guard))clear(guard)
    }
    if(Date.now()>until)throw Error('Another Delivery command is still changing this run. Nothing was changed. Repeat this command once it finishes.')
    Atomics.wait(pause,0,0,40)
  }
  return ()=>{}
}
export function active(p,includeComplete=false) {
  if (!existsSync(p.dir)) return []
  return readdirSync(p.dir).filter(x=>/^[a-f0-9]{10}\.json$/.test(x))
    .map(x=>load(p,x.slice(0,10))).filter(x=>includeComplete || x.phase!=='complete')
}
// A locally verified run can still need publication after finish. Prefer the
// live run and never fall back to a prior one in a reused session.
export function sessionRun(p,session) {
  const runs=active(p,true).filter(r=>r.session===session)
  return runs.find(r=>r.phase!=='complete')??runs.sort((a,b)=>b.started.localeCompare(a.started))[0]
}
export function save(p,run) {
  mkdirSync(p.dir,{recursive:true,mode:0o700})
  const path=join(p.dir,run.id+'.json')
  const temp=path+'.'+randomBytes(6).toString('hex')
  run.updated=new Date().toISOString()
  writeFileSync(temp,JSON.stringify(run,null,2)+'\n',{flag:'wx',mode:0o600})
  renameSync(temp,path)
}

export function usage(p,id) {
  const path=join(p.dir,id+'.usage')
  if (!existsSync(path)) return []
  if(!lstatSync(path).isFile())throw Error('Unsafe usage file')
  const latest = new Map()
  for(const line of readFileSync(path,'utf8').trim().split('\n').filter(Boolean)) {
    const data=JSON.parse(line)
    latest.delete(data.agent)
    latest.set(data.agent,data)
  }
  return [...latest.values()]
}
