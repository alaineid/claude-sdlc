// Prepare read-only reviewer assignments. No tracker, network or checkpoint access.
import {readFileSync} from 'node:fs'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {brief,operations,reviewerFiles} from './review-context.mjs'
import {git} from './store.mjs'
import {azureURL,prRemote} from './pr-remote.mjs'
import {azureLimit,readFacts,inspectBody} from './pr-state.mjs'
import {overlaps} from './overlap.mjs'
import {complexityAdvice,newPublicAPI,specialists,inputScope} from './policy.mjs'

const fullSha=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

export function reviewPlan(base,head,risk,domains,...extra){
  const metadata=extra.filter(arg=>arg.startsWith('--pr-facts='))
  if(metadata.length>1)throw Error('Supply one PR snapshot.')
  extra=extra.filter(arg=>!arg.startsWith('--pr-facts='))
  const attachments=extra.filter(arg=>arg.startsWith('--evidence='))
  if(attachments.length>5)throw Error('Use at most five evidence files per assignment.')
  extra=extra.filter(arg=>!arg.startsWith('--evidence='))
  if(!fullSha.test(base) || !fullSha.test(head) || base.length!==head.length)
    throw Error('Use the full target and source commit IDs from one verified PR.')
  if(!['low','standard','high','escalated'].includes(risk) || !domains || extra.some(value=>
    !/^--(?:criterion|agreement|pending)=[^\x00-\x1f]{1,500}$/.test(value) || !value.split('=').slice(1).join('=').trim()))
    throw Error('Expected target SHA, source SHA, risk and comma-separated review domains or none.')
  const criteria=extra.filter(arg=>arg.startsWith('--criterion=')).map(arg=>arg.slice(12))
  const agreements=extra.filter(arg=>arg.startsWith('--agreement=')).map(arg=>arg.slice(12))
  const dependencies=extra.filter(arg=>arg.startsWith('--pending=')).map(arg=>arg.slice(10))
  const files=reviewerFiles(attachments)
  const context=brief({criteria,agreements,dependencies})
  const areas=domains==='none'?[]:[...new Set(domains.split(','))]
  if(areas.some(area=>!Object.hasOwn(specialists,area)))throw Error('Unknown review domain.')
  if(newPublicAPI(criteria)){
    if(!areas.includes('api'))areas.push('api')
    if(risk==='low')risk='standard'
  }
  const routes=JSON.parse(readFileSync(new URL('../routes.json',import.meta.url),'utf8'))
  const guide=fileURLToPath(new URL('../superpowers/review.md',import.meta.url))
  const roles=['reviewer',...areas.map(area=>specialists[area])]
  const flags=[]
  const advice=complexityAdvice(criteria)
  if(advice && !areas.includes('performance'))flags.push('Check routine complexity bounds in general review and flag material performance risks.')
  if(metadata.length){
    const facts=readFacts(metadata[0].slice(11))
    if(facts.head!==head || !/^[\w][\w./+-]*$/.test(facts.base) || facts.target!==base)
      throw Error('PR head, target or branch differs from this review. Refresh the snapshot.')
    const state=inspectBody(facts.body,head)
    if(facts.body.length>azureLimit && azureURL(facts.url))
      flags.push('Azure DevOps description exceeds '+azureLimit+' characters. Verify the full host text before any update.')
    if(state.status!=='current')flags.push(state.status==='unmanaged'?'PR verification is unmanaged. Verify PR test claims against the latest head.':
      'PR verification block is '+state.status+'. Compare test counts, retired checks and the latest commit.')
    try{
      const root=process.cwd(),remote=prRemote(root,facts.url)
      if(!remote || git(root,'rev-parse','--verify','refs/remotes/'+remote+'/'+facts.base)!==base)throw Error()
    }catch{flags.push('Local PR target is unverified. Use host evidence for these exact commits.')}
    if(facts.autoCompleteSetBy && !facts.completionOptions)flags.push('Azure completion settings are unverified.')
  }
  const overlap=overlaps(process.cwd(),base,head)
  const reviewers=roles.map(role=>{
    const pair=routes[role]?.[risk]
    if(!/^(haiku|sonnet|opus)\/(low|medium|high|xhigh|max)$/.test(pair))throw Error('Invalid reviewer route.')
    const [model,effort]=pair.split('/')
    const scope=role==='reviewer'?'general review':role.replace(/-reviewer$/,'')+' review'
    return {subagent_type:'delivery:'+role,model,effort,description:'PR '+scope,
      prompt:'Risk: '+risk+'\nRead this guide first using Read: '+JSON.stringify(guide)+
        '\nStandalone read-only PR '+scope+'. Target '+base+', source '+head+
        '. Use only the supplied snapshot and verified context. Report concrete introduced defects with file:line, impact and a reproducing check. Flag gaps. No edits or external actions. '+inputScope+' '+operations+
        '\nValidate PR claims against the exact diff and supplied evidence. Separate required CI from live deployment and local passes. Report any missing proof. Consolidate related documentation corrections in the same file with one check per finding. Check acceptance coverage for each criterion before assessing existing suite results. For each generated output check producer evidence and complete paired outputs. For a reopened review, verify the previously checked commit and any later export changes against the current head. Use existing browser and test evidence only. Never start a server or test. Report missing evidence. Return one verdict immediately when done. Never wait for another assignment.'+
        (flags.length?' '+flags.join(' '):'')+
        (overlap.matches.length?' Potential overlap with other local worktrees. Check integration assumptions on the supplied patch only. Overlap alone is not a defect.':'')+'\n'+[context,...files].join('\n')}
  })
  return {base,head,reviewers,overlaps:overlap,...(metadata.length || flags.length?{flags}:{})}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv[2]==='--help')console.log('review-pr.mjs <target SHA> <source SHA> <risk> <domains> [--pr-facts=<absolute JSON path>] [--criterion=...] [--agreement=...] [--pending=...] [--evidence=...]')
  else try{console.log(JSON.stringify(reviewPlan(...process.argv.slice(2))))}
  catch(error){console.error(error.message);process.exitCode=1}
}
