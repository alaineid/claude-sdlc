// Bind the reviewed working bytes to the actual PR commit. No temporary index,
// clean filters, hooks, object writes or remote fetches. Fail closed for sparse
// checkouts, gitlinks and files whose raw bytes differ from their Git blobs.
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {lstatSync,readFileSync,readlinkSync} from 'node:fs'
import {join} from 'node:path'
import {prRemote} from './pr-remote.mjs'
import {hash,mergeHeads} from './store.mjs'

function check(ok,message){if(!ok)throw Error(message)}
// Leave headroom for a synchronous hook to return an explicit denial before
// its host deadline. Only our own read-only Git lookups receive this timeout.
function remaining(p){
  if(!p.verifyBy)return
  const ms=Math.floor(p.verifyBy-performance.now())
  check(ms>0,'Review verification reached its time limit. Check local load and working files before publication.')
  return ms
}
function git(p,...args){
  return execFileSync('git',['--no-optional-locks','--no-replace-objects','-c','core.fsmonitor=false',...args],
    {cwd:p.root,timeout:remaining(p),encoding:'utf8',env:{...process.env,GIT_NO_LAZY_FETCH:'1'},stdio:['ignore','pipe','pipe'],maxBuffer:64*1024*1024}).trimEnd()
}

function entries(output,unmerged){
  const files=new Map()
  for(const row of output.split('\0').filter(Boolean)){
    const match=/^(100644|100755|120000) (?:blob )?([0-9a-f]+)(?: ([0-3]))?\t(.+)$/s.exec(row)
    const conflict=Number(match?.[3])>0
    check(match && (!conflict || unmerged),'Review requires a resolved Git tree without submodules')
    const [,mode,id,,path]=match
    if(conflict){unmerged.add(path);continue}
    check(!files.has(path),'Duplicate index entry')
    files.set(path,mode+' '+id)
  }
  return files
}

function file(root,path,algorithm,frozen){
  const parts=path.split('/')
  check(!path.includes('\ufffd') && parts.every(s=>s && !['.','..','.git'].includes(s.toLowerCase())),'Unsupported review path')
  let file=root,stat
  for(const part of parts){
    check(!stat || stat.isDirectory(),'A parent directory changed after review')
    file=join(file,part)
    stat=lstatSync(file,{throwIfNoEntry:false})
    if(!stat)break
  }
  check(!stat || stat.isFile() || stat.isSymbolicLink(),'Only regular files and symlinks are supported for review')
  const link=stat?.isSymbolicLink()
  const bytes=!stat?null:link?readlinkSync(file,{encoding:'buffer'}):readFileSync(file)
  if(frozen){
    // Reproduce the per-path record made by store.snapshot, including deletions.
    const content=!stat?'deleted':link?bytes.toString():hash(bytes)
    check(hash(JSON.stringify([path,stat?.mode,content]))===frozen,'Working files changed after review')
  }
  if(!stat)return
  const mode=link?'120000':(stat.mode&0o100)?'100755':'100644'
  return mode+' '+createHash(algorithm).update('blob '+bytes.length+'\0').update(bytes).digest('hex')
}

// Whether the working file has exactly the bytes and mode that HEAD holds. Git
// status alone cannot tell this from a file that an ignore rule or index flag hides.
export function committed(p,path){
  try{
    const mine=file(p.root,path,git(p,'rev-parse','--show-object-format'))
    return Boolean(mine) && entries(git(p,'ls-tree','-rz','--full-tree','HEAD','--',path)).get(path)===mine
  }catch{return false}
}

function contains(p,ref,commit){
  try{git(p,'merge-base','--is-ancestor',commit,ref);return true}
  catch(error){
    if([1,128].includes(error.status))return false
    throw error
  }
}

