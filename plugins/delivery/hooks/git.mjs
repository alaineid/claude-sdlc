// Inspect common literal Bash invocations only. Never evaluate user shell text.
// Keep quoted commit messages, checkpoint arguments and read-only Git calls inert.
import {bootstrapGuard,initialBase} from '../scripts/bootstrap.mjs'
import {resolve,basename} from 'node:path'
import {checkStaging,checkCommit} from '../scripts/tree.mjs'
import {repeatDenial} from './git-retry.mjs'
import {active,git,project,revision,usage} from '../scripts/store.mjs'
import {prRemote} from '../scripts/pr-remote.mjs'
import {requirePushPass} from '../scripts/push-condition.mjs'
import {segments} from '../scripts/gate-equivalence.mjs'

function target(words,base){
  let i=0
  while(/^(?:[A-Za-z_]\w*=|(?:command|env|exec|then|do|if|!)$)/.test(words[i]))i++
  if(basename(words[i++]??'')!=='git')return
  while(words[i]?.startsWith('-')){
    const opt=words[i++]
    if(opt==='-C' || opt==='--work-tree')base=resolve(base,words[i++]??'')
    else if(opt.startsWith('-C') || opt.startsWith('--work-tree='))base=resolve(base,opt.replace(/^(?:-C|--work-tree=)/,''))
    else if(['-c','--git-dir','--namespace','--config-env','--super-prefix'].includes(opt))i++
  }
  const op=words[i++]
  if(['add','stage','commit','commit-tree','update-index','read-tree','reset','rm','mv','push'].includes(op))return {base,op}
  const args=words.slice(i)
  if(op==='merge')return {base,op,args}
  if(op==='restore' && args.some(a=>a==='--staged' || /^-[a-zA-Z]*S/.test(a)))return {base,op}
  if(op==='apply' && args.some(a=>a==='--cached'||a==='--index'))return {base,op}
}

