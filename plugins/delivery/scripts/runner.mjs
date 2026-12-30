// Remember observed infrastructure failures independently of the test filter.
// Never persist raw commands, output, test names or environment values.
import {lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {basename,join,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {gateAliases,segments} from './gate-equivalence.mjs'
import {hash,snapshot} from './store.mjs'

export function successful(event){
  const r=event.tool_response
  return event.hook_event_name==='PostToolUse' && r!=null && !r.is_error && !r.isError &&
    !r.error && !r.interrupted && !r.backgroundTaskId && !event.tool_input.run_in_background &&
    Number(r.exitCode??r.exit_code??0)===0
}
function marker(p,run,id){
  return join(p.dir,run.id+'.runner-'+id)
}
function present(path){return lstatSync(path,{throwIfNoEntry:false})?.isFile()}
function runner(event){
  const command=event.tool_input.command
  if(typeof command!=='string' || !/\bxunit\.console[\w.-]*\.exe\b/i.test(command))return
  let dir=event.cwd
  for(const [words,end] of segments(command)){
    if(words[0]==='cd' && end==='&&'){dir=resolve(dir,words[1]);continue}
    const mono=basename(words[0])==='mono'
    const [exe,dll,...args]=words.slice(mono?1:0)
    if(!/^xunit\.console[\w.-]*\.exe$/i.test(basename(exe??'')) || !/\.dll$/i.test(dll))continue
    const flags=[]
    for(let i=0;i<args.length;i++){
      if(/^-parallel$/i.test(args[i]) && /^(?:none|collections|assemblies|all)$/i.test(args[i+1]))flags.push('-parallel '+args[++i])
      else if(/^-(?:noshadow|noappdomain|appdomains|noautoreporters)$/i.test(args[i]))flags.push(args[i])
    }
    const id=hash(JSON.stringify([mono?words[0]:null,resolve(dir,exe),resolve(dir,dll),flags.sort()]))
    return {id,flags,mono,quiet:args.includes('-quiet'),simple:!end,
      focused:args.some(a=>/^-(?:method|class|namespace|trait|notrait|nomethod|noclass|nonamespace)$/i.test(a))}
  }
}
function baseline(p,run,event){
  if(!p.git || run.phase!=='started')return
  const keys=gateAliases(event.tool_input.command,p.root,event.cwd)
  if(keys.length!==1)return
  return marker(p,run,'base-'+hash(keys[0]+snapshot(p).token))
}
export function runnerProblem(p,run,event){
  const info=runner(event)
  if(!info)return
  if(present(marker(p,run,info.id)))return 'This runner configuration crashed. Changing the selection is insufficient. Diagnose the runtime and verify a corrected configuration before retrying. '+(runnerAdvice(p,run)??'')
  if(!info.focused && info.simple && run.phase==='started'){
    if(info.quiet)return 'Preserve baseline totals and exit status on the first full run. Omit -quiet and save the complete result.'
    const file=baseline(p,run,event)
    if(file && present(file))return 'Reuse the successful baseline and saved totals on this unchanged tree. Never rerun for reporting flags.'
  }
}
export function observeRunner(p,run,event){
  const info=runner(event)
  if(!info)return
  const r=event.tool_response
  const error=[event.error,r?.stderr,r?.stdout].filter(Boolean).join('\n')
  if([134,139].includes(Number(r?.exitCode??r?.exit_code)) || /\b(?:exit code (?:134|139)|SIGABRT|SIGSEGV|assertion.*handle\.c:\d+|handle\.c:\d+.*assertion)\b/i.test(error)){
    const path=marker(p,run,info.id)
    if(!present(path))writeFileSync(path,'',{flag:'wx',mode:0o600})
    return 'Runner crash recorded for this assembly across filters. Verify project-supported runtime isolation and shadow-copy settings before retrying. Preserve any failing assertions.'
  }
  const total=Number(/\b(?:tests|total)\s*[:=]?\s*([1-9]\d*)/i.exec(r?.stdout??'')?.[1])
  if(!successful(event) || !info.simple || info.quiet || !Number.isSafeInteger(total))return
  const path=marker(p,run,'options')
  const temp=path+'-'+randomBytes(6).toString('hex')
  writeFileSync(temp,JSON.stringify({mono:info.mono,flags:info.flags,total,focused:info.focused}),{flag:'wx',mode:0o600})
  renameSync(temp,path)
  if(!info.focused){
    const file=baseline(p,run,event)
    if(file && !present(file))writeFileSync(file,'',{flag:'wx',mode:0o600})
  }
}
export function runnerAdvice(p,run){
  const file=marker(p,run,'options')
  if(!present(file))return
  const {mono,flags,total,focused}=JSON.parse(readFileSync(file,'utf8'))
  return 'Observed '+(mono?'Mono ':'')+'xUnit '+(focused?'selection':'run')+' with '+total+' tests. Options: '+(flags.join(' ')||'defaults')+'. Confirm matching runtime and assembly. Preserve totals. Keep registered gate commands exact.'
}
