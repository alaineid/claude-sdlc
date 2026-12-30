// A denied PreToolUse call has no PostToolUseFailure event. Look only for
// a paired Bash denial in this run's current user turn. Do not persist prompts.
import {closeSync,constants,fstatSync,openSync,readSync} from 'node:fs'
import {basename} from 'node:path'

export function repeatDenial(event,run){
  const {transcript_path:path,session_id:session,tool_input:{command}}=event
  if(basename(path)!==session+'.jsonl')return false
  let fd
  try{
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const file=fstatSync(fd)
    if(!file.isFile())return false
    const buf=Buffer.alloc(Math.min(262144,file.size))
    const offset=file.size-buf.length
    if(readSync(fd,buf,0,buf.length,offset)!==buf.length)return false
    const results=new Map()
    const since=Math.max(Date.now()-15*60*1000,Date.parse(run.updated??run.started))
    for(const line of buf.toString().split('\n').slice(offset?1:0).reverse()){
      if(!line)continue
      const row=JSON.parse(line)
      if(row.sessionId!==session || row.isSidechain || row.isMeta || row.cwd!==event.cwd)continue
      if(!(Date.parse(row.timestamp)>=since))continue
      const body=row.message?.content
      if(row.type==='user'){
        if(typeof body==='string' || body?.some(b=>b.type==='text'))return false
        for(const b of body??[])if(b.type==='tool_result'){
          const text=Array.isArray(b.content)?b.content[0]?.text:b.content
          results.set(b.tool_use_id,b.is_error===true && /^PreToolUse:Bash hook (?:error|blocked|denied)\b/i.test(text))
        }
      }else if(row.type==='assistant' && Array.isArray(body)){
        for(const b of body)if(b.type==='tool_use' && b.name==='Bash' && results.has(b.id) &&
          b.input?.command?.trim()===command.trim())return results.get(b.id)
      }
    }
  }catch{ /* No reliable failure evidence. Normal permission checks still apply. */ }
  finally{if(fd!==undefined)closeSync(fd)}
  return false
}