export function* gitActions(command,cwd){
  if(typeof command!=='string' || !command.includes('git'))return
  const parts=command.match(/(?:[^\s;&|()'"\\]|\\[\s\S]|'[^']*'|"[^"]*")+|[;&|()\n]+/g)??[]
  let base=cwd,words=[]
  for(const part of [...parts,';']){
    if(!/^[;&|()\n]/.test(part)){
      words.push(part.replace(/^(['"])(.*)\1$/s,'$2'))
      continue
    }
    if(words[0]==='cd' && words[1])base=resolve(base,words.at(-1))
    const action=target(words,base)
    words=[]
    if(action)yield action
  }
}

// Reject a wrong merge before Git changes the index. The review and commit
// gates independently verify MERGE_HEAD, the actual bytes and both parents.
function checkTarget(p,run,args,worker){
  if(!run.publicationFlow || run.scope==='local')return
  if(worker)return 'Only the coordinator can merge the PR target.'
  if(args.length===1 && ['--abort','--quit'].includes(args[0]))return
  const pr=run.ci?.previousPR
  if(!pr || run.pr || run.phase!=='working')return 'Reopen the original PR before merging the PR target.'
  if(args.length!==3 || !args.slice(0,2).includes('--no-commit') || !args.slice(0,2).includes('--no-ff'))
    return 'Merge the fetched PR target with --no-commit --no-ff and exactly one ref.'
  try{
    const {head,branch}=revision(p)
    if(pr.head!==head || run.baseline.branch!==branch)return 'Check out the linked PR head on the task branch.'
    const remote=prRemote(p.root,pr.url,pr.remote)
    if(!remote)return 'Cannot identify the PR target remote. Verify the repository URL.'
    const ref=remote+'/'+pr.base.replace(/^refs\/heads\//,'')
    const name='refs/remotes/'+ref
    const sha=git(p.root,'rev-parse','--verify',name)
    if(![name,ref,sha].includes(args[2]) || git(p.root,'rev-parse','--verify',args[2])!==sha)
      return 'Use only the fetched PR target '+name+'.'
  }catch{return 'Verify that the linked PR target was fetched in the original checkout.'}
}

// A synced merge can leave a checkpoint open for deployment evidence. Its
// ticket and branch still belong to it, but it no longer owns this checkout.
// Only recognize a single literal operation on another checked-out branch.
function separateBranch(p,run,op,command){
  if(!['ci-verified','deployment-pending'].includes(run.phase) ||
    ![run.merge,run.pr?.head].every(sha=>/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha)) ||
    !Number.isFinite(Date.parse(run.mergedAt)) || !run.pr.base ||
    run.ci?.results?.head!==run.pr.head || !run.baseline?.branch || run.scope==='local' ||
    !['build-feature','fix-bug'].includes(run.kind) || !['add','stage','commit','push'].includes(op))return false
  const calls=[...segments(command)]
  if(!calls.length || calls[0][1] && !(op==='push' && calls.length===2 && calls[0][1]==='|' &&
    !calls[1][1] && /^tail (?:-n |-)\d+$/.test(calls[1][0].join(' '))))return false
  const [words]=calls[0]
  if(words[0]!=='git')return false
  let i=1
  while(words[i]==='-C' || (words[i]==='-c' && words[i+1]==='core.fsmonitor=false'))i+=2
  if(words[i++]!==op || words.includes('--no-verify'))return false
  try{
    const {branch,head}=revision(p)
    if(!branch || !head || [run.baseline.branch,run.pr.base].some(name=>
      name.replace(/^refs\/heads\//,'').toLowerCase()===branch.toLowerCase()))return false
    if(op!=='push')return true
    // An implicit push can use configured refspecs that target the old PR.
    while(['-u','--set-upstream','--no-follow-tags'].includes(words[i]))i++
    const [remote,ref,...extra]=words.slice(i)
    if(!/^[\w][\w.-]*$/.test(remote??'') || !ref || extra.length)return false
    const full='refs/heads/'+branch
    const [src,dst=src,...rest]=ref.split(':')
    if(rest.length || ![branch,full,'HEAD'].includes(src) ||
      !([branch,full].includes(dst) || ref==='HEAD'))return false
    try{return git(p.root,'config','--bool','--get','remote.'+remote+'.mirror')==='false'}
    catch(error){return error.status===1}
  }catch{return false}
}

export function prematureGit(command,cwd,session,worker=false,event,lookup=project,reviewing=()=>false){
  if(!session)return
  for(const action of gitActions(command,cwd)){
    if(event && reviewing(event))return 'Standalone PR review is read-only. Do not merge, stage, commit or push.'
    let p,run
    try {
      p=lookup(action.base)
      const matching=active(p,action.op==='push' || !!event?.transcript_path).filter(r=>r.session===session && r.workflowVersion>=5)
      const live=matching.filter(r=>r.phase!=='complete')
      if(!worker && live.length===1 && separateBranch(p,live[0],action.op,command))continue
      run=live.find(r=>!r.mergedAt)??live[0]??matching.sort((a,b)=>b.started.localeCompare(a.started))[0]
    } catch {
      if(action.op==='push')return 'Cannot verify the delivery checkpoint. Check the project before pushing.'
      continue
    }
    if(!run)continue
    if(action.op==='merge'){
      const reason=checkTarget(p,run,action.args,worker)
      if(reason)return reason
      continue
    }
    if(!worker && event?.transcript_path && run.workflowVersion>=7 && !run.pr &&
       ['default','pr'].includes(run.scope) && ['ready-to-publish','complete'].includes(run.phase) &&
       ['add','stage','commit','push'].includes(action.op) && repeatDenial(event,run))
      return 'The same Git command was blocked by a hook this turn. Do not retry or switch to background. Inspect the hook, status, HEAD and remote head for a push. Report the blocker and wait for a corrected prerequisite and explicit retry.'
    if(run.phase==='complete' && action.op!=='push')continue
    const decision=bootstrapGuard(p,run,command,worker)
    if(decision===null)continue
    if(decision)return decision
    if(run.phase!=='complete' && initialBase(p,run))
      return 'Use bootstrap before staging or publication in an empty repository.'
    if(action.op==='push' && run.pushConditions && !run.pr){
      if(worker)return 'Only the coordinator can publish after the requested tester PASS.'
      try{
        requirePushPass(run,usage(p,run.id))
        if(!run.ci){
          if(run.phase!=='complete')return 'Run finish before the conditional push.'
          checkCommit(p,run,run.pushTree,revision(p).head)
        }
      }catch(error){return 'Publication paused. '+error.message}
    }
    if(run.phase==='complete' || (action.op==='push' && !run.ci && !run.bootstrap))continue
    if(run.phase==='ready-to-publish' && run.ci?.tree && !worker){
      try{
        if(action.op==='push')checkCommit(p,run,run.ci.tree,revision(p).head)
        else if(['add','stage','commit'].includes(action.op))checkStaging(p,run,run.ci.tree,action.op==='commit')
        else return 'Use only scoped add, commit and push after prepublish.'
      }catch(error){return error.code==='ETIMEDOUT'?'Publication paused. Local Git verification timed out. Inspect the original state before retrying.':'Publication paused. '+error.message}
      continue
    }
    if(run.mergedAt && run.pr)return 'The merged PR still has pending checks. Keep its source and target unchanged. For unrelated work use a separate branch and a single coordinator command. Push the explicit current branch to the same name. Do not ask for a manual push.'
    if(run.ci)return 'Use prepublish after reviewer approval, tester signoff and all local checks. Only the coordinator may publish the reviewed commit.'
    return 'Run finish successfully before staging, changing the index or committing. Wait for its result in a separate call. Keep the tested snapshot unchanged.'
  }
}
