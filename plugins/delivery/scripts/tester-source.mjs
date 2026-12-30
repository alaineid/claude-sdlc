// The coordinator supplies a private, sanitized excerpt of the original issue.
// Only the path, fingerprint and fact of a tester Read are retained. The tester
// still needs to check completeness and sign the verdict on this candidate.
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,writeFileSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {hash} from './store.mjs'

const maxBytes=32768
const required=run=>run.sourceReview===true && run.workflowVersion>=7 && run.scope!=='local' ?
  run.ticketScope??[]:[]

function original(path,url){
  if(typeof path!=='string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path) || !lstatSync(path).isFile())
    throw Error('Use an absolute path to a regular source file')
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile() || stat.size>maxBytes)throw Error('Use a regular source file up to 32 KiB')
    const bytes=Buffer.alloc(stat.size+1)
    if(readSync(fd,bytes,0,bytes.length,0)!==stat.size)throw Error('The source changed during inspection')
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,stat.size)).replace(/\r\n/g,'\n')
    const [first,...body]=text.split('\n')
    if(first!==url || body.length>=300 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) ||
      body.join('').replace(/\s/g,'').length<20 || body.some(line=>line.length>1900))
      throw Error('Use the scoped ticket URL on line 1, followed by sanitized original conditions of at least 20 non-space characters. Use up to 300 lines of 1900 characters each.')
    return text
  }finally{closeSync(fd)}
}

export function recordSource(p,run,url,path){
  if(p.root!==run.root || !required(run).includes(url))throw Error('Use the exact ticket URL of this tracked run')
  const digest=hash(original(path,url))
  const old=run.testerSources?.[url]
  if(old?.digest===digest && old.path===path)return false
  run.testerSources??={}
  run.testerSources[url]={path,digest}
  return true
}

function receipt(p,run,agent,url){
  const {session,candidate,verification:v}=run
  if(!agent || !session || !candidate?.token || !v?.batch || !run.testerSources?.[url])return
  const key=hash(JSON.stringify([p.root,session,candidate.token,v.batch,agent,url,run.testerSources[url]]))
  return join(p.dir,run.id+'.source-'+key)
}

function currentSource(run,url){
  const source=run.testerSources?.[url]
  if(!source)return
  try{
    const content=original(source.path,url)
    if(hash(content)===source.digest)return content
  }catch{ /* Missing or changed excerpts need a fresh registration. */ }
}

export function sourceStatus(p,run,agent){
  const urls=required(run)
  const paths={},unregistered=[],missing=[]
  for(const url of urls){
    // Once the recorded decision is final, temporary source files may be
    // cleaned up. Keep the archived evidence bound to its original reader.
    const path=receipt(p,run,agent,url)
    const read=path && lstatSync(path,{throwIfNoEntry:false})?.isFile()
    if(read && run.phase==='complete')continue
    if(!currentSource(run,url)){
      unregistered.push(url)
    }else{
      paths[url]=run.testerSources[url].path
      if(read)continue
    }
    missing.push(url)
  }
  return {required:urls,missing,unregistered,paths}
}

export function observeSource(p,run,event){
  const {tool_input:input,tool_response:response,agent_id:agent}=event
  if(event.hook_event_name!=='PostToolUse' || event.tool_name!=='Read' || !agent ||
    event.agent_type!=='delivery:tester' || run.session!==event.session_id || run.root!==p.root ||
    !['review','ci-verified','deployment-pending'].includes(run.phase) || run.verification?.hold ||
    input?.offset!==undefined || input?.limit!==undefined || input?.pages!==undefined ||
    response?.type!=='text' || response.isError || response.is_error)return
  const result=response.file
  if(!input?.file_path || result?.filePath!==input.file_path || result.startLine!==1 ||
     typeof result.content!=='string' || result.numLines!==result.totalLines)return
  const url=required(run).find(u=>run.testerSources?.[u]?.path===input.file_path)
  if(!url)return
  const text=currentSource(run,url)
  if(!text || result.content.replace(/\r\n/g,'\n')!==text || result.totalLines!==text.split('\n').length)return
  const path=receipt(p,run,agent,url)
  if(path)try{writeFileSync(path,'',{flag:'wx',mode:0o600})}
  catch(error){if(error.code!=='EEXIST')throw error}
}
