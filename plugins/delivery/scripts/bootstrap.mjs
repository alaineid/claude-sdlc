// Establish only an empty first parent. The coordinator runs both Git commands
// separately, through the normal permission checks and repository hooks.
import {randomBytes} from 'node:crypto'
import {decisionQuestion} from './decision.mjs'
import {git,hash,revision,snapshot} from './store.mjs'
import {ready} from './lifecycle.mjs'
import {reviewedTree} from './tree.mjs'
import {reviewInputs} from './delta-review.mjs'

const commit='git -c core.fsmonitor=false commit --allow-empty -m "Initialize repository"'
const push=target=>'git -c core.fsmonitor=false push --no-follow-tags origin HEAD:refs/heads/'+target
function check(value,reason){if(!value)throw Error(reason)}
export function initialBase(p,run){
  if(p.git && run.scope!=='local' && run.baseline?.head===null &&
     git(p.root,'remote').split('\n').includes('origin'))return 'required'
}
function remote(p){
  const url=git(p.root,'remote','get-url','--all','origin')
  check(url && !/[\r\n]/.test(url) && url===git(p.root,'remote','get-url','--push','--all','origin'),
    'Check the single matching origin fetch and push destination first.')
  let mirror
  try{mirror=git(p.root,'config','--bool','--get','remote.origin.mirror')}
  catch(error){if(error.status!==1)throw error}
  check(mirror!=='true','A mirror cannot be initialized through delivery.')
  return hash(url)
}
function permitted(p,run){
  ready(run)
  check(p.git && run.baseline?.head===null && run.baseline.branch && run.scope!=='local' &&
    !run.pushConditions && !run.pr && !run.ci?.previousPR && !run.mergedAt && !run.verification?.hold &&
    !run.repairs && !run.previous && (!run.candidate && ['started','resumed','working'].includes(run.phase) ||
    run.phase==='ready-to-publish' && run.ci?.tree?.base===null && run.verification?.final),
    'Bootstrap requires an unborn task branch before review or a verified unpublished handoff, with no push holds.')
}
// Check the actual parent, tree, branch and index. A changed base with even one
// file requires regular verification. Never transplant results between branches.
function inspect(p,run,request,committed){
  permitted(p,run)
  const {head,branch}=revision(p)
  check(branch===run.baseline.branch && request.session===run.session && request.phase===run.phase &&
    request.origin===remote(p) && !git(p.root,'ls-files','--stage') &&
    reviewInputs(run)===request.inputs,'Bootstrap inputs changed. Check the branch, origin, index and scope.')
  if(committed){
    check(head && !git(p.root,'--no-replace-objects','ls-tree','HEAD') &&
      !/^parent /m.test(git(p.root,'--no-replace-objects','cat-file','commit','HEAD').split('\n\n')[0]),
      'Expected only a parentless empty commit.')
  }else check(!head && !git(p.root,'for-each-ref','--count=1','--format=%(refname)'),
    'Check the existing repository history before choosing a target.')
  if(request.token){
    const {candidate,manifest,ci}=run
    check(candidate?.token===request.token && ci.local?.token===request.token &&
      ci.tree.token===request.token && candidate.head===null && !manifest.manual &&
      manifest.reviewInputs===request.inputs && !run.receipts?.length &&
      reviewedTree(p,{...run,candidate:{...candidate,head}}).digest===ci.tree.digest,
      'The reviewed inputs changed. Reopen for independent review.')
  }
  return {head,branch}
}

export function preview(p,run,target,options){
  permitted(p,run)
  check(/^[a-zA-Z0-9][\w./-]{0,160}$/.test(target??'') && target.toLowerCase()!==run.baseline.branch.toLowerCase() &&
    target.toLowerCase()!=='head','Choose a safe target distinct from the task branch.')
  git(p.root,'check-ref-format','refs/heads/'+target)
  const late=run.phase==='ready-to-publish'
  check(late?options.length===1 && options[0]==='--content-only':!options.length,
    'Late bootstrap requires --content-only after confirming all checks are independent of Git history. Otherwise reopen.')
  const request={session:run.session,phase:run.phase,origin:remote(p),target,inputs:reviewInputs(run),
    token:late?run.candidate.token:undefined,nonce:randomBytes(8).toString('hex'),status:'pending'}
  inspect(p,run,request,false)
  check(!git(p.root,'ls-remote','origin'),'Remote has refs. Use its existing base instead.')
  run.bootstrap=request
  const approval='approve bootstrap '+run.id+' '+request.nonce
  return {target,commands:[commit,push(target)],approval,decision:decisionQuestion(run,approval),
    next:'Show the verified origin, target and empty commit. Pass decision unchanged to AskUserQuestion. Wait for a recorded choice before proceeding.'}
}

export function approveBootstrap(run,prompt){
  const b=run.bootstrap
  if(!b || b.status!=='pending' || b.session!==run.session ||
     prompt!=='approve bootstrap '+run.id+' '+b.nonce)return
  b.status='approved'
  delete b.nonce
  return 'Empty root approved. Run separately with normal hooks, then bootstrap-confirm '+run.id+':\n'+commit+'\n'+push(b.target)
}

export function bootstrapGuard(p,run,command,worker){
  const b=run.bootstrap
  if(!b || b.status==='confirmed')return
  if(worker || b.status!=='approved' || ![commit,push(b.target)].includes(command))
    return 'Bootstrap is restricted to the coordinator and the two approved empty-root commands.'
  try{inspect(p,run,b,command!==commit)}
  catch(error){return 'Bootstrap paused. '+error.message}
  return null
}

export function confirm(p,run){
  const b=run.bootstrap
  check(b?.status==='approved','An approved bootstrap is required.')
  const base=inspect(p,run,b,true)
  const ref='refs/heads/'+b.target
  const refs=git(p.root,'ls-remote','origin').split('\n')
  check(refs.includes(base.head+'\t'+ref) && refs.every(line=>[base.head+'\tHEAD',base.head+'\t'+ref].includes(line)),
    'Verify the remote first parent and target before continuing.')
  if(b.token){
    const files=Object.create(null)
    const candidate=snapshot(p,files)
    check(candidate.head===base.head && candidate.branch===base.branch &&
      !files.manual && files.index===run.manifest.index &&
      hash(JSON.stringify(files.paths))===hash(JSON.stringify(run.manifest.paths)),
      'Snapshot drifted. Reopen and verify.')
    const tree=reviewedTree(p,{...run,candidate})
    check(tree.digest===run.ci.tree.digest,'Reviewed files changed.')
    // The check batch and original proof are immutable. Record both identities.
    for(const item of Object.values(run.dispositions??{}))
      if(item.round===run.round && item.token===b.token)item.token=candidate.token
    run.ci.local.originalToken=b.token
    run.ci.local.token=candidate.token
    run.ci.tree=tree
    run.candidate=candidate
  }
  run.baseline=base
  b.status='confirmed'
  b.head=base.head
  return {base,target:b.target,preserved:!!b.token,candidate:run.candidate,
    next:b.token?'publish-reviewed-files':'continue-discovery'}
}
