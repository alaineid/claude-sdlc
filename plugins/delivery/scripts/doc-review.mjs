// Reuse is limited to an adjacent reviewed round and one small edit to a prose
// design note or an added operator evidence step. A primary reviewer always checks the change and the selection.
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {hash} from './store.mjs'
import {reviewedTree} from './tree.mjs'
import {specialists} from './policy.mjs'

const design=/^docs\/(?:(?:superpowers\/specs|design|specs)\/)?[a-z0-9][a-z0-9._-]*\.md$/i
const checklist=/^docs\/(?:[a-z0-9_-]+\/){0,3}(?:[a-z0-9_-]+-)?checklist\.md$/i
// Positive, narrowly bounded grammar for additional evidence reminders.
// Replacements, policy language, commands and changed steps stay full review.
const reminder=/^- (?:\[ \] )?(?:Record|Confirm|Document|Verify) (?:the )?(?:cleanup|verification|rollback|setup|test) (?:outcome|evidence|result|results|of (?:the )?test (?:records|data|fixtures|accounts))\.$/
const restricted=/(?:^|[\/_.-])(?:agents?|claude|readme|instructions?|prompts?|skills?|rules?|polic(?:y|ies)|security|permissions?|release|deploy(?:ment)?|runbook|workflows?|compliance|governance|configuration|codeowners|contributing)(?:$|[\/_.-])/i
const policy=/\b(?:polic(?:y|ies)|instructions?|directives?|approvals?|must|shall|mandatory|privileges?|permissions?|secrets?|credentials?|bypass|authorize[sd]?|grant[sed]*|override[sd]?|disable[sd]?|ignore[sd]?|skip(?:ped)?|always|never)\b/i
const security=/\$ref|\b(?:secur\w*|auth\w*|access|role\w*|admin\w*|owners?|passwords?|tokens?|claims?|actor\w*|users?|members?|groups?|staff|tenants?|guests?|managers?|reviewers?|allow\w*|refus\w*|den(?:y|ied)|delete\w*|nested|writes?|identity|privacy|sign[ -]?in|login)\b/i
const ui=/\b(?:ui|ux|screen\w*|page\w*|button\w*|portal|layout|keyboard|labels?|accessibility|dialog\w*|focus|navigation|click\w*|hyperlinks?|browser\w*|desktop|mobile|form\w*|message\w*|display\w*|render\w*|typography)\b/i

function fingerprints(root,path){
  const file=join(root,path)
  const stat=lstatSync(file)
  if(!stat.isFile() || (stat.mode&0o111) || stat.size>48*1024 || realpathSync(file)!==file)return
  const text=readFileSync(file,'utf8')
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]|^(?:---|\s*(?:```|~~~))/m.test(text))return
  const lines=text.split(/\r?\n/)
  if(lines.length>500)return
  // Keep only digests and affected roles, never a second copy of the document.
  return lines.map(line=>{
    const prose=line.replace(/`[$\w.-]+`/g,'identifier')
    const sensitive=line.length>650 || !/^(?:- |\d+\. )?[\p{L}\d]/u.test(line) ||
      /[`{}<>\[\]|\\]|:\/\/|\$\(|\s{4}|(?:^|\s)(?:npm|sudo|curl|git|bash|node|run|execute|deploy)\s/i.test(prose) || policy.test(line)
    return {digest:hash(line),reminder:reminder.test(line),sensitive,security:security.test(line) || /\b[A-Z]{3,}\b/.test(line),ui:ui.test(line)}
  })
}

export function approvedNote(run,csv,reason,inputs){
  const {verification:v,manifest,repairs}=run
  if(reason!=='required' || run.workflowVersion<7 || !run.candidate.head || run.phase!=='review' ||
    !inputs || manifest.reviewInputs!==inputs || v?.hold || v?.fullMutations || v?.reusedReviewers?.length ||
    repairs?.length!==1 || !repairs[0].before || (!design.test(repairs[0].path) && !checklist.test(repairs[0].path)) || restricted.test(repairs[0].path))return
  const roles=run.required.filter(role=>role!=='tester')
  const approved=csv?.split(',')??(v.final?v.reviewers:undefined)
  if(roles.length<2 || approved?.length!==roles.length || !roles.every(role=>approved.includes(role)))return
  try {
    const {path,id,before}=repairs[0]
    const lines=fingerprints(run.root,path)
    if(lines)return {path,id,before,lines,approved}
  }catch { /* Unsupported files require fresh review by every role. */ }
}

