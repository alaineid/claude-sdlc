// Capture only the destination flags while the scoped skill sees the original
// acceptance criteria, before the coordinator has summarized the ticket.
import {homedir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {hash,project} from '../scripts/store.mjs'

const dir=join(homedir(),'.claude','delivery-v1','intake')
const file=(root,session,url)=>join(dir,'target-'+hash(JSON.stringify([root,session,url])))
const matcher=/^mcp__.+__(?:wit_work_item|wit_get_work_item|get_work_item|getJiraIssue|get_issue|get_jira_issue)$/i

// Keep the hook at plugin level. Command hooks in the skill frontmatter would
// require an additional confirmation even for a delegated read-only request.
const scopeFile=session=>join(dir,'scope-'+hash(session))
export function scopeReads(event,args){
  const path=scopeFile(event.session_id)
  try{unlinkSync(path)}catch(error){if(error.code!=='ENOENT')throw error}
  if(args===undefined || !event.cwd || /^(?:--[\w-]+\s+)*--(?:plan|local|sync)(?:\s|$)/.test(args))return
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(path,hash(realpathSync(event.cwd)),{flag:'wx',mode:0o600})
}

async function capture(event){
  const {session_id:session,cwd,tool_input:input,tool_name:name}=event
  if(event.hook_event_name!=='PostToolUse' || !session || !cwd || event.agent_id || event.agent_type ||
    !matcher.test(name) || (input?.action && input.action!=='get'))return
  const scope=scopeFile(session)
  try{
    const stat=lstatSync(scope)
    if(!stat.isFile() || stat.size!==64 || Date.now()-stat.mtimeMs>86400000 ||
       readFileSync(scope,'utf8')!==hash(realpathSync(cwd)))return
  }catch{return}
  const {sourceTargets}=await import('../scripts/source-targets.mjs')
  const source=sourceTargets(event.tool_response)
  if(!source)return
  const {root}=project(cwd)
  mkdirSync(dir,{recursive:true,mode:0o700})
  for(const url of source.urls){
    const path=file(root,session,url)
    const temp=path+'.'+randomBytes(6).toString('hex')
    writeFileSync(temp,source.targets.join(','),{flag:'wx',mode:0o600})
    renameSync(temp,path)
  }
  return 'Delivery detected a required evidence location in the original acceptance criteria ('+
    source.targets.join(', ')+'). Map it to the same destination for this scoped ticket. No write permission is granted.'
}

export function applyTicketTargets(run){
  if(run.scope==='local' || run.phase==='complete')return
  for(const url of run.ticketScope??[]){
    const path=file(run.root,run.session,url)
    let stat
    try{stat=lstatSync(path)}catch(error){if(error.code==='ENOENT')continue;throw error}
    if(!stat.isFile() || stat.size>16 || Date.now()-stat.mtimeMs>86400000)continue
    const targets=readFileSync(path,'utf8').split(',').filter(key=>['ticket','pr'].includes(key))
    if(!targets.length)continue
    run.ticketTargets??={}
    run.ticketTargets[url]=[...new Set([...(run.ticketTargets[url]??[]),...targets])]
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const additionalContext=await capture(JSON.parse(readFileSync(0,'utf8')))
  if(additionalContext)console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext}}))
}
