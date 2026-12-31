// A background launch is never a pass. Read only Claude's native receipt and
// the bounded tail of its task log. Never evaluate the command or job output.
import {openSync,fstatSync,readSync,closeSync,constants,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,basename,dirname,join} from 'node:path'

export function validTask(id,path){
  return typeof id==='string' && /^[a-z0-9_-]{1,128}$/i.test(id) && typeof path==='string' &&
    isAbsolute(path) && !/[\x00-\x1f]/.test(path) && basename(path)===id+'.output'
}
function tail(file,limit){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile() || process.getuid && stat.uid!==process.getuid())throw Error('Invalid task evidence')
    const size=Math.min(stat.size,limit),buffer=Buffer.alloc(size)
    if(readSync(fd,buffer,0,size,stat.size-size)!==size)throw Error('Incomplete task evidence')
    return {text:buffer.toString('utf8'),mtime:stat.mtimeMs}
  }finally{closeSync(fd)}
}
export function taskState({taskId,path}){
  try{
    if(validTask(taskId,path)){
      const {text,mtime}=tail(path,1024)
      const end=/\[exited with code (-?\d+)\]\s*$/.exec(text)
      return {status:end?'ended':'running',exit:end?Number(end[1]):undefined,mtime}
    }
  }catch{}
  return {status:'unknown'}
}
export function nativeTranscript(session,file){
  if(!/^[\w-]{8,128}$/.test(session) || typeof file!=='string' || !isAbsolute(file) || basename(file)!==session+'.jsonl')return false
  const config=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
  try{return dirname(dirname(realpathSync(file)))===realpathSync(join(config,'projects')) && realpathSync(file)===join(realpathSync(dirname(file)),session+'.jsonl')}
  catch{return false}
}
// Claude records a notification delivered during a turn as an attachment, and one
// that starts a turn as a user row. Only Claude sets the origin of either. A typed
// or relayed message with the same text has another origin and never counts.
function notification(row){
  const a=row.type==='attachment'?row.attachment:row.type==='user'?row:undefined
  if(a?.origin?.kind!=='task-notification'||a.origin.producer!=='session-task'||a.rowSource!=='recorded')return
  const text=row.type==='user'?row.promptSource==='system' && !row.isSidechain && row.message?.role==='user' && row.message.content:
    a.type==='queued_command' && a.commandMode==='task-notification' && a.prompt
  return typeof text==='string'?text:undefined
}
export function exportCompletion(job){
  if(!nativeTranscript(job.session,job.transcript))throw Error('Native export transcript unavailable.')
  // Search the whole log. Later screenshots can put megabytes after the notice.
  const {text}=tail(job.transcript,Infinity)
  for(const line of text.split('\n').reverse()){
    if(!line.includes(job.taskId) || !line.includes('task-notification'))continue
    let row
    try{row=JSON.parse(line)}catch{continue}
    const text=row.sessionId===job.session?notification(row):undefined
    if(text===undefined)continue
    const field=name=>new RegExp('<'+name+'>([^<>]+)</'+name+'>').exec(text)?.[1]
    if(field('task-id')!==job.taskId || field('tool-use-id')!==job.tool || field('output-file')!==job.path)continue
    const end=Date.parse(row.timestamp)
    if(field('status')!=='completed'||!/\(exit code 0\)<\/summary>/.test(text)||taskState(job).exit!==0)
      throw Error('Export did not complete successfully. Check its native result before a new plan.')
    if(Number.isFinite(end) && end>=job.start && end<=Date.now()+1000)return end
  }
  throw Object.assign(Error('Waiting for the matching native export completion. Keep the original task and run verify or generate again after the notification.'),{code:'EXPORT_PENDING'})
}