export function reviewNote(p,run,prior){
  const v=run.verification
  const note=prior?.approvedNote
  const repair=run.repairHistory?.at(-1)
  if(!note || v.changedPaths?.length!==1 || v.changedPaths[0]!==note.path || run.repairs ||
     !repair?.evidence || repair.id!==note.id || repair.path!==note.path || repair.before!==note.before ||
     prior.reviewInputs!==run.manifest.reviewInputs || prior.token===run.candidate.token)return
  try {
    const lines=fingerprints(run.root,note.path)
    if(!lines)return
    if(checklist.test(note.path)){
      const count=lines.length-note.lines.length
      if(count<1 || count>3)return
      let i=0
      for(const line of lines){
        if(note.lines[i]?.digest===line.digest)i++
        else if(!line.reminder)return
      }
      if(i!==note.lines.length)return
      // Primary, security, data and independent verification remain mandatory.
      const reused=note.approved.filter(role=>[specialists.ui,specialists.api,specialists.concurrency,specialists.performance].includes(role))
      if(!reused.length)return
      reviewedTree(p,run)
      Object.assign(v,{reviewReuse:'docs',reviewNow:note.approved.filter(role=>!reused.includes(role)),
        reusedReviewers:reused,reuseFrom:prior.token,reusedLines:count})
      return
    }
    if(lines.length!==note.lines.length)return
    const affected=[]
    for(const [i,line] of lines.entries()){
      const before=note.lines[i]
      if(line.digest!==before.digest)affected.push(before,line)
    }
    if(!affected.length || affected.length>12 || affected.some(line=>line.sensitive))return
    // Include both sides of every edit. Keep any specialist whose scope is
    // unclear, including all data, concurrency, API and performance reviews.
    const reused=note.approved.filter(role=>
      (role===specialists.ui && !affected.some(line=>line.ui)) ||
      (role===specialists.security && !affected.some(line=>line.security)))
    if(!reused.length)return
    reviewedTree(p,run)
    Object.assign(v,{reviewReuse:'docs',reviewNow:note.approved.filter(role=>!reused.includes(role)),
      reusedReviewers:reused,reuseFrom:prior.token,reusedLines:affected.length})
  }catch { /* An uncertain tree cannot reduce the required review. */ }
}

// A checklist can be a large Markdown table. Line focus is guidance only,
// including on blockers. It never transfers an approval, verdict or test.
function checklistLines(root,path){
  const file=join(root,path)
  const stat=lstatSync(file)
  if(!stat.isFile() || stat.size>1024*1024 || realpathSync(file)!==file || (stat.mode&0o111))return
  const text=readFileSync(file,'utf8')
  if(/[\x00\ufffd]/.test(text))return
  const lines=text.split(/\r?\n/)
  if(lines.length>10000)return
  return lines.map(line=>hash(line).slice(0,24))
}
export function checklistBefore(run){
  const first=run.repairs?.[0]
  if(!first?.before || !checklist.test(first.path) || run.verification?.fullMutations ||
    run.repairs.some(r=>r.path!==first.path || r.before!==first.before))return
  try{
    const lines=checklistLines(run.root,first.path)
    if(lines)return {path:first.path,lines}
  }catch{ /* Unknown scope stays broad. */ }
}
export function checklistFocus(run,prior){
  const v=run.verification
  const before=prior.checklist
  if(!before || v.changedPaths?.length!==1 || v.changedPaths[0]!==before.path ||
    !v.focus?.length || prior.reviewInputs!==run.manifest.reviewInputs)return
  try{
    const lines=checklistLines(run.root,before.path)
    if(!lines || lines.length!==before.lines.length)return
    const changed=[]
    for(let i=0;i<lines.length;i++)if(lines[i]!==before.lines[i])changed.push(i+1)
    if(changed.length && changed.length<=8)v.checklistDelta={path:before.path,lines:changed}
  }catch{ /* Never narrow an uncertain comparison. */ }
}
