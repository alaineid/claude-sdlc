import {pendingFollowup,reviewing} from './invocation.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {discoveryScope,missingWorker,assignment,assignmentLine} from '../scripts/delegation.mjs'
import {reviewProblem} from '../scripts/review-context.mjs'
import {briefProblem} from './discovery.mjs'
import { specialists } from '../scripts/policy.mjs'
import {canPrepare} from '../scripts/pr-assistant.mjs'
import { active,project,sessionRun,usage } from '../scripts/store.mjs'
import { parallelRepairs,readyRepairs,recordLaunch,repairProgress } from '../scripts/repairs.mjs'
import { gateId,equivalentGate } from '../scripts/checks.mjs'
import { ready } from '../scripts/lifecycle.mjs'
import { sourceStatus } from '../scripts/tester-source.mjs'
import {testerProblem} from '../scripts/final-assignment.mjs'
import {recordTester} from '../scripts/early-tester.mjs'
import {workerRole} from '../scripts/workers.mjs'
import { checkCIPrompt } from '../scripts/ci-handoff.mjs'

const guides = {
  'pr-assistant': 'pr',
  analyst: 'design', architect: 'design', diagnostician: 'debugging',
  developer: 'verification', tester: 'verification', reviewer: 'review',
  ...Object.fromEntries(Object.values(specialists).map(role => [role, 'review']))
}
const deny = permissionDecisionReason => ({ permissionDecision: 'deny', permissionDecisionReason })

