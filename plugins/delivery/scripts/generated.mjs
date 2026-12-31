// Repository rules can restrict work. They never supply commands or permissions.
import {lstatSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {basename,dirname,join,relative,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {validTask,nativeTranscript,exportCompletion} from './native-task.mjs'
import {segments} from './gate-equivalence.mjs'
import {git,hash,snapshot} from './store.mjs'
import {committed,fromTarget,mergedCleanly} from './tree.mjs'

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
// Hand-written source inside a folder whose other content is exported. The user names
// it in the clone's own Git configuration, which its worktrees share and a checked-out
// branch cannot set. Without a readable setting everything stays protected.
const written=new Map()
function handWritten(root){
  if(!written.has(root)){
    let paths=[]
    try{paths=git(root,'config','--local','--get-all','delivery.handWritten').split('\n').map(s=>s.replace(/\/$/,'')).filter(literal)}
    catch{ /* Unset, unreadable or not a Git checkout. */ }
    written.set(root,paths.map(s=>s.toLowerCase()))
  }
  return written.get(root)
}
// A protected root named at or below a hand-written folder still protects it.
function covered(run,path){
  const value=path.toLowerCase()
  const under=(file,root)=>file===root || file.startsWith(root+'/')
  const roots=(run.protectedPaths??[]).map(root=>root.toLowerCase()).filter(root=>under(value,root))
  if(!roots.length)return false
  const own=handWritten(run.root).filter(root=>under(value,root))
  return roots.some(root=>!own.some(folder=>under(folder,root) && folder!==root))
}
export function solutionExport(command){
  for(const [words] of segments(command)){
    const [bin,...argv]=words
    if(argv.some(arg=>arg==='--help'||arg==='-h'))continue
    if(/^pac(?:\.exe)?$/i.test(basename(bin)) && argv[0]==='solution' && /^(?:export|unpack)$/i.test(argv[1]))return true
    const script=/^(?:pwsh|powershell)(?:\.exe)?$/i.test(basename(bin))?argv.find(s=>/\.ps1$/i.test(s)):bin
    if(script && /^export[-_]unpack(?:[-_][\w.-]+)?\.ps1$/i.test(basename(script)))return true
  }
}
export function generatedWrite(run,cwd,tool,input){
  if(tool==='Read' || tool==='Glob' || tool==='Grep')return
  if(tool==='Bash'){
    const cmd=input.command
    if(/\bconfig\b(?![^;&|\n]*--get)[^;&|\n]*\bdelivery\.handwritten\b/i.test(cmd))
      return 'Only the user can exempt a hand-written folder from generated file protection. Report the blocked path.'
    if(/\brun\.mjs["']?\s+generate\s/.test(cmd) && /\|(?!\|)/.test(cmd))
      return 'Run generate alone. A pipe can hide a failed declaration. Check exportPlan.key and the exact path list before starting the producer.'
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
  return shellWrite(input.command,cwd,inside,stop)
}

// Literal targets of a script's own writes. A computed path stays unknown.
function scriptWrites(text,inside){
  for(const match of text.matchAll(/(?:Path\(\s*['"]([^'"]+)['"]\s*\)\.(?:write_(?:bytes|text)|unlink|rename|touch)|(?:writeFile(?:Sync)?|appendFile(?:Sync)?)\(\s*['"]([^'"]+)['"]|open\(\s*['"]([^'"]+)['"]\s*,\s*['"][wax])/g))
    if(inside(match[1]??match[2]??match[3]))return true
  for(const [,name] of text.matchAll(/\b([A-Za-z_]\w*)\.(?:write_(?:bytes|text)|unlink|rename|touch)\(/g))
    for(const [,file] of text.matchAll(new RegExp('\\b'+name+'\\s*=\\s*(?:\\w+\\.)?Path\\(\\s*[\'"]([^\'"]+)[\'"]','g')))
      if(inside(file))return true
  return false
}
// Separate live text from heredoc bodies that are only data: a file written by
// cat, a Git message, or the program of python or node. This reads just one
// small, unambiguous form: plain ASCII words, closed quotes, simple $NAME values
// and a quoted delimiter. An escape, comment, substitution, expansion, bracket
// or any other heredoc returns nothing, and the older check decides. So does a
// command that can change how later words are read.
const program=/^(?:[A-Za-z_]\w*=[\w.\/:@%+,=-]* +)*(?:[\w.\/@+-]*\/)?(?:python[\d.]*|node)(?: |$)/
const message=/^git(?: +(?:-c +core\.fsmonitor=false|--no-optional-locks|--no-pager))* +(?:commit|tag) /
function plainText(command){
  const token=/'[^']*'|"(?:[^"\\$\x60!]|\$(?=[A-Za-z_]))*"|\$[A-Za-z_]\w*|<<(?:'[A-Za-z_]\w*'|"[A-Za-z_]\w*")(?=[ \t\n;&|>]|$)|\d?>&\d|[;&|\n]|[\w \t.,:=@%+\/~*?>-]+?(?=\d?>&\d|[^\w \t.,:=@%+\/~*?>-]|$)/y
  const programs=[]
  let text='',segment='',pending,pos=0
  while(pos<command.length){
    token.lastIndex=pos
    const part=token.exec(command)?.[0]
    // After > these belong to the redirect and do not end the command.
    if(!part || /^[&|]$/.test(part) && text.endsWith('>'))return
    pos+=part.length
    if(part.startsWith('<<')){
      const tool=segment.trim().replace(/\t/g,' '),file=/^cat +>/.test(tool)
      if(pending || !file && !program.test(tool+' ') && !message.test(tool+' '))return
      pending={name:part.slice(3,-1),file,program:program.test(tool+' '),at:text.length}
    }else if(pending && part.includes('\n')){
      if(part!=='\n' || pending.file && text.slice(pending.at).trim())return
      const start=pos
      for(;;){
        const next=command.indexOf('\n',pos),end=next<0?command.length:next
        if(command.slice(pos,end)===pending.name){
          if(pending.program)programs.push({body:command.slice(start,pos),at:pending.at})
          pos=end
          break
        }
        if(next<0)return
        pos=next+1
      }
      text+='\n'
      segment=''
      pending=undefined
    }else{
      text+=part
      segment=/^[;&|\n]$/.test(part)?'':segment+part
    }
  }
  if(!pending && !/\b(?:function|alias|eval|source|exec|hash|enable|disable|set|setopt|unsetopt|shopt|emulate|autoload|zmodload|trap|coproc|IFS)\b/.test(text))return {text,programs}
}
// Literal destinations only. A match can restrict an edit, never permit one.
function shellWrite(command,cwd,check,stop){
  // Only expand simple absolute scratch assignments with a single definition.
  // Never evaluate a shell expression. Treat the body of a quoted literal
  // cat heredoc as data while checking its destination and subsequent commands.
  const vars=new Map(),plain=plainText(command)
  const prefix=command.match(/^(?:[ \t]*[A-Za-z_]\w*=\/[\w./@+-]+[ \t]*[;\n])+/)?.[0]??''
  for(const m of prefix.matchAll(/([A-Za-z_]\w*)=(\/[\w./@+-]+)/g)){
    if(command.match(new RegExp('\\b'+m[1]+'=','g')).length===1 && !m[2].split('/').includes('..'))vars.set(m[1],m[2])
  }
  const expand=file=>file?.startsWith("'")?file.replace(/'/g,''):file?.replace(/^\$(?:\{(\w+)\}|(\w+))(?=\/|$)/,(s,a,b)=>vars.get(a||b)??s)
  // Follow cd into a scratch variable only when nothing else can change it. The
  // shell sets or ties many other names itself.
  const once=new Map()
  const folder=path=>{
    const name=plain && /^\$(\w+)(?=\/|$)/.exec(path)?.[1]
    if(!name || !vars.has(name) || !/^(?:s|d|sp|out|work|tmp|temp|scratch|evidence|dir)(?:_?dir)?$/i.test(name))return path
    if(!once.has(name))once.set(name,plain.text.match(new RegExp('(?<!\\$)\\b'+name+'\\b','g')).length===1)
    return once.get(name)?expand(path):path
  }
  if(plain)return scanWrites(plain.text,plain.programs,cwd,check,expand,folder)?stop:undefined
  const text=command.replace(/(^|[;\n])([ \t]*cat[ \t]+>[^\n<;&|]+)<<[ \t]*'([A-Za-z_]\w*)'[ \t]*\n(?:[^\n]*\n)*?\3(?=\n|$)/g,'$1$2')
  // A continued line can hold the destination of the line before it.
  if(scanWrites(text,[],cwd,check,expand,folder) ||
    text.includes('\\\n') && scanWrites(text.replace(/\\\n/g,''),[],cwd,check,expand,folder))return stop
}
function scanWrites(command,programs,cwd,check,expand,folder){
  const inside=file=>check(expand(file),cwd),waiting=[...programs]
  for(const {0:part,index} of command.matchAll(/(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\.|[^\n;&|'"\\])+/g)){
    // Check a program from the folder in which it runs.
    while(waiting.length && index+part.length>=waiting[0].at)if(scriptWrites(waiting.shift().body,inside))return true
    const argv=(part.match(/(?:'[^']*'|"[^"]*"|[^\s'">]|>>?)+/g)??[]).map(s=>s.replace(/['"]/g,''))
    const [bin,...args]=argv
    if(!bin)continue
    if(bin==='cd' && args[0])cwd=resolve(cwd,folder(args[0]))
    for(const match of part.matchAll(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|>>?\s*("[^"]+"|'[^']+'|[^\s]+)/g))
      if(match[1] && inside(match[1].replace(/"/g,'')))return true
    const tool=basename(bin)
    // A mode, an edit script or a new branch name is not a file to change.
    if(tool==='chmod')args.splice(0,args.length,...args.filter(s=>!/^(?:[0-7]{3,4}|[ugoa]*[+=-][rwxXst]+)$/.test(s)))
    if((tool==='sed'||tool==='perl') && args.some(s=>/^-(?:\w*i|-in-place)/.test(s))){
      for(let i=0;i<args.length;i++)if(/^-\w*e$/.test(args[i]))args.splice(i+1,1)
      // Without any script option the first word is the script. An attached one
      // such as -e's/a/b/' already holds it, so every word is then a file.
      if(tool==='sed' && !args.some(s=>/^(?:-\w*[ef]|--(?:expression|file)(?:=|$))/.test(s))){
        const words=args.filter(s=>s && !s.startsWith('-'))
        if(words.length>1)args.splice(args.indexOf(words[0]),1)
      }
    }
    if(tool==='git')while(args[0]==='-c' && args[1]==='core.fsmonitor=false' || args[0]==='--no-optional-locks')args.splice(0,args[0]==='-c'?2:1)
    // Claude handles clean and worktree restore. The separate Git gate
    // checks staged restores. Keep checking redirects and adjacent commands.
    if(tool==='git' && args[0]==='checkout' && args[1]==='-b' && !args.includes('--'))continue
    if(['cp','install','rsync'].includes(tool)){
      if(inside(args.at(-1)))return true
    }else if((/^(?:mv|rm|rmdir|touch|tee|truncate|chmod|unlink)$/.test(tool) ||
        (/^(?:sed|perl)$/.test(tool) && args.some(s=>/^-(?:\w*i|-in-place)/.test(s))) ||
        (tool==='git' && args.some(s=>/^(?:checkout|rm|mv)$/.test(s)))) && args.some(inside))return true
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
  if(/^\s*(?:\S*\/)?(?:python[\d.]*|node)\s/.test(input.command) && scriptWrites(input.command,inside))return stop
  return shellWrite(input.command,cwd,inside,stop)
}

function changed(p,run,files){
  const paths=Object.keys(files.paths).filter(path=>covered(run,path)).sort()
  // The PR target already holds these exact files. They need no export here.
  const merged=fromTarget(p,run,paths)
  // Both sides exported these, and Git joined the two without a conflict.
  const joined=mergedCleanly(p,run,paths.filter(path=>!merged.has(path)))
  return Object.fromEntries(paths.filter(path=>!merged.has(path) && !joined.has(path)).map(path=>[path,files.paths[path]]))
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
  if(run.exportReview){
    last.exportReview=run.exportReview
    delete run.exportReview
  }
  if(!run.exportPlan)return
  last.exportPlan=run.exportPlan
  last.exportHistory=run.exportHistory
  delete run.exportHistory
  delete run.exportPlan
}
// The same producer without its final --only options, which limit it to named components.
// Plain names only, so that a shell can never read an extra option or argument into one.
function broader(command){
  return command?.replace(/(?: --only (?:"[\w.@][\w.@/+{}() -]*"|'[\w.@][\w.@/+{}() -]*'|[\w.@][\w.@/+-]*))+$/,'')
}
export function planExport(p,run,command,paths){
  const option=(name,list)=>list.filter(path=>path?.startsWith(name)).map(path=>path.slice(name.length))
  const roots=option('--protect=',paths),removes=[...new Set(option('--removes=',paths))].sort()
  paths=paths.filter(path=>!path?.startsWith('--protect=') && !path?.startsWith('--removes='))
  const prior=run.exportPlan
  if(prior){
    const state=current(p,run)
    const file=receipt(p,run)
    const pending=lstatSync(file+'.pending',{throwIfNoEntry:false})
    const proof=lstatSync(file,{throwIfNoEntry:false})
    // Re-plan a failed or unlaunched export only after restoring its exact inputs.
    const sealed=proof?.isFile() && !JSON.parse(readFileSync(file,'utf8')).problem
    if(sealed || pending && !proof || JSON.stringify(state)!==JSON.stringify(prior.before)){
      const effective=folderOutputs(p,run,state)??prior
      const digest=validateProof(p,{...run,exportPlan:effective},state)
      run.exportHistory=[...(run.exportHistory??[]),{key:prior.key,paths:effective.paths,...(prior.removes?{removes:prior.removes}:{}),producer:prior.producer,base:prior.base,digest}]
    }
    delete run.exportPlan
  }
  const declared=[...paths,...removes]
  const producer=hash(command??''),base=hash(broader(command)??'')
  for(const earlier of run.exportHistory??[]){
    if(!declared.some(path=>earlier.paths.includes(path) || earlier.removes?.includes(path)))continue
    // A reviewed correction may regenerate its own declared set. The prior
    // receipt and every file outside this plan remain mandatory. The same
    // producer with --only may repeat a part. The rest must stay unchanged.
    const same=earlier.producer===producer || (earlier.base??earlier.producer)===base
    const part=producer!==base && earlier.producer!==producer
    // A file that a later export removed is not part of the set any more.
    const whole=earlier.paths.every(path=>declared.includes(path) || literal(path) && !lstatSync(join(p.root,path),{throwIfNoEntry:false}))
    if(!run.previous || !same || !part && !whole)
      throw Error('Overlapping generated outputs. Preserve earlier sets. A reviewed correction needs the same producer and complete set.')
  }
  if(roots.length)protect(run,roots)
  const uncovered=declared.filter(path=>literal(path) && !covered(run,path))
  if(uncovered.length)throw Error('Use protect or --protect=<generated-directory> for generated files before export. Uncovered output: '+uncovered[0])
  const invalid=declared.find(path=>!literal(path))
  if(invalid!==undefined)throw Error('Invalid generated path. Use literal checkout-relative filenames with no traversal or wildcard patterns.')
  delete run.exportFailure
  if(!p.git || !command || command.length>2000 || /[;&|<>$\x60\x00-\x1f]/.test(command) ||
    !/\b(?:export|generate|build|pack|unpack|sync|enable-table|generatecode|codegen)(?:[._-]|\b)/i.test(command) ||
    /^(?:\S*\/)?(?:cp|mv|rm|sed|tee|git|install|rsync|touch|echo|printf)\s/.test(command.trim()) ||
    generatedWrite(run,p.root,'Bash',{command}) || !declared.length ||
    paths.some(path=>!literal(path) || !covered(run,path)))
    throw Error('Declare one literal project generator command and its exact protected output files before export.')
  const absent=removes.find(path=>paths.includes(path) || !lstatSync(join(p.root,path),{throwIfNoEntry:false})?.isFile())
  if(absent)throw Error('Name a file with --removes only when it exists now and the export deletes it: '+absent)
  const before=current(p,run)
  const known=new Set((run.exportHistory??[]).flatMap(plan=>[...plan.paths,...(plan.removes??[])]))
  const drift=Object.keys(before).filter(path=>!known.has(path) && !declared.includes(path))
  if(drift.length)throw Error('Unexpected generated files before export: '+drift.slice(0,5).join(', '))
  run.exportPlan={key:randomBytes(10).toString('hex'),producer,base,paths:[...new Set(paths)].sort(),...(removes.length?{removes}:{}),before}
}
function receipt(p,run){
  return join(p.dir,run.id+'.export-'+run.exportPlan.key)
}
// Execution is Claude's decision. These observations affect evidence only,
// never the command, its arguments or the host's permission prompt.
function launchPath(p,run,event){
  const key=[event.session_id,event.tool_use_id,event.agent_id,event.tool_input.command,run.exportPlan?.key,run.protectedPaths]
  return join(p.dir,run.id+'.launch-'+hash(JSON.stringify(key)))
}
function implicitReceipt(p,run){
  return join(p.dir,run.id+'.solution-'+hash(JSON.stringify([run.protectedPaths,run.ci?.history?.length])))
}
function standaloneSolution(cmd){
  // A pipe or second command can hide a failed producer.
  return !/[;&|<>$`\n\r]/.test(cmd) && solutionExport(cmd)
}
export function observeExportStart(p,run,event){
  const input=event.tool_input,cmd=input.command
  if(!p.git || !run.protectedPaths?.length || run.phase==='review' || input.run_in_background ||
     !event.tool_use_id || event.session_id!==run.session || realpathSync(event.cwd)!==p.root)return
  const plan=run.exportPlan
  if(plan?hash(cmd)!==plan.producer:!standaloneSolution(cmd))return
  const state=current(p,run)
  if(plan?JSON.stringify(state)!==JSON.stringify(plan.before):Object.keys(state).length)return
  writeFileSync(launchPath(p,run,event),'1',{flag:'wx',mode:0o600})
}
function observedStart(p,run,event){
  return lstatSync(launchPath(p,run,event),{throwIfNoEntry:false})?.isFile()
}
function implicitExport(p,run,event){
  if(!p.git || !run.protectedPaths?.length || !event.tool_use_id || event.tool_response?.backgroundTaskId ||
     !standaloneSolution(event.tool_input.command) || !observedStart(p,run,event))return
  const state=current(p,run)
  if(!Object.keys(state).length)return
  const proof={digest:hash(JSON.stringify(state)),producer:hash(event.tool_input.command)}
  writeFileSync(implicitReceipt(p,run),JSON.stringify(proof),{flag:'wx',mode:0o600})
  return 'Observed the solution export. Check the complete diff and paired outputs in review.'
}

// A directory is a scope, not a literal file. Resolve it to the changed
// files once and bind the entire protected snapshot to the original receipt.
function folderOutputs(p,run,state){
  const plan=run.exportPlan
  if(!plan || !plan.paths.length || !plan.paths.every(path=>literal(path) &&
    lstatSync(join(p.root,path),{throwIfNoEntry:false})?.isDirectory()))return
  const paths=Object.keys(state).filter(path=>plan.paths.some(root=>path.startsWith(root+'/')))
  if(plan.paths.some(root=>!paths.some(path=>path.startsWith(root+'/'))))
    throw Error('Missing generated files in a declared output directory. Check the full export.')
  return {...plan,paths}
}

// Only an exact foreground launch may supply evidence. Claude can promote
// that launch to a background task when a message arrives.
export function observeExport(p,run,event){
  const plan=run.exportPlan
  if(run.phase==='review' || event.tool_input.run_in_background || realpathSync(event.cwd)!==p.root)return
  if(!plan)return implicitExport(p,run,event)
  if(hash(event.tool_input.command)!==plan.producer)return
  const r=event.tool_response
  if(plan.format && event.tool_use_id && !observedStart(p,run,event) &&
     !(r?.backgroundTaskId && JSON.stringify(current(p,run))===JSON.stringify(plan.before)))
    return 'Export inputs were not confirmed before launch. Inspect pre-existing changes. Do not reset the worktree.'
  if(r?.backgroundTaskId){
    const job={session:event.session_id,taskId:r.backgroundTaskId,path:r.backgroundOutputPath,
      transcript:event.transcript_path,tool:event.tool_use_id,start:Date.now()}
    if(job.session!==run.session || !job.tool || !validTask(job.taskId,job.path) || !nativeTranscript(job.session,job.transcript))
      return 'Cannot bind the promoted export to a native task. Do not rerun or reset the baseline.'
    writeFileSync(receipt(p,run)+'.pending',JSON.stringify(job),{mode:0o600,flag:'wx'})
    return 'Claude moved the export to the background. Wait for '+job.taskId+' completion. The next verify or generate checks the original receipt. Do not repeat it.'
  }
  if(lstatSync(receipt(p,run)+'.pending',{throwIfNoEntry:false}))return 'Wait for the original export task.'
  const state=current(p,run)
  const folders=folderOutputs(p,run,state)
  return seal(p,folders?{...run,exportPlan:folders}:run,state)
}
// A repeated export must declare its whole earlier set. A file that set already proved may come out the same.
function exportProblem(p,run,result){
  const plan=run.exportPlan,prior=new Set((run.exportHistory??[]).flatMap(e=>[...e.paths,...(e.removes??[])]))
  const removes=plan.removes??[],stat=path=>lstatSync(join(p.root,path),{throwIfNoEntry:false})
  const present=removes.filter(stat)
  const extras=[...new Set([...Object.keys(result),...Object.keys(plan.before)])].filter(path=>
    !plan.paths.includes(path) && !removes.includes(path) && (!prior.has(path) || result[path]!==plan.before[path]))
  const missing=plan.paths.filter(path=>!stat(path)?.isFile() || !result[path] && !committed(p,path) || (result[path]===plan.before[path] && !prior.has(path)))
  return extras.length?'Unexpected generated files: '+extras.slice(0,5).join(', '):
    missing.length?'Missing or unchanged generated files: '+missing.slice(0,5).join(', '):
    present.length?'Generated files declared as removed are still there: '+present.slice(0,5).join(', '):undefined
}
function seal(p,run,result){
  const problem=exportProblem(p,run,result),path=receipt(p,run)
  if(!lstatSync(path,{throwIfNoEntry:false}))
    writeFileSync(path,JSON.stringify({problem,digest:hash(JSON.stringify(result))}),{mode:0o600,flag:'wx'})
  return problem?problem+'. Stop and report drift. Never trim the export.':'Verify the full generated diff and paired outputs.'
}
function validateProof(p,run,actual){
  const plan=run.exportPlan,file=receipt(p,run),history=run.exportHistory??[]
  const known=new Set([...history,plan].flatMap(e=>[...e.paths,...(e.removes??[])]))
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
    // Deleting a file changes its folder. The nearest folder left must not be newer than the export.
    for(const path of plan.removes??[]){
      let folder=dirname(join(p.root,path))
      while(!lstatSync(folder,{throwIfNoEntry:false}))folder=dirname(folder)
      if(lstatSync(folder).ctimeMs>end+1)throw Error('Folder changed after background completion: '+path)
    }
    seal(p,run,actual)
  }
  if(lstatSync(file,{throwIfNoEntry:false})?.isFile()){
    const proof=JSON.parse(readFileSync(file,'utf8'))
    const same=proof.digest===hash(JSON.stringify(actual))
    // Judge a recorded problem again only on the exact files that export left.
    const problem=proof.problem && (same?exportProblem(p,run,actual):proof.problem)
    if(problem)throw Error(problem+'. Reconcile and plan a fresh export.')
    if(same && plan.paths.every(path=>actual[path] || committed(p,path)))return proof.digest
  }
  throw Error('Missing or stale generated export evidence. Stop, reconcile drift and use generate before a fresh project export.')
}
// Work already on the fetched main branch was reviewed there, so a branch moved up to it starts from that point.
// Anything unclear keeps the start of the run: no recorded main branch, or own commits before the run began.
function committedSince(p,run,head){
  if(run.ci?.previousPR?.head)return run.ci.previousPR.head
  const start=run.baseline?.head
  if(!start || start===head)return start
  try{
    const shared=git(p.root,'merge-base',head,'refs/remotes/origin/HEAD')
    git(p.root,'merge-base','--is-ancestor',start,shared)
    return shared
  }catch{return start}
}
export function verifyGenerated(p,run,files,candidate){
  keepCheckedCommit(run)
  const file=p.dir && run.id && !run.exportPlan && run.protectedPaths?.length?implicitReceipt(p,run):undefined
  const proof=file && lstatSync(file,{throwIfNoEntry:false})?.isFile()?
    JSON.parse(readFileSync(file,'utf8')):undefined
  if(run.exportFailure && proof?.producer!==run.exportFailure.producer)
    throw Error('Export declaration failed. Correct the paths and run generate successfully before verification.')
  if(!p.git || !run.protectedPaths?.length)return
  const actual=changed(p,run,files)
  const names=Object.keys(actual)
  const checked=run.ci?.history?.findLast(entry=>entry.pr || entry.checkedHead)?.checkedHead
  if(checked && checked!==candidate.head){
    try{git(p.root,'merge-base','--is-ancestor',checked,candidate.head)}
    catch{throw Error('The verified export commit is no longer on this branch. Reconcile the reviewed history before verification.')}
  }
  const base=checked??committedSince(p,run,candidate.head)
  if(base && base!==candidate.head &&
    git(p.root,'diff','--name-only','--no-renames','-z',base,candidate.head,'--').split('\0').some(path=>covered(run,path)))
    throw Error('Generated files were committed before verification. Check the original export and branch.')
  const digest=hash(JSON.stringify(actual))
  if(run.exportReview && run.exportReview.digest!==digest && !run.exportPlan?.format)
    throw Error('Generated export drift after review. Reconcile the changed files.')
  if(!names.length && !run.exportPlan)return
  if(proof?.digest===digest){
    run.exportReview={origin:'observed',files:names.length,digest}
    return digest
  }
  if(run.exportPlan){
    const folders=folderOutputs(p,run,actual)
    if(!folders)return validateProof(p,run,actual)
    const path=receipt(p,run)
    // Older folder declarations could never match individual filenames.
    // Keep that output for independent review without inventing a receipt.
    if(!folders.format && !run.exportHistory?.length && !Object.keys(folders.before).length &&
       folders.paths.length===names.length && !lstatSync(path,{throwIfNoEntry:false}) &&
       !lstatSync(path+'.pending',{throwIfNoEntry:false})){
      run.exportReview={origin:'unverified',files:names.length,digest,
        required:'Check original producer evidence, all files and paired outputs in review. Report missing proof. Never claim a verified export or discard work to fix a missing receipt.'}
      return
    }
    const verified=validateProof(p,{...run,exportPlan:folders},actual)
    run.exportReview={origin:'observed',files:names.length,digest}
    return verified
  }
  throw Error('Missing or stale generated export evidence. Stop, reconcile drift and use generate before a fresh project export.')
}
