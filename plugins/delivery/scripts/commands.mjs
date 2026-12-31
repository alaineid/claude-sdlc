// Build literal invocations for the coordinator. Never run their contents.
import {fileURLToPath,pathToFileURL} from 'node:url'
import {basename,dirname} from 'node:path'
const syntax={
  start:'<kind> <session> <tier> <scope> <domains> --delegate [--ticket=...] <goal> <criteria...>',
  resume:'<kind> <session> [id]',
  handoff:'<id>',
  report:'<id>',
  'ticket-recovery':'<id> <absolute JSON path> --session=<session>',
  ticket:'<id> <ticket URL> <category> [--access=...] [--merge-state=... [--on-merge]] [candidate states...]',
  source:'<id> <ticket URL> <absolute scratch path>',
  acceptance:'<id> <ticket URL or request> <R keys|check or live|outcome> ...',
  receipt:'<id> <R key> <URL> <reference> <observation>',
  policy:'<id> <mode> <policy source> <required PR build names...>',
  'push-hold':'<id> <R keys...>',
  dependency:'<id> <R key> <required or followup> <reference> <summary>',
  agreement:'<id> <R key> <summary>',
  bootstrap:'<id> <target>',
  'bootstrap-confirm':'<id>',
  design:'<id>',
  note:'<id> <summary>',
  stage:'<id> <stage>',
  add:'<id> <requirement> [--design]',
  baseline:'<id> <failure id or manual> <summary>',
  protect:'<id> <relative paths...>',
  generate:'<id> <generator command> <output paths...> [--removes=<path> ...]',
  implement:'<id> <handoff> [literal commands...]',
  gates:'<id> <additional registered commands...>',
  requires:'<id> <G key> <prerequisite files...>',
  dispatch:'<id> <role|reviewers|developers> <risk> <assignment> [--gate=<registered command> ...] [--to=<id>] [--with-tester with reviewers] [--repair=<F id> for one developer]',
  verify:'<id> <domains> [--full | --reuse-tests=<roles>] [--next=<risk> [--with-tester]]',
  coverage:'<id> <candidate> <R1|test|file and case> ...',
  final:'<id> <candidate> <reviewers> <gate commands in order...> [--next=<risk> [--to=<tester id>]]',
  hold:'<id> <candidate> <reason> [R key]',
  stray:'<id> <candidate> <new untracked file or folder ...>',
  revise:'<id> <candidate> <blocker, required or optional> <summary> [path|anchor|fix|check ...] [--next=<risk>]',
  disposition:'<id> <candidate> <gap id> <disposition> <evidence>',
  defer:'<id> <R key> <reason>',
  withdraw:'<id> <R key>',
  rebind:'<id> <candidate> <G key> <command> <reason>',
  retry:'<id> <candidate> <G key> <changed prerequisite> [corrected command]',
  retarget:'<id> <ready F id> <path|anchor|fix|check> [--next=<risk>]',
  extend:'<id> <path|anchor|fix|check ...> [--next=<risk>]',
  resolved:'<id> <F id> <observation> [<F id> <observation> ...] [--next=<risk>]',
  postcheck:'<id> <kind> <name> <R keys> <scope> [--expect-rejection] [--retry] --session=<session>',
  prepublish:'<id> <candidate> <approvers> <one evidence row per R...> [--pr-remote=<name>]',
  'pr-agent':'<id>',
  'pr-text':'<id> <--agent, --fallback=unavailable, --fallback=invalid or quoted PR-ORDER preview> [--template=<absolute file>]',
  'pr-sync':'<id> <absolute PR facts JSON path>',
  'pr-options':'<id> <absolute PR facts JSON path> <capture, restore or verify> <authorized Azure actor ID>',
  link:'<id> <PR URL> <target branch> <full source commit SHA> [--pr-facts=<absolute JSON path>] [--monitor=manual|native]',
  monitor:'<id> <native, manual or auto> [--session=...]',
  sync:'<id> <kind> <PR URL> <base> <head> <status> <merge SHA> <ISO merge time> --session=<session>',
  postresult:'<id> <kind> <attempt> <source SHA> <merge SHA> <status> <reference> <observation> --session=<session>',
  reopen:'<id> <reason> [path|anchor|fix|check ...] [--next=<risk>]',
  'ci-result':'<id> <head> <PR URL> <base> <name|status|reference ...>',
  finish:'<id> <candidate or verified PR head> <approvers> <evidence rows...> [--pr-remote=<name>]'
}
export function help(key){
  return key && Object.hasOwn(syntax,key)?{usage:'run.mjs '+key+' '+syntax[key]}:
    {usage:'run.mjs <operation> --help',operations:syntax,more:'See workflow.md for checkpoint prerequisites and additional operations.'}
}
export const quote=s=>"'"+s.replaceAll("'","'\\''")+"'"
export function nodeCommand(script,...args){
  return ['node',quote(fileURLToPath(new URL(script,import.meta.url))),...args.map(quote)].join(' ')
}
export function ciAdvice(run){
  if(run.phase!=='ci-pending' || !run.pr || run.mergedAt)return
  const policy=run.ci?.deploymentOnly && !run.ci.suites?.length?
    'Use --required=name|status|reference for each required policy or --no-required-builds=<verified policy reference>.':
    'Use name|status|reference in policy order.'
  return 'After a project watcher, immediately record the verified head with ci-result '+run.id+' '+run.pr.head+' '+quote(run.pr.url)+' '+quote(run.pr.base)+'. '+policy+
    ' Quote each row. A reconciled watcher already records results. Before recommending merge, follow prRefresh on the open PR and require pr-sync verified.'
}
export function reconcileCommand(run){
  if(run.phase==='ci-pending' && ['github','azure'].includes(run.pr?.host))
    return nodeCommand('./ci-watch.mjs',run.kind,run.id,run.pr.url,'--reconcile',run.session,run.pr.head)
}
export function livePlan(run,checks){
  if(run.scope==='local'||!checks||run.pr)return
  const ids=checks.rows.filter(row=>['LIVE','CI+LIVE'].includes(row.status)&&
    !run.postChecks?.some(c=>c.status==='PENDING'&&c.rows.includes(row.id))).map(row=>row.id)
  if(!ids.length)return
  return {before:'Register deployment-dependent checks before prepublish. Replace the scope with the verified environment and expected observation. For a refusal add --expect-rejection before --session.',
    rows:ids.map(id=>({id,command:nodeCommand('./run.mjs','postcheck',run.id,run.kind,'deploy-'+id,id,
      run.criteria[Number(id.slice(1))-1],'--session='+run.session)}))}
}
export function prepare(mode,...args){
  if(mode==='unittest'){
    const [python,file,...filters]=args
    if(!/^(?:\/?[\w.+-]+\/)*python(?:3(?:\.\d+)?)?$/.test(python)||python.startsWith('-')||
      python.split('/').includes('..')||!file||!/^[\w./-]+\.py$/.test(file)||
      file.startsWith('-')||file.split('/').includes('..')||filters.some(x=>!/^[\w.]+$/.test(x)))throw Error('Use unittest <python> <test-file.py> [case names...]')
    // Keep the validated interpreter and flags visible to CI-only and suite capture checks.
    return [python,'-m','unittest','discover','-s',quote(dirname(file)),'-p',quote(basename(file)),...filters.flatMap(x=>['-k',quote(x)])].join(' ')
  }
  if(mode==='azure-versions'){
    const [provider,type,...rest]=args
    if(rest.length||!/^Microsoft\.[\w.]+$/.test(provider)||!type||!/^[\w/-]+$/.test(type))throw Error('Supply provider namespace and resource type.')
    return 'az provider show --namespace '+quote(provider)+' --query '+quote("resourceTypes[?resourceType=='"+type+"'].apiVersions[]")+' -o json'
  }
  if(mode==='url'&&args.length===1&&/^https:\/\/[\w.-]+\/[^\s\x00-\x1f]+$/.test(args[0]))return quote(args[0])
  throw Error('Prepare unittest, azure-versions or url. Inspect the output before use.')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(prepare(...process.argv.slice(2)))}
  catch(e){console.error(e.message);process.exitCode=1}
}
