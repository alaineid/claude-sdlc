// Never execute, approve or log commands. Normalize supported searches and
// same-directory status reads only after checking the operation and scope.
import {readFileSync,statSync,lstatSync,writeFileSync,realpathSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {coordinatorSearch,handbackProblem} from './discovery.mjs'
import {nativeFilter,checkoutList} from './globs.mjs'
import {discoveryRoles} from '../scripts/policy.mjs'
import {commandProblem,fetchProblem,monitorProblem,sameStatus} from './commands.mjs'
import {project} from '../scripts/store.mjs'
import {publicationProblem} from './publication.mjs'
import {scopeShell,shellReady} from './shell.mjs'
import {similarPaths} from './similar.mjs'
import {segments} from '../scripts/gate-equivalence.mjs'
import {implementing,reviewing,pendingFollowup} from './invocation.mjs'
import {capacityRead,evidenceRead,finalGitRead,supportRead,inspectionRead} from './evidence.mjs'

const azureCreate='Check for a matching PR first. For creation use az repos pr create with explicit organization, project, repository, source and target, and --draft false. Read back the PR before any retry.'
const discover='An input path is missing. Use Glob first. If Glob is unavailable use inspect.mjs paths from the worktree root or a scoped directory listing. Use Grep or Read on the discovered paths. Check all intended inputs before drawing conclusions.'
const outputFilter=/(?: +2>\/dev\/null)?(?: +\| +(?:(?:head|tail)(?: +(?:-n +|-)\d{1,4})?|cut +-c *\d*-\d+|wc +-l|sort(?: +-[urn]+)?|uniq(?: +-c)?))*$/
const quote='Quote the complete filter value, for example --include="*.ts". If this role lacks Grep, use inspect.mjs search with a quoted filter. Check paths with inspect.mjs paths first.'

function missing(cwd,path,link=false) {
  if(!path || path.startsWith('~') || path.split('/').includes('..'))return false
  try {
    const stat=link?lstatSync:statSync
    stat(isAbsolute(path)?path:join(cwd,path))
  } catch(e) {return e.code==='ENOENT'||e.code==='ENOTDIR'}
  return false
}

// Name what is absent and where the same path exists in this checkout, so the
// next call can be the right one. Runs only for a call that is refused.
const absent=(cwd,paths)=>{
  const near=paths.length===1?similarPaths(cwd,paths[0]):[]
  return discover+' Missing: '+JSON.stringify(paths.slice(0,8))+'.'+(near.length?' Tracked here: '+JSON.stringify(near)+'.':'')
}

function search(input,cwd) {
  if(typeof input.path==='string' && missing(cwd,input.path))return absent(cwd,[input.path])
  if(typeof input.pattern!=='string')return
  // Ignore escaped punctuation and character classes. Leave complex patterns to Grep.
  const p=input.pattern.replace(/\\[^\n]|\[[^\]\n]*\]/g,m=>m==='\\n'?'\n':' ')
  if(/\(\?<?[!=]/.test(p))return 'Grep does not support lookaround. Search the positive terms first and inspect their context.'
  if(/(^|[^\\])(?:\\\\)*\\[1-9]/.test(input.pattern))return 'Grep does not support backreferences. Match the terms independently and inspect their context.'
  if(!input.multiline && p.includes('\n'))return 'Use multiline: true for a cross-line Grep pattern or search one line at a time.'
}

// Only recognize simple, literal arguments. Decline to interpret compound shell
// syntax, expansions, escapes outside quotes or arbitrary executable options.
function shell(command,cwd,inspection) {
  if(typeof command!=='string'||command.length>16384)return
  if(command.includes('--test-shard=') && /\]\s*=\s*\$!/.test(command) && /\bwait\s+\$\w+\[/.test(command))
    return 'Launch each test shard in its own background Bash call and collect its exit status via completion notifications. Shell PID arrays vary across shells.'
  if(/[\r\n]/.test(command))return
  if(/^\s*stat\s+-f\s+['"]?%/.test(command))return 'The stat -f format varies between BSD and GNU. Use inspect.mjs stat <relative paths> for checkout timestamps or read existing evidence.'
  if(/(?:^|[;&]\s*)az +devops +invoke\b/i.test(command) && / --area[ =]git\b/i.test(command) &&
     / --resource[ =]pullrequests\b/i.test(command) && / --http-method[ =]post\b/i.test(command))
    return azureCreate
  if(/^\s*az +pipelines +build +list\b.* +--query-order(?:=| )/.test(command) ||
     (/^\s*az +devops +invoke\b/.test(command) && / --area[ =]test\b/.test(command) &&
      / --resource[ =]runs\b/.test(command) && /buildUri=/i.test(command) && !/runId=/i.test(command)))
    return 'Use ci-watch.mjs with --evidence for the current PR policy build and its published test runs. See ci.md. Do not infer the build from queue order.'
  if(!/^\s*(?:grep|rg|ls|cat|node|sed|cp|npm)\s/.test(command))return
  const words=[]
  const token=/\s+|'([^']*)'|"((?:[^"\\$\x60]|\\[^\n])*)"|[^\s'"\\$\x60;&|<>()#]+/y
  let i=0, word='', started=false, unsafe=false, filter=false
  while(i<command.length){
    const part=token.exec(command)
    if(!part)return filter?quote:undefined
    i=token.lastIndex
    if(/^\s/.test(part[0])){
      if(started)words.push(word)
      word='';started=false
      continue
    }
    started=true
    if(part[1]!==undefined)word+=part[1]
    // Inside double quotes the shell removes a backslash only before these.
    else if(part[2]!==undefined)word+=part[2].replace(/\\(["\\$\x60])/g,'$1')
    else {
      word+=part[0]
      if(/[*?[\]{}]/.test(part[0])){
        const attached=/^--(?:test-name-pattern|include|exclude|glob)=/.test(word)
        // The prepared shell passes an unmatched attached filter on literally.
        if(!attached || !inspection?.globs)unsafe=true
        if(attached && !inspection?.globs)filter=true
      }
      if(word.startsWith('~'))unsafe=true
    }
  }
  if(started)words.push(word)
  const [tool,...args]=words
  if(filter && ['node','grep','rg'].includes(tool))return quote
  if(unsafe)return
  // npm exec can resolve a package via --prefix while ESLint still sees
  // paths from the original cwd. Flag only a concrete, verifiable mismatch.
  if(tool==='npm' && args[0]==='--prefix' && args.slice(2,5).join(' ')==='exec -- eslint'){
    const dir=args[1],path=args.at(-1)
    if(!path.startsWith('-') && !isAbsolute(path) && /\.[cm]?[jt]sx?$/.test(path) &&
      dir && !isAbsolute(dir) && !dir.startsWith('~') && !dir.split('/').includes('..') &&
      !/[\[*?{}]/.test(dir+path) && missing(cwd,path) && !missing(join(cwd,dir),path))
      return 'The ESLint input exists only under the package. Run npm exec from the package working directory. Rebind a registered gate before running the corrected command.'
  }
  if(tool==='sed' && args[0]==='-i' && args[1]==='-e')
    return 'In-place sed flags vary by platform. Use Edit for owned files or request a scoped fixture change.'
  if(tool==='cp' && /^-(cR|Rc)$/.test(args[0]))
    return 'Use a portable copy such as cp -R for an authorized fresh scratch directory. Verify the destination and required inputs first.'
  if(tool==='cat'||tool==='ls'){
    if(tool==='ls' && (args[0]==='-lT' && args[1] && !/^\d+$/.test(args[1]) ||
        args[0]==='-l' && args[1]==='-D' && args[2]?.includes('%')))
      return 'Use inspect.mjs stat <relative paths> for checkout timestamps or plain ls -l on confirmed paths. Timestamp flags differ between GNU and BSD tools.'
    const paths=args.filter(arg=>arg!=='-' && !/^-[alhnd]+$/.test(arg))
    if(paths.some(arg=>arg.startsWith('-')))return
    return gone(paths,paths.filter(arg=>missing(cwd,arg,tool==='ls')))
  }
  if(tool!=='grep'&&tool!=='rg')return
  if(tool==='grep' && args.some(arg=>/^-\w*E\w*$/.test(arg)||arg==='--extended-regexp') &&
     args.some(arg=>/(?:^|[^\\])(?:\.|\[\^[^\]\n]{1,32}\])\{0,(?:[5-9]\d|\d{3,})\}/.test(arg)))
    return 'Large wildcard context ranges can exceed grep complexity limits. Search only the central terms with native Grep, then use Read on matching lines or -C for context.'
  let expression=false,options=true
  const positional=[]
  for(let j=0;j<args.length;j++){
    const arg=args[j]
    if(options && arg==='--'){options=false;continue}
    if(!options||!arg.startsWith('-')){positional.push(arg);continue}
    if(arg==='-e'||arg==='--regexp'){expression=true;j++;continue}
    if(/^(?:-[ABCmg]|--glob|--max-columns|--include|--exclude)$/.test(arg)){j++;continue}
    if(/^(?:-[ABCm]\d+|--(?:glob|include|exclude|exclude-dir)=.+|--no-heading)$/.test(arg))continue
    if(tool==='grep'?/^-[rRnEiIFwlHhsvxoca]+$/.test(arg):/^-[nFiwlHsvxoc]+$/.test(arg))continue
    return
  }
  if(!expression)positional.shift()
  if(inspection?.quoting){
    for(const path of positional){
      if(!path || path.startsWith('~'))return discover
      try {statSync(isAbsolute(path)?path:join(cwd,path))} catch {return discover}
    }
  }else{
    const lost=positional.filter(path=>missing(cwd,path))
    // Beside -e an unmarked word may be a second pattern, not a path.
    if(expression && lost.length)return absent(cwd,lost)+' With -e, mark every expression with its own -e.'
    const problem=gone(positional,lost)
    if(problem)return problem
  }
  if(inspection && positional.length && !positional.includes('-'))inspection.search=true

  // The tool still reads every path that exists. Refuse only when none does.
  // Otherwise name the absent ones, even if the command hides its own errors.
  function gone(paths,lost){
    if(!lost.length)return
    if(lost.length===paths.length || !inspection)return absent(cwd,lost)
    inspection.absent=lost
  }
}

// Local evidence for a tester. Each form is an explicit read-only allowlist,
// optionally followed by a filter that only shortens the output.
async function registered(run,command,cwd){
  const {gateId,equivalentGate}=await import('../scripts/checks.mjs')
  return !!run.work?.gates?.includes(gateId(command,run.root,cwd)) || equivalentGate(run,command,cwd)!==-1
}
// Returns true, a specific reason to refuse, or false for anything else. A
// registered check is never a plain read, whatever filter follows it.
async function readOnly(run,command,cwd,inspection){
  const plain=command.replace(outputFilter,''),probe={globs:inspection.globs}
  if(await registered(run,command,cwd) || await registered(run,plain,cwd))return false
  const reason=shell(plain,cwd,probe)
  if(reason)return reason
  inspection.absent??=probe.absent
  return !!probe.search || inspectionRead(plain) || finalGitRead(run,plain) || supportRead(plain)
}

// Narrow fallback for the shell's unquoted --include=*.ext mistake.
// Preserve every byte outside complete literal filter arguments. Never change
// an expression, option argument, expansion, command chain or unknown flag.
function quotedSearch(command){
  const tool=/^\s*(grep|rg)\s/.exec(command)?.[1]
  if(!tool || /[\x00-\x08\x0a-\x1f\x7f]/.test(command))return
  const token=/\s+|'[^']*'|"(?:[^"$\x60\\]|\\[.()|+?*[\]{}^bswd-])*"|[\w./@%:,=+*?-]+/y
  const filter=tool==='grep'?/^(--(?:include|exclude)=)(\*[\w.*?-]*)$/:/^(--glob=)(\*[\w.*?-]*)$/
  let text='',end=0
  while(end<command.length){
    const part=token.exec(command)?.[0]
    if(!part)return
    end=token.lastIndex
    if(/^\s/.test(part)){text+=part;continue}
    if(end<command.length && !/\s/.test(command[end]))return
    if(/^['"]-/.test(part) || part==='--' || /^-(?:[eABCmg]|-(?:regexp|include|exclude|glob|max-columns))$/.test(part))return
    const match=filter.exec(part)
    if(!match && /[*?]/.test(part) && !/^['"]/.test(part))return
    text+=match?match[1]+'"'+match[2]+'"':part
  }
  if(text!==command)return text
}

// Guard only recognizable whole-suite invocations in clearly named scratch
// mutation directories. Unknown runners keep their own project-specific rules.
function mutationSuite(command){
  const invocation=command.split(/[>|;]/,1)[0].trim()
  if(!/(?:^|\/)(?:scratchpad|tmp|temp)\/(?:[^\s]*\/)?(?:mut|mutants?|mutations?)(?:[-_/\s'"]|$)/i.test(invocation))return false
  const runner=invocation.split('&&').at(-1).trim()
  if(/^dotnet test(?:\s|$)/.test(runner))
    return !/\s(?:--filter|--test-case-filter|--class|--method|--treenode-filter|--filter-class|--filter-method)(?:\s|=)/.test(runner)
  if(/^(?:mono\s+)?\S*xunit\.console\.exe\s+\S+\.dll\b/i.test(runner))
    return !/\s-(?:method|class|namespace|trait)\s+\S/i.test(runner)
  return /^(?:npm test|npm run test|pnpm test|yarn test|node --test|pytest|cargo test|go test \.\/\.\.\.)$/.test(runner)
}

// Catch obvious, unregistered full checks during the focused tester assignment.
// Leave custom scripts and filtered selections to the explicit project gate list.
function broadCheck(command){
  const cmd=command.split('&&').at(-1).trim().replace(/\s+/g,' ')
  if(/^(?:npm|pnpm|yarn) (?:--prefix (?:\S+|"[^"]+"|'[^']+') )?(?:run )?(?:test(?::ci)?|bench(?:mark)?|typecheck|check|build)$/.test(cmd))return true
  if(/^(?:pytest|python[\d.]* -m (?:pytest|unittest discover)|cargo test|go test \.\/\.\.\.|node --test)$/.test(cmd))return true
  if(/^(?:\S*\/)?dotnet test(?: |$)/.test(cmd))return !/ --(?:filter|test-case-filter|class|method|treenode-filter|filter-class|filter-method)(?: |=)/.test(cmd)
  return false
}

// This module handles exactly one hook call. Share only project discovery,
// never a review verdict or a file digest, between guards in this call.
const verifyBy=performance.now()+12000
const projects=new Map()
function checkout(cwd){
  if(!projects.has(cwd))projects.set(cwd,{...project(cwd),verifyBy})
  return projects.get(cwd)
}

// The shared slot directory contains receipts for other sessions. The
// scheduler alone reports this session's batches and remaining capacity.
function slotAccess(input){
  return /\.claude\/delivery-v1\/test-slots(?:[/'"\s]|$)/.test(input.command??input.path??input.pattern??input.file_path??'')
}

function reviewCleanup(command){
  for(const [words] of segments(command)){
    let i=0
    while(/^(?:env|command|exec|[A-Za-z_]\w*=.*)$/.test(words[i]))i++
    if(!/(?:^|\/)git$/.test(words[i++]))continue
    while(words[i]?.startsWith('-')){
      if(['-c','-C','--git-dir','--work-tree','--namespace','--config-env'].includes(words[i++]))i++
    }
    if(words[i]==='restore')return true
    if(words[i]==='clean'){
      const args=words.slice(i+1)
      if(!args.slice(0,args.includes('--')?args.indexOf('--'):args.length).some(arg=>arg==='--dry-run'||/^-[dfiqxX]*n[dfiqxXn]*$/.test(arg)))return true
    }
  }
}

async function workPolicy(event){
  const inspection={globs:event.tool_name==='Bash' && shellReady(event.session_id,event.cwd)}
  const decision=await decide(event,inspection)
  if(!inspection.absent || typeof decision==='string' || decision?.permissionDecision==='deny')return decision
  return {...decision,additionalContext:[decision?.additionalContext,'These inputs do not exist, so this result covers only the others: '+
    JSON.stringify(inspection.absent.slice(0,8))+'. Do not read that as no match.'].filter(Boolean).join(' ')}
}

async function decide(event,inspection){
  const {cwd,session_id,agent_type:role,tool_name,tool_input}=event
  const bash=tool_name==='Bash'
  const native=tool_name==='Glob'||tool_name==='Grep'
  let filter=native?nativeFilter(tool_name,tool_input):undefined
  const reason=bash?shell(tool_input.command,cwd,inspection):
    tool_name==='Grep'?search(tool_input,cwd):tool_name==='Glob' && missing(cwd,tool_input.path)?absent(cwd,[tool_input.path]):undefined
  if(role && reason && reason!==quote)return reason
  const fallback=role?(reason || (filter?'Use one simple glob per search outside an active checkpoint.':undefined)):undefined
  if(!session_id || (bash && typeof tool_input.command!=='string'))return fallback
  try {
    const {active,sessionRun}=await import('../scripts/store.mjs')
    const p=checkout(cwd)
    const run=reason===azureCreate?sessionRun(p,session_id):active(p).find(r=>r.session===session_id && r.workflowVersion>=2)
    if(run?.phase==='complete' && (run.pr || run.scope==='local'))return fallback
    if(!run && pendingFollowup(event,p)){
      const stop='Start a new checkpoint for the explicit follow-up before changing files or publishing. Preserve the previous run.'
      if(['Edit','Write','MultiEdit','NotebookEdit'].includes(tool_name))return stop
      if(bash){
        const {coordinatorWrite}=await import('../scripts/generated.mjs')
        if(coordinatorWrite({root:p.root,delegation:true},{...event,agent_type:undefined,agent_id:undefined}) ||
          /\bgit\b[^;&|\n]*\s(?:add|commit|push|apply|merge|rebase)\b/.test(tool_input.command))return stop
      }
    }
    const isolated=!run && (reviewing(event) || implementing(event))
    if(!run && !isolated)return fallback
    if((run?.coordinated||isolated) && ['Bash','Read','Grep','Glob'].includes(tool_name) && slotAccess(tool_input))
      return 'Use the tester’s scheduler result. Never poll or inspect the shared slot directory.'
    if(bash && /^\s*node\s+(?:"[^"]*\/schedule\.mjs"|'[^']*\/schedule\.mjs'|\S*\/schedule\.mjs)\s/.test(tool_input.command) && reviewing(event))
      return 'Standalone PR review is read-only. Never reserve test capacity or start suites.'
    if(bash && reviewing(event)){
      const {solutionExport}=await import('../scripts/generated.mjs')
      if(solutionExport(tool_input.command) || reviewCleanup(tool_input.command))
        return 'Standalone PR review is read-only. Inspect the existing diff without exporting or restoring files.'
      if(/\brun\.mjs["']?\s+["']?(?:pr-sync|pr-options|pr-text|pr-agent|link|ci-result|prepublish|finish|ticket-recovery|postcheck|postresult|monitor|sync|receipt)\b/.test(tool_input.command) ||
         /\bci-watch\.mjs\b.*--reconcile\b/.test(tool_input.command))
        return 'Standalone PR review is read-only. Do not prepare or refresh an implementation PR.'
      const {testInvocation}=await import('../scripts/test-policy.mjs')
      if(testInvocation(tool_input.command) || /^Support:\s/.test(tool_input.description??'') && !supportRead(tool_input.command) && !inspectionRead(tool_input.command) ||
         /(?:^|[;&|]\s*)\s*(?:node|python[\d.]*|ruby|perl|bash|sh)\s+(?:--input-type=\S+\s+)?(?:-[ec]|--eval)\b/.test(tool_input.command))
        return 'Standalone PR review is read-only. Use the supplied evidence. Never run tests or inline scripts.'
    }
    if(bash)scopeShell(session_id,p.root)
    if(bash){
      const problem=fetchProblem(tool_input.command) || monitorProblem(tool_input.command,cwd) || commandProblem(tool_input.command,cwd,(text,dir)=>{
        const probe={globs:inspection.globs},found=shell(text,dir,probe)
        inspection.absent??=probe.absent
        return found
      })
      if(problem)return problem
    }
    const status=bash && !reason && event.permission_mode!=='auto' && sameStatus(tool_input.command,cwd)
    if(!run && status)return {updatedInput:{...tool_input,command:status}}
    // Standalone review has no implementation checkpoint. Apply the same
    // bounded native filter conversion without granting tool permissions.
    if(!run)return reason || (typeof filter==='string'?filter:filter?{updatedInput:filter}:fallback)
    if(bash || run.protectedPaths?.length){
      const {generatedWrite,observeExportStart}=await import('../scripts/generated.mjs')
      const stop=generatedWrite(run,cwd,tool_name,tool_input)
      if(stop)return stop
      if(bash && (run.exportPlan || /export|unpack/i.test(tool_input.command))){
        try{observeExportStart(p,run,event)}catch{} // Missing evidence is checked at review.
      }
    }
    if(run.delegation && !role && !event.agent_id){
      const {coordinatorWrite}=await import('../scripts/generated.mjs')
      const reason=coordinatorWrite(run,event)
      if(reason)return reason
    }
    if(['Edit','Write','MultiEdit','NotebookEdit'].includes(tool_name))return
    if(tool_name==='SubagentHandback')return handbackProblem(run,role,tool_input.message)
    if(reason && reason!==quote)return reason
    if(typeof filter==='string' && tool_name==='Glob' && realpathSync(cwd)===p.root && checkoutList(tool_input,cwd))filter=undefined
    if(typeof filter==='string')return filter
    let updatedInput=filter
    if(filter)event={...event,tool_input:filter}
    if(status && run.workflowVersion>=7 && !run.verification?.hold){
      const {gateId,equivalentGate}=await import('../scripts/checks.mjs')
      const reserved=run.work?.gates?.length && [tool_input.command,status].some(cmd=>
        run.work.gates.includes(gateId(cmd,p.root,cwd)) || equivalentGate(run,cmd,cwd)!==-1)
      if(!reserved){
        updatedInput={...tool_input,command:status}
        event={...event,tool_input:updatedInput}
      }
    }
    if(reason===quote){
      // Search only. Permit a literal exclusion and/or a bounded head,
      // optionally suppressing stderr. Validate the producer separately.
      const suffix=/(?: +2>\/dev\/null)?(?: +\| +grep +-v +[\w.][\w.-]{0,80})? +\| +head +(?:-n +|-)[1-9]\d{0,2}$/.exec(tool_input.command)?.[0]??''
      const command=quotedSearch(tool_input.command.slice(0,tool_input.command.length-suffix.length))
      if(!command || run.workflowVersion<7 || run.verification?.hold)return quote
      inspection.quoting=true
      const invalid=shell(command,cwd,inspection)
      if(invalid || !inspection.search)return invalid||quote
      const corrected=command+suffix
      if(suffix)inspection.search=false
      if(run.work?.gates?.length){
        const {gateId,equivalentGate}=await import('../scripts/checks.mjs')
        if([tool_input.command,corrected].some(cmd=>run.work.gates.includes(gateId(cmd,p.root,cwd)) ||
          equivalentGate(run,cmd,cwd)!==-1))return 'Do not change a registered check. Ask the coordinator to rebind its quoted filter.'
      }
      updatedInput={...tool_input,command:corrected}
      event={...event,tool_input:updatedInput}
    }
    const decision=await policyForRun(p,run,event,inspection)
    if(!updatedInput || typeof decision==='string' || decision?.permissionDecision)return decision
    // Nested brace groups fail in ripgrep. Let Claude check the equivalent
    // flat filter in every mode. Shell rewrites still require a fresh call.
    if(event.permission_mode==='auto' && !filter)return quote
    return {...decision,updatedInput}
  }catch {return fallback}
}

async function policyForRun(p,run,event,inspection){
  const {cwd,session_id,agent_id,agent_type:role,tool_input:{command}}=event
  const {hash}=await import('../scripts/store.mjs')
  let focused=false
  if(event.tool_name==='Bash'){
    if(run.coordinated && command.includes('schedule.mjs') && capacityRead(run,command)){
      if(role!=='delivery:tester')return 'The final tester owns scheduling. Await the existing result without launching another wait.'
      if(event.tool_input.run_in_background && /--wait['"]?\s*$/.test(command))
        return 'Run the schedule once in foreground with timeout 120000. Use background only for the actual suites.'
    }
    if(run.testPolicy?.mode==='ci-only'){
      const {testInvocation,liveTarget}=await import('../scripts/test-policy.mjs')
      if(testInvocation(command) && !liveTarget(run,event))return 'Tests are CI-only in this project. Use permitted static checks, then the PR policy build. For an explicitly authorized external live case see ci.md for the required environment, mapped row and named test.'
    }
    if(!run.verification?.fullMutations && role && mutationSuite(command))
      return 'Use the focused regression selection for this scratch mutation. Check the clean control first. Keep required suites on the actual candidate.'
    if(/xunit\.console/i.test(command)){
      const {runnerProblem}=await import('../scripts/runner.mjs')
      const problem=runnerProblem(p,run,event)
      if(problem)return problem
    }
    const tester=role==='delivery:tester'
    if(run.workflowVersion>=3 && tester){
      if(run.verification?.hold)return 'Confirmed blocker on this candidate. Start no further checks. Return the evidence collected so far to the coordinator.'
      if(['ci-verified','deployment-pending'].includes(run.phase)){
        // A registered check stays closed here, even one that only reads.
        const evidence=await readOnly(run,command,cwd,inspection)
        if(evidence===true || evidence===false && evidenceRead(run,command) && !await registered(run,command,cwd))return
        if(evidence)return evidence
        return 'Only read the verified PR and recorded build IDs with the matching host CLI, or local evidence with one plain git status, diff, show, log or grep command. Use git -c core.fsmonitor=false. Return missing evidence to the coordinator. No scripts, tests or compound commands.'
      }
      if(run.phase!=='review')return 'Wait for the coordinator to freeze a new candidate before testing.'
    }
    if(run.work?.gates.length || tester && run.exactTester && run.verification?.final){
      const {gateId,equivalentGate,reserve,validateGate}=await import('../scripts/checks.mjs')
      const key=run.workflowVersion>=3?gateId(command,p.root,cwd):hash(command.trim())
      const index=run.work.gates.indexOf(key)
      if(index===-1){
        const equivalent=equivalentGate(run,command,cwd)
        if(equivalent!==-1)return 'G'+(equivalent+1)+' belongs to the independent tester, including reporting variants. Use the registered command and its saved output. Ask the coordinator for retry only after a changed prerequisite.'
      }
      if(index!==-1){
        if(!tester)return 'G'+(index+1)+' belongs to the independent tester. Run a focused check instead or report the required exception to the coordinator.'
        if(run.workflowVersion>=3){
          if(!run.verification?.final)return 'Wait for final approval before starting G'+(index+1)+'. Report focused results now.'
          const name='G'+(index+1)
          if(run.workflowVersion>=5){
            try {validateGate(command,p.root,name,cwd)}
            catch(error){return error.message+' Return the missing prerequisite before retrying.'}
          }
          try {
            const reason=reserve(p,run,index,event)
            if(reason)return reason
          } catch {return 'Cannot reserve this gate. Check the local delivery checkpoint before retrying.'}
        }
      }
      if(index===-1 && tester && run.workflowVersion>=5 && run.verification.final){
        // A validated literal file search is evidence collection. Check exact
        // gates and equivalent commands first. Shell expressions still need review.
        if(capacityRead(run,command))return
        const evidence=await readOnly(run,command,cwd,inspection)
        if(evidence)return evidence===true?undefined:evidence
        // Approval can overtake a tester that started beside the reviewers.
        const {finishing}=await import('../scripts/early-tester.mjs')
        focused=finishing(p,run,agent_id)
        const {testInvocation,liveTarget}=await import('../scripts/test-policy.mjs')
        if(!focused && testInvocation(command) && !liveTarget(run,event))
          return 'Only registered final tests may run now. Never relabel a test as Support: or repeat focused runs. Return any gap to the coordinator.'
        // The description never authorizes anything. Only the command counts.
        if(!focused)return 'This command does not match a registered final check. Use the exact G command or report the gap for rebind. Collect evidence with one plain grep, ls, cat or read-only git command, or with Read. In git name HEAD or a commit ID, put paths after --, and add --no-ext-diff --no-textconv to a patch if a converter is configured. Use --no-filters with hash-object. Support: cannot authorize scripts or a retry.'
      }
    }
    if(tester && run.workflowVersion>=3 && (!run.verification.final || focused) && !run.verification.fullMutations && broadCheck(command))
      return 'Defer broad checks until final. Return the command to the coordinator for registration and use a focused selection during review.'
  }
  if(!role && !agent_id && run.timeline?.at(-1)?.stage==='discovery'){
    const {progress}=await import('../scripts/rounds.mjs')
    return coordinatorSearch(p,run,event,progress(run).budget)
  }
  if(!role || !agent_id)return
  if(role==='delivery:developer' && run.workflowVersion>=4){
    const {inspectionLimit}=await import('./inspection.mjs')
    const notice=inspectionLimit(p,run,event)
    if(notice || event.tool_name!=='Bash')return notice
  }
  const {progress}=await import('../scripts/rounds.mjs')
  const {budget}=progress(run)
  if(budget?.discovery && discoveryRoles.includes(role.slice(9))){
    const {discoveryLimit}=await import('./inspection.mjs')
    const notice=discoveryLimit(p,run,event,budget)
    if(notice)return notice
  }
  if(!budget?.reassess)return
  // Atomic, content-free marker. No repeated prompts, timer or background process.
  const key=hash(JSON.stringify([session_id,agent_id,budget.stage,budget.start]))
  try {writeFileSync(join(p.dir,run.id+'.reminder-'+key),'',{flag:'wx',mode:0o600})}
  catch {return}
  return {additionalContext:'Delivery '+budget.stage+' has reached its '+budget.limitSeconds/60+
    ' minute review point. Reassess remaining work now. Reuse verified inputs, drop optional probes and report blockers. Keep all mandatory checks and do not interrupt active work.'}
}

async function preflight(event){
  const {agent_type:role,tool_input:input,tool_name:tool,cwd,session_id}=event
  if(!input||typeof cwd!=='string'||!isAbsolute(cwd))return
  if(tool==='Bash' && session_id && typeof input.command==='string' &&
    /\b(?:gh\w* pr|glab mr|az repos pr)\b/.test(input.command)){
    try{
      const decision=publicationProblem(event,checkout(cwd))
      if(decision)return decision
    }catch{return 'Verify PR identity and publication state before proceeding.'}
  }
  if(tool==='Bash' && typeof input.command==='string' && /\bgit\b/.test(input.command)){
    const {prematureGit}=await import('./git.mjs')
    const reason=prematureGit(input.command,cwd,session_id,!!role || !!event.agent_id,event,checkout,reviewing)
    if(reason)return reason
  }
  if(tool==='Read' && session_id && slotAccess(input))return workPolicy(event)
  if(['Edit','Write','MultiEdit','NotebookEdit'].includes(tool) && session_id)return workPolicy(event)
  // Include the coordinator only for a matching run in this session and checkout.
  if(!role && !event.agent_id && session_id && ['Bash','Grep','Glob'].includes(tool))return workPolicy(event)
  if(typeof role!=='string'||!role.startsWith('delivery:'))return
  const routes=JSON.parse(readFileSync(new URL('../routes.json',import.meta.url)))
  if(!Object.hasOwn(routes,role.slice(9)))return
  if(tool==='Read' && typeof input.file_path==='string' && missing(cwd,input.file_path))return absent(cwd,[input.file_path])
  if(tool==='Read' && (role==='delivery:reviewer' || role.endsWith('-reviewer') ||
     role==='delivery:developer' && /\.(?:patch|diff)$/i.test(input.file_path))){
    const decision=role==='delivery:developer'?await workPolicy(event):undefined
    if(typeof decision==='string'||decision?.permissionDecision)return decision
    const {reviewRead}=await import('./review-read.mjs')
    const page=reviewRead(cwd,input)
    if(!page)return decision
    if(decision?.additionalContext)page.additionalContext+=' '+decision.additionalContext
    return page
  }
  if(tool==='Grep'||tool==='Glob')return workPolicy(event)
  if(tool==='SubagentHandback' || tool==='Bash' || ((role==='delivery:developer' || discoveryRoles.includes(role.slice(9))) &&
    tool==='Read'))return workPolicy(event)
}

const event=JSON.parse(readFileSync(0,'utf8'))
if(event.agent_type?.startsWith('delivery:')){
  const {observeWorker}=await import('../scripts/workers.mjs')
  observeWorker(event)
}
const result=await preflight(event)
if(result){
  const output=typeof result==='string'?{permissionDecision:'deny',permissionDecisionReason:result}:result
  console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',...output}}))
}