// Catch direct assignments before dispatch. A mention in a restriction,
// result or tester handoff is not an instruction. Bash preflight remains authoritative.
function assignedGates(run,prompt){
  const conflicts=new Set()
  const check=command=>{
    if(!command || command.length>2000)return
    let index=run.work.gates.indexOf(gateId(command,run.root))
    if(index===-1)index=equivalentGate(run,command)
    if(index!==-1)conflicts.add('G'+(index+1))
  }
  const bullet=/^\s*(?:[-*]|\d+[.)])\s+/
  let restrictedList=false
  const body=prompt.split(/\r?\n/).slice(2).join('\n')
  for(const raw of body.split(/\r?\n|[.;]\s+(?=[A-Za-z])/)){
    if(restrictedList && bullet.test(raw))continue
    let line=raw.replace(bullet,'').trim()
    if(line.startsWith('Repair:'))line=line.split('|').at(-1).trim()
    const prefix=line.split('`',1)[0].trim()
    const restricted=/\b(?:tester|CI-only|do not|don['’]t|never|skip|avoid|forbidden|previous|already|failed|passed|leave|reserved)\b/i.test(prefix)
    restrictedList=restricted && line.endsWith(':')
    if(!line || restricted || /`\s*(?:is |are |belongs? )?(?:for (?:the )?tester|tester.only|reserved|already ran)/i.test(line))continue
    const action=/\b(?:run|execute|checks?|verify|validate|commands?|build|test|lint)\b/i.test(prefix)
    if(!prefix || action)for(const match of line.matchAll(/`([^`]+)`/g))check(match[1])
    if(line.includes('`'))continue
    line=line.replace(/[.]$/,'')
    check(line)
    if(action){
      const task=line.replace(/^.*?:\s+|^(?:run|execute|check|verify|validate)\s+(?:with\s+)?/i,'')
      if(task!==line)for(const command of task.split(/,\s+/))check(command)
    }
  }
  return [...conflicts]
}

// Complete an omitted effort only on an otherwise matching active route.
// Never grant permission or accept a conflicting explicit setting.
function route({ tool_name, tool_input: input, session_id, cwd }) {
  if(tool_name==='SendMessage' && cwd && session_id){
    // Do not recycle the implementation context for a review fix. Live workers
    // may still receive corrections and stop messages until they hand back.
    const to=input?.to??input?.recipient
    if(!to || (input.type && input.type!=='message'))return
    try {
      const p=project(cwd)
      const run=active(p).find(r=>r.session===session_id && r.workflowVersion>=4)
      if(!run)return
      const entry=usage(p,run.id).find(row=>row.agent===to)
      if(entry?.discoveryScope && (entry.session!==session_id || entry.discoveryScope!==discoveryScope(run)) &&
        !/^(stop|pause|cancel|wait)\b/i.test(input.message??input.content))
        return deny('Discovery has moved on. Dispatch a new worker for the current scope.')
      const problem=briefProblem(run,entry?.role,input.message)
      if(problem)return deny(problem)
      const stale=reviewProblem(run,entry?.role,input.message??input.content,entry,p)
      if(stale)return deny(stale)
      if((entry?.role??workerRole(session_id,to))==='tester'){
        const text=input.message??input.content
        const reason=testerProblem(p,run,text,to) || checkCIPrompt(run,text,true)
        if(reason)return deny(reason)
        // Dispatch names the candidate in every tester continuation. A stop or a question does not.
        if(text?.includes('Current candidate '+run.candidate?.token))
          try{recordTester(p,run,{to})}catch{ /* Its start time still counts. */ }
      }
      if(run.delegation && ['developer','architect'].includes(entry?.role) &&
        entry.assignment!==assignment(run,entry.role) && !/^(stop|pause|cancel|wait)\b/i.test(input.message??input.content))
        return deny('The assignment changed. Use dispatch for a fresh '+entry.role+' on the current scope.')
      if(entry?.role==='developer'){
        const missing=missingWorker(p,run)
        if(missing)return deny(missing)
        const text=input.message??input.content
        if(run.work?.gates?.length && typeof text==='string'){
          const gates=assignedGates(run,'\n\n'+text)
          if(gates.length)return deny(gates.join(', ')+' belong to the independent tester. Use only focused developer checks.')
        }
      }
      if(entry?.role==='developer' && (run.repairs || run.previous || run.phase==='review'))
        return deny('This developer already handed back. Resolve open questions separately. After revise, dispatch a fresh delivery:developer for each ready repair.')
    } catch { /* No matching completed worker. */ }
    return
  }
  if (tool_name !== 'Agent' || typeof input?.subagent_type !== 'string') return
  if (!input.subagent_type.startsWith('delivery:')) return
  const role = input.subagent_type.slice('delivery:'.length)
  if (!Object.hasOwn(guides, role)) return
  if(cwd && session_id && role!=='reviewer' && !role.endsWith('-reviewer') && role!=='pr-assistant' && reviewing({cwd,session_id}))
    return deny('Standalone PR review is read-only. Dispatch only independent reviewers.')

  const path = fileURLToPath(new URL('../superpowers/' + guides[role] + '.md', import.meta.url))
  const guide = 'Read this guide first using Read: ' + JSON.stringify(path)
  const [first, second] = typeof input.prompt === 'string' ? input.prompt.split(/\r?\n/, 2) : []
  const risk = /^Risk: (low|standard|high|escalated)$/.exec(first)?.[1]
  if (!risk) return deny('Retry delivery:' + role + ' with a first line of "Risk: low", "Risk: standard", ' +
    '"Risk: high" or "Risk: escalated". Set model and effort from routes.json for that risk. Use this second line:\n' + guide)

  if(role==='pr-assistant'){
    if(risk!=='low')return deny('PR text and status summaries use Risk: low. Return decisions to the coordinator.')
    try{
      if(!cwd || !session_id || reviewing({cwd,session_id}) || !canPrepare(sessionRun(project(cwd),session_id)))
        return deny('Prepare PR text only after successful finish or prepublish on this publishable run.')
    }catch{return deny('Cannot verify this publication checkpoint.')}
  }
  let pair
  try {
    const routes = JSON.parse(readFileSync(new URL('../routes.json', import.meta.url), 'utf8'))
    pair = routes[role]?.[risk]
  } catch {
    return deny('Cannot read Delivery routes.json. Check the plugin installation.')
  }
  if (typeof pair !== 'string' || !/^(haiku|sonnet|opus)\/(low|medium|high|xhigh|max)$/.test(pair)) {
    return deny('Invalid delivery route. Check routes.json for ' + role + ' at ' + risk + '.')
  }

  const [model, effort] = pair.split('/')
  // Older, still-open sessions can already supply the right absolute path.
  const hasGuide = second === guide || second === 'Guide: read ' + path + ' first.'
  let completeEffort=false
  if(cwd && session_id && input.model===model && input.effort===undefined && hasGuide){
    try{
      completeEffort=reviewing({cwd,session_id})?role==='reviewer'||role.endsWith('-reviewer'):
        !!sessionRun(project(cwd),session_id)?.publicationFlow
    }catch{ /* An unverified call must supply an explicit route. */ }
  }
  if (input.model !== model || (!completeEffort && input.effort !== effort) || !hasGuide) {
    return deny('Retry delivery:' + role + ' with model=' + model + ' and effort=' + effort +
      '. Keep the task body. Use these exact first two prompt lines:\n' + first + '\n' + guide)
  }
  // Only enforce a recorded gate for this session and checkout. A missing
  // checkpoint (including --plan) must not affect unrelated work.
  if (cwd && session_id) {
    let run,p,repairs
    try { p=project(cwd);run = active(p).find(r => r.session === session_id) }
    catch { return { additionalContext: 'Checkpoint unavailable. Verify ticket start evidence in-session before working.' } }
    if(!run && pendingFollowup({session_id},p))return deny('Start a new checkpoint before dispatching follow-up workers.')
    if (run) {
      const line=assignmentLine(run,role)
      if(line && !input.prompt.split(/\r?\n/).includes(line))
        return deny('Use dispatch for the current '+role+' scope. Keep the returned assignment line exactly: '+line)
      if(role==='developer'){
        const missing=missingWorker(p,run)
        if(missing)return deny(missing)
      }
      if(role==='developer' && run.ci && ['ready-to-publish','ci-pending','ci-failed','ci-verified','deployment-pending'].includes(run.phase))
        return deny('Publication has started. For a new correction reopen with the verified failure and exact repair.')
      if(role==='developer' && run.workflowVersion>=4 && run.phase==='review')
        return deny('This candidate is frozen. Confirm the finding and use revise before dispatching a developer.')
      if(role==='developer' && run.workflowVersion>=4 && (run.repairs || run.previous)){
        const repair=repairProgress(run,p)
        const body=input.prompt.split(/\r?\n/).slice(2)
        if(!repair?.current){
          // A criterion added after the last repair still needs its own developer.
          // Verify refuses to freeze without one, so only that scope may pass.
          if(!missingWorker(p,run,true))return deny('No open repair. Refreeze for review before further implementation.')
          if(body.some(line=>/^\s*Repair:/i.test(line)))
            return deny('Every repair is resolved. Assign only the added scope, without a repair line.')
        }else{
          const sets=readyRepairs(run,p)
          const set=sets.find(({ids,prompt})=>body.slice(0,ids.length).join('\n')===prompt)
          if(repair.blocked && (!set || set.ids.includes(repair.current.id)))return deny(repair.blocked)
          const extra=set && body.slice(set.ids.length).some(line=>/^\s*Repair:/i.test(line))
          if(!set || extra || input.prompt.length>2400)
            return deny('Assign only '+sets.map(({ids})=>ids.join('+')).join(' or ')+'. '+
              (!set?'Copy the prompt from dispatch exactly starting on line 3, then give its scope, evidence and focused test.':
                extra?'Give each developer one assignment. Send the others in separate Agent calls.':
                  'This prompt has '+input.prompt.length+' characters. Shorten the text after the repair lines.')+
              ' Keep the entire prompt within 2400 characters. Resolve open questions separately.')
          if(!set.launched && sets.filter(other=>other.launched).length>=parallelRepairs)
            return deny(parallelRepairs+' developers already have repairs. Resolve or replace one before starting '+set.ids.join('+')+'.')
          repairs=set.tasks
        }
      }
      if(role==='developer' && run.workflowVersion>=5 && run.work?.gates?.length){
        const gates=assignedGates(run,input.prompt)
        if(gates.length)return deny(gates.join(', ')+' belong to the independent tester. Assign only permitted focused checks. If the repair line names a reserved command, retarget its check before dispatch.')
      }
      if(role==='tester'){
        const reason=testerProblem(p,run,input.prompt) || checkCIPrompt(run,input.prompt)
        if(reason)return deny(reason)
        if(run.sourceReview && run.verification){
          const {unregistered,paths}=sourceStatus(project(cwd),run)
          if(unregistered.length)return deny('Register each sanitized original ticket with source before tester dispatch. Check checks.sources.unregistered.')
          if(Object.values(paths).some(path=>!input.prompt.includes(path)))
            return deny('Include every checks.sources.paths file in the tester assignment. Request a full Read of each original ticket before signoff.')
        }
      }
      try { ready(run) }
      catch { return deny('Delivery ticket start is pending. Register every declared ticket, even if active, then follow lifecycle.md and verify each scoped status before dispatch.') }
      const stale=reviewProblem(run,role,input.prompt,undefined,p)
      if(stale)return deny(stale)
      const problem=briefProblem(run,role,input.prompt)
      if(problem)return deny(problem)
      if(repairs)try{recordLaunch(p,run,repairs)}catch{ /* The current repair stays assignable without a receipt. */ }
      if(role==='tester')try{recordTester(p,run,{route:pair})}catch{ /* Final can still continue this tester after its handback. */ }
    }
  }
  const updated=completeEffort?{updatedInput:{...input,effort}}:undefined
  const env = process.env
  if (env.CLAUDE_CODE_EFFORT_LEVEL || env['ANTHROPIC_DEFAULT_'+model.toUpperCase()+'_MODEL'] ||
      (env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE === '1' && env.CLAUDE_CODE_SUBAGENT_MODEL)) {
    return { ...updated, additionalContext: 'A session override may change the requested delivery model or effort. Check /tasks before reporting the effective route.' }
  }
  return updated
}

const output = route(JSON.parse(readFileSync(0, 'utf8')))
if (output) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...output } }))
}