// An open PR can need its own target merged in to resolve a conflict. Accept
// one parent only, on top of the linked PR head, that the fetched target
// already contains. Any other uncommitted merge is refused.
export function targetMerge(p,run){
  const heads=mergeHeads(p.root)
  if(!heads.length)return
  const pr=run.ci?.previousPR
  check(pr,'A merge is in progress. Only a reopened PR can merge its target branch.')
  check(heads.length===1 && git(p,'rev-parse','--verify','HEAD')===pr.head,
    'Merge one commit of the target branch on top of the linked PR head.')
  const base=pr.base.replace(/^refs\/heads\//,'')
  const remote=prRemote(p.root,pr.url,pr.remote,(...args)=>git(p,...args))
  check(remote,'Cannot identify the linked PR remote. Check its fetch URL, SSH alias and repository.')
  check(contains(p,'refs/remotes/'+remote+'/'+base,heads[0]),
    'The merged commit is not on the fetched PR target. Fetch the target branch and merge that.')
  return heads[0]
}

// Files the merge brought in exactly as the target has them, on which this
// branch made no change of its own since the two diverged.
export function fromTarget(p,run,paths){
  let merge
  try{merge=targetMerge(p,run)}catch{return new Set()}
  if(!merge || !paths.length)return new Set()
  const tree=commit=>entries(git(p,'ls-tree','-rz','--full-tree',commit))
  const theirs=tree(merge),ours=tree('HEAD')
  const bases=git(p,'merge-base','--all','HEAD',merge).split('\n').map(tree)
  const algorithm=git(p,'rev-parse','--show-object-format')
  return new Set(paths.filter(path=>bases.every(base=>base.get(path)===ours.get(path)) &&
    file(p.root,path,algorithm)===theirs.get(path)))
}

// The exact bytes of a clean three-way merge, or nothing on a conflict. This
// reads stored blobs and prints the result. It writes no object or file. An
// older Git without --object-id fails here, so the file still needs an export.
function cleanMerge(p,ours,base,theirs){
  try{
    return execFileSync('git',['--no-optional-locks','--no-replace-objects','-c','core.fsmonitor=false',
      'merge-file','-p','--object-id',ours,base,theirs],
    {cwd:p.root,timeout:remaining(p),env:{...process.env,GIT_NO_LAZY_FETCH:'1'},stdio:['ignore','pipe','pipe'],maxBuffer:64*1024*1024})
  }catch{return}
}

// Files that both sides changed and Git merges without a conflict, still
// holding exactly those merged bytes. Our side counts only when every commit
// of this branch was made and verified in this run, on top of target history.
export function mergedCleanly(p,run,paths){
  let merge
  try{merge=targetMerge(p,run)}catch{return new Set()}
  const start=run.baseline?.head
  if(!merge || !paths.length || !start || !contains(p,merge,start))return new Set()
  const bases=git(p,'merge-base','--all','HEAD',merge).split('\n')
  if(bases.length!==1)return new Set()
  const [base,ours,theirs]=[bases[0],'HEAD',merge].map(commit=>entries(git(p,'ls-tree','-rz','--full-tree',commit)))
  const algorithm=git(p,'rev-parse','--show-object-format')
  return new Set(paths.filter(path=>{
    const sides=[ours,base,theirs].map(tree=>tree.get(path)?.split(' '))
    if(sides.some(side=>!side || side[0]==='120000' || side[0]!==sides[0]?.[0]))return false
    const bytes=cleanMerge(p,...sides.map(([,id])=>id))
    return Boolean(bytes) && file(p.root,path,algorithm)===
      sides[0][0]+' '+createHash(algorithm).update('blob '+bytes.length+'\0').update(bytes).digest('hex')
  }))
}

function digest(files){
  return hash(JSON.stringify([...files.keys()].sort().map(path=>[path,files.get(path)])))
}

function inspect(p,run,head,review,staging=false,merge){
  const c=run.candidate
  check(p.git && c?.branch && git(p,'branch','--show-current')===c.branch,'Expected the reviewed Git branch')
  let current=null
  try {current=git(p,'rev-parse','--verify','--quiet','HEAD')}
  catch(error){if(error.status!==1 || head!==null)throw error}
  check(current===head,'Published head differs from local HEAD')
  const algorithm=git(p,'rev-parse','--show-object-format')
  const base=head?entries(git(p,'ls-tree','-rz','--full-tree','HEAD')):new Map()
  const index=git(p,'ls-files','--stage','-z')
  // A resolved conflict keeps its unmerged index entries until it is staged. It
  // can come from the target merge or from work restored with git stash apply.
  const unmerged=review?new Set():undefined
  const staged=entries(index,unmerged)
  const extra=git(p,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean)
  const frozen=review?run.manifest?.paths:undefined
  if(review){
    check(frozen && !run.manifest.manual && (staging || hash(index)===run.manifest.index),'Review index changed or contains unsupported inputs')
  }else{
    check(!extra.length && digest(staged)===digest(base),'Expected a clean index and no new untracked files')
  }
  for(const path of unmerged??[]){
    check(Object.hasOwn(frozen??{},path),'Resolve every merge conflict before review')
    const stat=lstatSync(join(p.root,path),{throwIfNoEntry:false})
    check(!stat?.isFile() || !/^(?:<{7}|>{7})(?: |\r?$)/m.test(readFileSync(join(p.root,path),'utf8')),
      'Conflict markers remain in '+path)
  }
  const paths=new Set([...base.keys(),...staged.keys(),...extra,...Object.keys(frozen??{})])
  const files=new Map()
  for(const path of paths){
    remaining(p)
    const record=frozen && Object.hasOwn(frozen,path)?frozen[path]:undefined
    const blob=file(p.root,path,algorithm,record)
    if(!record)check(blob===base.get(path),'Working files differ from the reviewed tree')
    if(blob)files.set(path,blob)
  }
  const result=digest(files)
  remaining(p)
  return result
}

export function reviewedTree(p,run){
  const {head:base,branch,token}=run.candidate
  const merge=targetMerge(p,run)
  return {base,branch,token,...(merge?{merge}:{}),digest:inspect(p,run,base,true,false,merge)}
}

export function checkStaging(p,run,plan,committing){
  check(plan && targetMerge(p,run)===plan.merge,'The merge in progress changed since prepublish. Reopen and reverify.')
  check(plan.token===run.candidate?.token && inspect(p,run,plan.base,true,true,plan.merge)===plan.digest,
    'Files changed since prepublish. Reopen and reverify.')
  if(committing)check(digest(entries(git(p,'ls-files','--stage','-z')))===plan.digest,
    'Stage exactly the reviewed files before committing.')
}

export function checkCommit(p,run,plan,head){
  const c=run.candidate
  check(plan && plan.token===c?.token && plan.branch===c.branch && plan.base===c.head,'Missing or stale review proof')
  check(head && inspect(p,run,head,false)===plan.digest,'Published tree differs from the reviewed files')
  check(!plan.merge || head!==plan.base,'Commit the reviewed merge before publication')
  if(head!==plan.base){
    const parents=git(p,'cat-file','commit','HEAD').split('\n\n',1)[0].split('\n').filter(line=>line.startsWith('parent '))
    const expected=[plan.base,plan.merge].filter(Boolean).map(id=>'parent '+id)
    check(parents.join()===expected.join(),
      'Published commit must have only the reviewed parent'+(plan.merge?' and the reviewed target commit':''))
  }
}

// A generated file can already be present when CI repair tracking starts.
// Compare raw bytes to the exact linked commit without staging, running
// clean filters, restoring files or changing the repair's original snapshot.
export function repairDelta(root,head,path){
  const p={root}
  if(git(p,'rev-parse','--verify','HEAD')!==head)return
  const before=entries(git(p,'--literal-pathspecs','ls-tree','-z','--full-tree',head,'--',path)).get(path)
  const staged=entries(git(p,'--literal-pathspecs','ls-files','--stage','-z','--',path)).get(path)
  if(before!==staged || before?.startsWith('120000 '))return
  if(!before && git(p,'--literal-pathspecs','ls-files','--others','--exclude-standard','-z','--',path)!==path+'\0')return
  const after=file(root,path,git(p,'rev-parse','--show-object-format'))
  if(!after || after.startsWith('120000 ') || after.slice(7)===before?.slice(7))return
  return {head,path,before:before??null,after}
}
