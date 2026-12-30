// Desktop injects follow-ups directly into the conversation, without a
// UserPromptSubmit event. Use host metadata at PreToolUse, never the model's
// description of a sender, a pasted wrapper or an earlier turn.
import {closeSync,constants,fstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename,dirname,isAbsolute,join} from 'node:path'

const uuid=value=>typeof value==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)

function inspect(file,fn){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile())return
    const read=(offset,length)=>{
      const bytes=Buffer.alloc(length)
      if(readSync(fd,bytes,0,length,offset)!==length)throw Error('Incomplete metadata')
      return bytes.toString('utf8')
    }
    return fn(read,stat.size)
  }finally{closeSync(fd)}
}

// Read just the start and the recent turn, even after a long implementation.
function context(event){
  const {session_id:session,transcript_path:path}=event
  if(!uuid(session) || !path || !isAbsolute(path) || basename(path)!==session+'.jsonl')return
  const config=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
  if(dirname(dirname(realpathSync(path)))!==realpathSync(join(config,'projects')))return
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
      if(launch && bridge)break
    }
    if(!launch || !bridge)return
    const offset=Math.max(0,size-524288)
    const tail=read(offset,size-offset).split('\n')
    for(let i=tail.length-1;i>=(offset?1:0);i--){
      if(!tail[i])continue
      const row=JSON.parse(tail[i])
      if(row.type==='system' && row.subtype==='compact_boundary')return
      if(row.type==='queue-operation' && row.operation==='enqueue')return
      if(row.type!=='user')continue
      if(row.sessionId!==session || row.isSidechain!==false)return
      // The plan or tool lookup can finish before Skill in this same turn.
      const content=row.message?.content
      if(Array.isArray(content) && content.length && content.every(b=>b.type==='tool_result'))continue
      return {launch,bridge,row}
    }
  })
}

// The Desktop sender ID differs from the CLI parent ID. Resolve only that
// sender's local identity in the same account and organization.
function launchedBy(sender,bridge,launch){
  if(typeof sender!=='string' || !sender.startsWith('local_') || !uuid(sender.slice(6)))return false
  const support=process.platform==='darwin'?join(homedir(),'Library/Application Support'):
    process.platform==='win32'?(process.env.APPDATA || join(homedir(),'AppData/Roaming')):
      (process.env.XDG_CONFIG_HOME || join(homedir(),'.config'))
  const file=join(support,'Claude/claude-code-sessions',bridge.ownerAccountUuid,bridge.ownerOrganizationUuid,sender+'.json')
  return inspect(file,(read,size)=>{
    if(size>4*1024*1024)return false
    const metadata=JSON.parse(read(0,size))
    return metadata.sessionId===sender && metadata.cliSessionId===launch.id
  })
}

function assignment(body){
  const text=body.replace(/\r\n/g,'\n').trim()
  if(text.match(/\/(?:delivery:)?(?:build-feature|fix-bug|review-pr)\b/gi)?.length!==1 ||
    text.match(/^(?:Next task for you|Task):/gim)?.length!==1)return
  // Prefer the existing Task format. Also recognize the Desktop coordinator's
  // explicit inline ticket handoff, with the ticket repeated after the command.
  const task=/^(?:Task|Next task for you):[ \t]*\n?\/(delivery:(?:build-feature|fix-bug|review-pr))[ \t]+([^\x00-\x1f]+)(?:\n|$)/.exec(text)
  if(task)return [task[1],task[2].trim()]
  const first=text.split('\n',1)[0]
  const inline=/^Next task for you: (?:(?:Azure Boards|Azure DevOps|Jira) )?(?:Task|Bug|Issue|Story|Ticket) (?:AB#)?([1-9]\d*|[A-Z][A-Z0-9_]*-\d+)(?:, [^?\r\n]{1,500})?\. Run it with the delivery plugin(?:, as you did for (?:AB#)?(?:[1-9]\d*|[A-Z][A-Z0-9_]*-\d+))?: \/(delivery:(?:build-feature|fix-bug)) \1[ \t]*$/.exec(first)
  if(inline)return [inline[2],inline[1]]
}

export function peerTask(event){
  const data=context(event)
  if(!data)return
  const {launch,bridge,row}=data
  const {origin,message}=row
  if(row.entrypoint!=='claude-desktop' || row.promptSource!=='system' || row.turnOrigin!=='peer' ||
     row.isMeta!==true || origin?.kind!=='peer' || origin.hostInjected!==true || !uuid(row.uuid) ||
     message?.role!=='user' || typeof message.content!=='string' || typeof origin.body!=='string' ||
     origin.body.length>32768 || realpathSync(row.cwd)!==realpathSync(event.cwd))return
  const age=Date.now()-Date.parse(row.timestamp)
  if(!(age>=-1000 && age<300000))return
  const [name,args]=assignment(origin.body)??[]
  if(!args || name!==event.tool_input.skill || args!==event.tool_input.args)return
  const prefix='Another Claude session sent a message:\n<cross-session-message from="'+origin.from+'"'
  if(!message.content.startsWith(prefix) || !message.content.includes('>\n'+origin.body+'\n</cross-session-message>') ||
     /<\/?cross-session-message\b/i.test(origin.body) || !launchedBy(origin.from,bridge,launch))return
  return row.uuid
}
