// Repository rules can restrict work. They never supply commands or permissions.
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {basename,join,relative,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {validTask,nativeTranscript,exportCompletion} from './native-task.mjs'
import {segments} from './gate-equivalence.mjs'
import {git,hash,snapshot} from './store.mjs'
import {fromTarget} from './tree.mjs'

function literal(path){
  return typeof path==='string' && path.length<=512 && /^[\w./ @+{}-]+$/.test(path) &&
    path.split('/').every(p=>p.trim() && !['.','..','.git'].includes(p.toLowerCase()))
}
export function detectProtected(root){
  const result=new Set()
  for(const name of ['CLAUDE.md','AGENTS.md']){
    const file=join(root,name)
    const stat=lstatSync(file,{throwIfNoEntry:false})
    if(!stat?.isFile() || stat.size>512*1024)continue
    for(const line of readFileSync(file,'utf8').split(/\r?\n/)){
      if(!/\b(?:never|do not|don't|must not)\s+(?:manually |directly |hand[- ])?(?:edit|modify|change)\b/i.test(line))continue
      for(const [,path] of line.matchAll(/\x60(?:\.\/)?([\w.@+-]+(?:\/[\w.@+-]+)*)\/(?:\*\*)?\x60/g))
        if(literal(path))result.add(path)
    }
  }
  return [...result]
}
export function protect(run,paths){
  const roots=paths.map(s=>s?.replace(/\/$/,''))
  if(!roots.every(literal))throw Error('Use literal checkout-relative generated paths.')
  run.protectedPaths=[...new Set([...(run.protectedPaths??[]),...roots])]
}
function covered(run,path){
  const value=path.toLowerCase()
  return run.protectedPaths?.some(root=>value===root.toLowerCase() || value.startsWith(root.toLowerCase()+'/'))
}
function solutionExport(command){
  for(const [words] of segments(command)){
    const [bin,...argv]=words
    if(argv.some(arg=>arg==='--help'||arg==='-h'))continue
    if(/^pac(?:\.exe)?$/i.test(basename(bin)) && argv[0]==='solution' && /^(?:export|unpack)$/i.test(argv[1]))return true
    const script=/^(?:pwsh|powershell)(?:\.exe)?$/i.test(basename(bin))?argv.find(s=>/\.ps1$/i.test(s)):bin
    if(script && /^export[-_]unpack(?:[-_][\w.-]+)?\.ps1$/i.test(basename(script)))return true
  }
}
export function generatedWrite(run,cwd,tool,input,declaring=false,project){
  if(tool==='Read' || tool==='Glob' || tool==='Grep')return
  if(tool==='Bash'){
    const cmd=input.command
    if(/\brun\.mjs["']?\s+generate\s/.test(cmd) && /\|(?!\|)/.test(cmd))
      return 'Run generate alone. A pipe can hide a failed declaration. Check exportPlan.key and the exact path list before starting the producer.'
    if(!declaring && run.exportPlan?.producer!==hash(cmd) && solutionExport(cmd))
      return 'Use generate before a solution export. Confirm exportPlan.key and every expected protected path. Run only the exact planned producer.'
    if(run.exportFailure && hash(cmd)===run.exportFailure.producer)
      return 'Export declaration failed. Correct protect and generate before starting the producer.'
    if(run.exportPlan && hash(cmd)!==run.exportPlan.producer &&
      cmd.split(/\s*(?:&&|\|\||[\n;|])\s*/).some(s=>hash(s.trim())===run.exportPlan.producer))
      return 'Run the exact planned generator alone, in the foreground. Do not hide export status with a pipeline.'
  }
  if(!run.protectedPaths?.length)return
  const origin=cwd
  cwd=realpathSync(cwd)
  const inside=(file,dir=cwd)=>{
    if(!file)return false
    const target=resolve(dir,file)
    if(covered(run,relative(run.root,target)))return true
    // Match alternate checkout spellings such as /var and /private/var.
    if(origin!==cwd && covered(run,relative(origin,target)))return true
    try{return covered(run,relative(run.root,realpathSync(target)))}catch{return false}
  }
  const stop='Generated output is protected. Use the project producer and verify the whole export. Report unrelated drift without trimming it.'
  if(tool!=='Bash')return inside(input.file_path??input.notebook_path)?stop:undefined
  if(run.exportPlan && hash(input.command)===run.exportPlan.producer){
    if(input.run_in_background || cwd!==run.root || run.phase==='review')
      return 'Run the planned generator in the foreground from the checkout root before review.'
    try{
      if(project && lstatSync(receipt(project,run)+'.pending',{throwIfNoEntry:false}))
        return 'The original export was backgrounded. Wait for its result. Never start a duplicate producer.'
      const state=current({root:run.root,git:true},run)
      if(JSON.stringify(state)!==JSON.stringify(run.exportPlan.before))
        return 'Generated files changed after planning. Reconcile drift before a new export.'
    }catch{return 'Cannot verify generated files before export. Inspect the checkout.'}
  }
  return shellWrite(input.command,cwd,inside,stop)
}

// Literal destinations only. A match can restrict an edit, never permit one.
function shellWrite(command,cwd,check,stop){
  // Only expand simple absolute scratch assignments with a single definition.
  // Never evaluate a shell expression. Treat the body of a quoted literal
  // cat heredoc as data while checking its destination and subsequent commands.
  const vars=new Map()
  const prefix=command.match(/^(?:[ \t]*[A-Za-z_]\w*=\/[\w./@+-]+[ \t]*[;\n])+/)?.[0]??''
  for(const m of prefix.matchAll(/([A-Za-z_]\w*)=(\/[\w./@+-]+)/g)){
    if(command.match(new RegExp('\\b'+m[1]+'=','g')).length===1 && !m[2].split('/').includes('..'))vars.set(m[1],m[2])
  }
  command=command.replace(/(^|[;\n])([ \t]*cat[ \t]+>>?[ \t]*[^\n<;&|]+)[ \t]*<<[ \t]*'([A-Za-z_]\w*)'[ \t]*\n(?:[^\n]*\n)*?\3(?=\n|$)/g,'$1$2')
  const inside=file=>check(file?.startsWith("'")?file.replace(/'/g,''):file?.replace(/^\$(?:\{(\w+)\}|(\w+))(?=\/|$)/,(s,a,b)=>vars.get(a||b)??s),cwd)
  for(const part of command.match(/(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\.|[^\n;&|'"\\])+/g)??[]){
    const argv=(part.match(/(?:'[^']*'|"[^"]*"|[^\s'">]|>>?)+/g)??[]).map(s=>s.replace(/['"]/g,''))
    const [bin,...args]=argv
    if(!bin)continue
    if(bin==='cd' && args[0])cwd=resolve(cwd,args[0])
    for(const match of part.matchAll(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|>>?\s*("[^"]+"|'[^']+'|[^\s]+)/g))
      if(match[1] && inside(match[1].replace(/"/g,'')))return stop
    const tool=basename(bin)
    if(tool==='git' && args[0]==='checkout' && args[1]==='-b' && !args.includes('--'))continue
    if(['cp','install','rsync'].includes(tool)){
      if(inside(args.at(-1)))return stop
    }else if((/^(?:mv|rm|rmdir|touch|tee|truncate|chmod|unlink)$/.test(tool) ||
        (/^(?:sed|perl)$/.test(tool) && args.some(s=>/^-\w*i/.test(s))) ||
        (tool==='git' && args.some(s=>/^(?:restore|checkout|rm|clean|mv)$/.test(s)))) && args.some(inside))return stop
  }
}

export function coordinatorWrite(run,event){
  if(!run.delegation || event.agent_id || event.agent_type)return
  const {tool_input:input,tool_name:tool}=event
  const stop='Delegate checkout changes to delivery:developer. Keep coordinator evidence and PR drafts in private scratch outside the checkout.'
  const cwd=realpathSync(event.cwd)
  function inside(file,dir=cwd){
    if(!file || file.startsWith('-'))return false
    let target=resolve(dir,file)
    try{target=realpathSync(target)}catch{
      try{target=join(realpathSync(resolve(target,'..')),basename(target))}catch{}
    }
    const path=relative(run.root,target)
    return path!=='..' && !path.startsWith('../') && path!=='.git' && !path.startsWith('.git/')
  }
  if(['Edit','Write','MultiEdit','NotebookEdit'].includes(tool))
    return inside(input.file_path??input.notebook_path)?stop:undefined
  if(tool!=='Bash' || !input.command || run.exportPlan?.producer===hash(input.command))return
  if(/^\s*(?:python[\d.]*|node)\s/.test(input.command)){
    for(const match of input.command.matchAll(/(?:Path\(\s*['"]([^'"]+)['"]\s*\)\.write_(?:bytes|text)|(?:writeFile(?:Sync)?|appendFile(?:Sync)?)\(\s*['"]([^'"]+)['"]|open\(\s*['"]([^'"]+)['"]\s*,\s*['"][wax])/g))
      if(inside(match[1]??match[2]??match[3]))return stop
  }
  return shellWrite(input.command,cwd,inside,stop)
}

function changed(p,run,files){
  const paths=Object.keys(files.paths).filter(path=>covered(run,path)).sort()
  // The PR target already holds these exact files. They need no export here.
  const merged=fromTarget(p,run,paths)
  return Object.fromEntries(paths.filter(path=>!merged.has(path)).map(path=>[path,files.paths[path]]))
}
function current(p,run){
  const files={}
  snapshot(p,files)
  return changed(p,run,files)
}
// A prepared PR body is saved only after checkCommit has matched the commit
// to this CI round's reviewed tree. A preview or an unchecked commit cannot
// retire an export. Also handle checkpoints reopened before this support.
export function keepCheckedCommit(run){
  const last=run.ci?.history?.at(-1),text=run.publicationText
  if(!last || last.pr || last.checkedHead || !text?.token || text.token!==last.local?.token ||
     !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(text.head) || !/^[a-f0-9]{64}$/.test(text.payload))return
  last.checkedHead=text.head
  if(!run.exportPlan)return
  last.exportPlan=run.exportPlan
  last.exportHistory=run.exportHistory
  delete run.exportHistory
  delete run.exportPlan
}
export function planExport(p,run,command,paths){
  const roots=paths.filter(path=>path?.startsWith('--protect=')).map(path=>path.slice(10))
  paths=paths.filter(path=>!path?.startsWith('--protect='))
  const prior=run.exportPlan
  if(prior){
    const state=current(p,run)
    const file=receipt(p,run)
    const pending=lstatSync(file+'.pending',{throwIfNoEntry:false})
    const proof=lstatSync(file,{throwIfNoEntry:false})
    // Re-plan a failed or unlaunched export only after restoring its exact inputs.
    const sealed=proof?.isFile() && !JSON.parse(readFileSync(file,'utf8')).problem
    if(sealed || pending && !proof || JSON.stringify(state)!==JSON.stringify(prior.before)){
      const digest=validateProof(p,run,state)
      run.exportHistory=[...(run.exportHistory??[]),{key:prior.key,paths:prior.paths,producer:prior.producer,digest}]
    }
    delete run.exportPlan
  }
  for(const earlier of run.exportHistory??[]){
    if(!paths.some(path=>earlier.paths.includes(path)))continue
    // A reviewed correction may regenerate its own declared set. The prior
    // receipt and every file outside this plan remain mandatory.
    if(!run.previous || earlier.producer!==hash(command??'') || !earlier.paths.every(path=>paths.includes(path)))
      throw Error('Overlapping generated outputs. Preserve earlier sets. A reviewed correction needs the same producer and complete set.')
  }
  if(roots.length)protect(run,roots)
  const uncovered=paths.filter(path=>literal(path) && !covered(run,path))
  if(uncovered.length)throw Error('Use protect or --protect=<generated-directory> for generated files before export. Uncovered output: '+uncovered[0])
  const invalid=paths.find(path=>!literal(path))
  if(invalid!==undefined)throw Error('Invalid generated path. Use literal checkout-relative filenames with no traversal or wildcard patterns.')
  delete run.exportFailure
  if(!p.git || !command || command.length>2000 || /[;&|<>$\x60\x00-\x1f]/.test(command) ||
    !/\b(?:export|generate|build|pack|unpack|sync|generatecode|codegen)(?:[._-]|\b)/i.test(command) ||
    /^(?:\S*\/)?(?:cp|mv|rm|sed|tee|git|install|rsync|touch|echo|printf)\s/.test(command.trim()) ||
    generatedWrite(run,p.root,'Bash',{command},true) || !paths.length ||
    paths.some(path=>!literal(path) || !covered(run,path)))
    throw Error('Declare one literal project generator command and its exact protected output files before export.')
  const before=current(p,run)
  const known=new Set((run.exportHistory??[]).flatMap(plan=>plan.paths))
  const drift=Object.keys(before).filter(path=>!known.has(path) && !paths.includes(path))
  if(drift.length)throw Error('Unexpected generated files before export: '+drift.slice(0,5).join(', '))
  run.exportPlan={key:randomBytes(10).toString('hex'),producer:hash(command),paths:[...new Set(paths)].sort(),before}
}
function receipt(p,run){
  return join(p.dir,run.id+'.export-'+run.exportPlan.key)
}
// Only an exact foreground launch may supply evidence. Claude can promote
// that launch to a background task when a message arrives.
export function observeExport(p,run,event){
  const plan=run.exportPlan
  if(!plan || run.phase==='review' || hash(event.tool_input.command)!==plan.producer ||
    event.tool_input.run_in_background || realpathSync(event.cwd)!==p.root)return
  const r=event.tool_response
  if(r?.backgroundTaskId){
    const job={session:event.session_id,taskId:r.backgroundTaskId,path:r.backgroundOutputPath,
      transcript:event.transcript_path,tool:event.tool_use_id,start:Date.now()}
    if(job.session!==run.session || !job.tool || !validTask(job.taskId,job.path) || !nativeTranscript(job.session,job.transcript))
      return 'Cannot bind the promoted export to a native task. Do not rerun or reset the baseline.'
    writeFileSync(receipt(p,run)+'.pending',JSON.stringify(job),{mode:0o600,flag:'wx'})
    return 'Claude moved the export to the background. Wait for '+job.taskId+' completion. The next verify or generate checks the original receipt. Do not repeat it.'
  }
  if(lstatSync(receipt(p,run)+'.pending',{throwIfNoEntry:false}))return 'Wait for the original export task.'
  return seal(p,run,current(p,run))
}
function seal(p,run,result){
  const plan=run.exportPlan,prior=new Set((run.exportHistory??[]).flatMap(e=>e.paths))
  const extras=[...new Set([...Object.keys(result),...Object.keys(plan.before)])].filter(path=>
    !plan.paths.includes(path) && (!prior.has(path) || result[path]!==plan.before[path]))
  const missing=plan.paths.filter(path=>!result[path] || result[path]===plan.before[path])
  const problem=extras.length?'Unexpected generated files: '+extras.slice(0,5).join(', '):
    missing.length?'Missing or unchanged generated files: '+missing.slice(0,5).join(', '):undefined
  const path=receipt(p,run)
  if(!lstatSync(path,{throwIfNoEntry:false}))
    writeFileSync(path,JSON.stringify({problem,digest:hash(JSON.stringify(result))}),{mode:0o600,flag:'wx'})
  return problem?problem+'. Stop and report drift. Never trim the export.':'Verify the full generated diff and paired outputs.'
}
function validateProof(p,run,actual){
  const plan=run.exportPlan,file=receipt(p,run),history=run.exportHistory??[]
  const known=new Set([...history.flatMap(e=>e.paths),...plan.paths])
  const extra=Object.keys(actual).filter(path=>!known.has(path))
  if(extra.length)throw Error('Unexpected generated files: '+extra.slice(0,5).join(', ')+'. Report drift without trimming.')
  for(const prior of history){
    const path=join(p.dir,run.id+'.export-'+prior.key)
    if(!lstatSync(path,{throwIfNoEntry:false})?.isFile() || JSON.parse(readFileSync(path,'utf8')).digest!==prior.digest)
      throw Error('Missing or stale earlier export receipt. Preserve the complete export history.')
  }
  if(!lstatSync(file,{throwIfNoEntry:false}) && lstatSync(file+'.pending',{throwIfNoEntry:false})?.isFile()){
    const job=JSON.parse(readFileSync(file+'.pending','utf8'))
    const end=exportCompletion(job)
    for(const path of plan.paths){
      const stat=lstatSync(join(p.root,path),{throwIfNoEntry:false})
      if(!stat?.isFile() || stat.ctimeMs>end+1)throw Error('Missing or changed output after background completion: '+path)
    }
    seal(p,run,actual)
  }
  if(lstatSync(file,{throwIfNoEntry:false})?.isFile()){
    const proof=JSON.parse(readFileSync(file,'utf8'))
    if(proof.problem)throw Error(proof.problem+'. Reconcile and plan a fresh export.')
    if(proof.digest===hash(JSON.stringify(actual)))return proof.digest
  }
  throw Error('Missing or stale generated export evidence. Stop, reconcile drift and use generate before a fresh project export.')
}
export function verifyGenerated(p,run,files,candidate){
  keepCheckedCommit(run)
  if(run.exportFailure)throw Error('Export declaration failed. Correct the paths and run generate successfully before verification.')
  if(!p.git || !run.protectedPaths?.length)return
  const actual=changed(p,run,files)
  const names=Object.keys(actual)
  const checked=run.ci?.history?.findLast(entry=>entry.pr || entry.checkedHead)?.checkedHead
  if(checked && checked!==candidate.head){
    try{git(p.root,'merge-base','--is-ancestor',checked,candidate.head)}
    catch{throw Error('The verified export commit is no longer on this branch. Reconcile the reviewed history before verification.')}
  }
  const base=checked??run.ci?.previousPR?.head??run.baseline?.head
  if(base && base!==candidate.head &&
    git(p.root,'diff','--name-only','--no-renames','-z',base,candidate.head,'--').split('\0').some(path=>covered(run,path)))
    throw Error('Generated files were committed before verification. Check the original export and branch.')
  if(!names.length && !run.exportPlan)return
  if(run.exportPlan)return validateProof(p,run,actual)
  throw Error('Missing or stale generated export evidence. Stop, reconcile drift and use generate before a fresh project export.')
}
