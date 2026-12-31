// Desktop injects follow-ups directly into the conversation, without a
// UserPromptSubmit event. Use host metadata at PreToolUse, never the model's
// description of a sender, a pasted wrapper or an earlier turn.
import {realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename,dirname,isAbsolute,join} from 'node:path'
import {Refused,inspect,uuid,verifyLauncher} from './desktop.mjs'
import {followupTask} from './handoff.mjs'

const NONE='The latest message in this session is not a task from another session.'
const NEWER='A newer message arrived after the task. Ask the launching session to send it again.'

// Only the CLI's own transcript for this conversation, in the active profile.
function transcript(event){
  const {session_id:session,transcript_path:path}=event
  if(!uuid(session) || !path || !isAbsolute(path) || basename(path)!==session+'.jsonl')return
  const config=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
  if(dirname(dirname(realpathSync(path)))===realpathSync(join(config,'projects')))return path
}

// Older launch records at the start of the transcript. Newer sessions may have none.
function launchRecords(path,session){
  return inspect(path,(read,size)=>{
    const head=read(0,Math.min(size,65536)).split('\n')
    if(size>65536)head.pop()
    let launch,bridge
    for(const line of head){
      if(!line)continue
      const row=JSON.parse(line)
      if(row.sessionId!==session)continue
      if(row.type==='derived-from')launch??=row.sessions?.find(s=>s.type==='claude_code_session' &&
        s.via==='launch' && s.started===session && uuid(s.id))
      if(row.type==='bridge-session' && uuid(row.ownerAccountUuid) && uuid(row.ownerOrganizationUuid))bridge=row
      if(launch && bridge)return {launch,bridge}
    }
  })
}

// Reports from this session's own background work are data. They replace no task.
const ownWork=text=>typeof text==='string' && /^\s*<(?:task-notification>|agent-message from=")/.test(text)

// Find the message being answered in the recent rows, even after a long session.
function latest(path,session){
  return inspect(path,(read,size)=>{
    const offset=Math.max(0,size-524288)
    const tail=read(offset,size-offset).split('\n')
    const first=offset?1:0
    const at=i=>i>=first && tail[i]?JSON.parse(tail[i]):{}
    for(let i=tail.length-1;i>=first;i--){
      if(!tail[i])continue
      const row=at(i)
      if(row.type==='system' && row.subtype==='compact_boundary')throw new Refused('The conversation was compacted after the task. Ask the launching session to send it again.')
      if(row.type==='queue-operation' && row.operation==='enqueue'){
        if(ownWork(row.content))continue
        throw new Refused(NEWER)
      }
      if(row.type==='attachment' && row.attachment?.type==='queued_command'){
        // A message delivered while Claude was working. Its own time is when it was
        // sent, so a long command can age it. Use the time it left the queue.
        const a=row.attachment
        if(a.commandMode==='task-notification' || ownWork(a.prompt))continue
        let delivered=row.timestamp
        for(let j=i-1;j>=i-5;j--){
          const prior=at(j)
          if(prior.type!=='queue-operation')continue
          if(prior.operation==='remove' && prior.content===a.prompt)delivered=prior.timestamp
          break
        }
        if(row.sessionId!==session || row.isSidechain!==false || a.commandMode!=='prompt')throw new Refused(NONE)
        return {row,origin:a.origin,isMeta:a.isMeta,text:a.prompt,id:a.source_uuid,delivered,lead:''}
      }
      if(row.type!=='user')continue
      if(row.sessionId!==session || row.isSidechain!==false)throw new Refused(NONE)
      // A plan, a tool lookup or another skill can finish before Skill in this same turn.
      const content=row.message?.content
      if(Array.isArray(content) && content.length && content.every(b=>b.type==='tool_result'))continue
      if(row.isMeta===true && !row.origin && (row.turnCompanion===true || typeof row.sourceToolUseID==='string') &&
        (Array.isArray(content) || /^<system-reminder>\n<tools-used/.test(content)))continue
      if(row.promptSource!=='system' || row.turnOrigin!=='peer' || row.message?.role!=='user')throw new Refused(NONE)
      return {row,origin:row.origin,isMeta:row.isMeta,text:content,id:row.uuid,delivered:row.timestamp,
        lead:'Another Claude session sent a message:\n'}
    }
    throw new Refused(NONE)
  })
}

// Returns the message ID once every check passes. Otherwise throws.
export function peerTask(event){
  const path=transcript(event)
  if(!path)throw new Refused('This session has no readable transcript in the active Claude profile.')
  const {row,origin,isMeta,text,id,delivered,lead}=latest(path,event.session_id)??{}
  if(row?.entrypoint!=='claude-desktop' || isMeta!==true || origin?.kind!=='peer' || origin.hostInjected!==true ||
     !uuid(id) || typeof text!=='string' || typeof origin.body!=='string' || origin.body.length>32768 ||
     !text.startsWith(lead+'<cross-session-message from="'+origin.from+'"') ||
     !text.includes('>\n'+origin.body+'\n</cross-session-message>') ||
     /<\/?cross-session-message\b/i.test(origin.body))throw new Refused(NONE)
  if(realpathSync(row.cwd)!==realpathSync(event.cwd))throw new Refused('The working folder changed after the task arrived.')
  const age=Date.now()-Date.parse(delivered)
  if(!(age>=-1000 && age<300000))throw new Refused('The task is more than five minutes old. Ask the launching session to send it again.')
  // Check the sender before saying anything about what its message asks for.
  verifyLauncher(event.session_id,origin.from,()=>launchRecords(path,event.session_id))
  const task=followupTask(origin.body)
  if(task.name!==event.tool_input.skill || task.args!==event.tool_input.args)
    throw new Refused('The Skill call does not match the command and exact arguments in the message.')
  return id
}
