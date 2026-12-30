// Advisory only. Inspect the candidate paths in sibling Git worktrees without
// checking out refs, fetching missing objects or updating their indexes.
import {execFileSync} from 'node:child_process'
import {realpathSync} from 'node:fs'
import {resolve} from 'node:path'

export function overlaps(cwd,base,head,paths=[]){
  const deadline=performance.now()+2500
  const changed=new Set(paths),matches=[],counts=new Map()
  let checked=0,partial=false
  function read(dir,...args){
    if(performance.now()>=deadline)throw Error('Budget exhausted')
    return execFileSync('git',['--no-pager','--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false',...args],
      {cwd:dir,stdio:['ignore','pipe','ignore'],encoding:'utf8',maxBuffer:1048576,
       timeout:Math.max(1,Math.ceil(deadline-performance.now())),env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}})
  }
  const names=(dir,range,files=[])=>read(dir,'diff','--no-textconv','--no-ext-diff','--no-renames','--name-only','-z',range,'--',...files).split('\0').filter(Boolean)
  try{
    const root=realpathSync(read(cwd,'rev-parse','--show-toplevel').trimEnd())
    const common=dir=>realpathSync(resolve(dir,read(dir,'rev-parse','--git-common-dir').trimEnd()))
    const repo=common(root)
    if(base && head && base!==head){
      if(![base,head].every(id=>/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(id)))throw Error('Missing commit')
      for(const path of names(root,base+'...'+head))changed.add(path)
    }
    if(changed.size){
      const entries=read(root,'worktree','list','--porcelain','-z').split('\0\0')
      const files=[...changed].slice(0,512)
      if(files.length<changed.size)partial=true
      for(const entry of entries){
        if(!entry.startsWith('worktree ') || entry.includes('\0bare\0'))continue
        try{
          if(performance.now()>=deadline){partial=true;break}
          const peer=realpathSync(entry.split('\0')[0].slice(9))
          if(peer===root)continue
          if(common(peer)!==repo)throw Error('Worktree unavailable')
          const dirty=read(peer,'status','--porcelain=v1','-z','--no-renames','--ignore-submodules=all','--untracked-files=all','--',...files)
          const seen=new Set(dirty.split('\0').filter(Boolean).map(line=>line.slice(3)))
          const peerHead=entry.split('\0').find(v=>v.startsWith('HEAD '))?.slice(5)
          if(base && peerHead && peerHead!==head && peerHead!==base && entry.includes('\0branch refs/heads/')){
            try{
              for(const file of names(peer,base+'...'+peerHead,files))seen.add(file)
            }catch{partial=true}
          }
          for(const file of seen)if(changed.has(file))counts.set(file,(counts.get(file)??0)+1)
          checked++
        }catch{partial=true}
      }
    }
  }catch{partial=true}
  for(const [path,worktrees] of counts)matches.push({path,worktrees})
  return {checked,partial:partial||matches.length>40,matches:matches.slice(0,40),
    advice:matches.length?'Check overlapping paths against the latest target before publication. Recheck affected behavior after integration. Leave other worktrees untouched.':undefined}
}
