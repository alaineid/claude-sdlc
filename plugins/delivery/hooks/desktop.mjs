// Read-only lookups in Claude Desktop's own session records. Desktop writes them
// outside the conversation, so message text can never supply or change them.
import {closeSync,constants,existsSync,fstatSync,openSync,readSync,readdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,isAbsolute,join} from 'node:path'

const STORE='claude-code-sessions'
export const uuid=value=>typeof value==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
const local=value=>typeof value==='string' && value.startsWith('local_') && uuid(value.slice(6))

// A failed check with a reason that is safe to show. Never put message text in it.
export class Refused extends Error{}

export function inspect(file,fn){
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

function names(dir){
  try{return readdirSync(dir)}catch{return []}
}

// Each Desktop profile has its own data directory. Desktop runs the CLI from inside
// the active one, which is exact. Otherwise try the Claude directories beside the
// default one. The session, account and organization IDs then select the record.
function* profiles(){
  const exec=process.env.CLAUDE_CODE_EXECPATH
  let active
  if(exec && isAbsolute(exec))for(let dir=dirname(exec);dirname(dir)!==dir;dir=dirname(dir))
    if(existsSync(join(dir,STORE))){active=dir;break}
  if(active)yield active
  const support=process.platform==='darwin'?join(homedir(),'Library/Application Support'):
    process.platform==='win32'?(process.env.APPDATA || join(homedir(),'AppData/Roaming')):
      (process.env.XDG_CONFIG_HOME || join(homedir(),'.config'))
  for(const name of names(support)){
    const dir=join(support,name)
    if(/^claude/i.test(name) && dir!==active)yield dir
  }
}

function record(dir,id){
  try{
    return inspect(join(dir,id+'.json'),(read,size)=>{
      if(size>4*1024*1024)return
      const data=JSON.parse(read(0,size))
      return data?.sessionId===id?data:undefined
    })
  }catch{ /* Absent, unreadable or not a session record. */ }
}

// Opens one named file per account directory. Never searches the records themselves.
function* records(id,account,organization){
  if(!local(id))return
  for(const profile of profiles()){
    const base=join(profile,STORE)
    for(const a of uuid(account)?[account]:names(base).filter(uuid)){
      for(const o of uuid(organization)?[organization]:names(join(base,a)).filter(uuid)){
        const dir=join(base,a,o),data=record(dir,id)
        if(data)yield {dir,data}
      }
    }
  }
}

// Returns only when Desktop itself recorded that the sender started this session.
// The host session ID comes from the process environment. A nested CLI inherits
// its parent's, so the record must also name this exact conversation.
export function verifyLauncher(session,sender,transcript){
  if(!local(sender))throw new Refused('The sender has no Claude Desktop session ID.')
  const env=process.env
  let why=env.CLAUDE_CODE_HOST_SESSION_ID?'Claude Desktop has no readable record of this session.':
    'Claude Desktop gave this session no host session ID and the transcript has no launch record.'
  for(const {dir,data} of records(env.CLAUDE_CODE_HOST_SESSION_ID,env.CLAUDE_CODE_ACCOUNT_UUID,env.CLAUDE_CODE_ORGANIZATION_UUID)){
    if(data.cliSessionId!==session){
      why='The Claude Desktop record found belongs to a different conversation.'
      continue
    }
    const parent=data.spawnedFrom?.sessionId
    if(!parent){
      why='Claude Desktop does not record any session as having started this one.'
      continue
    }
    if(parent!==sender)throw new Refused('The message came from a session that did not start this one.')
    if(record(dir,sender))return
    why='The session that started this one no longer has a Claude Desktop record.'
  }
  // Sessions with the older transcript records keep working without the host ID.
  const {launch,bridge}=transcript()??{}
  if(launch && bridge){
    for(const {data} of records(sender,bridge.ownerAccountUuid,bridge.ownerOrganizationUuid))
      if(data.cliSessionId===launch.id)return
    why='The message came from a session that does not match the recorded launch.'
  }
  throw new Refused(why)
}
