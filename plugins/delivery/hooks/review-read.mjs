// Narrow only the proposed Read. Claude still checks permissions and supplies
// the content. Keep no file data and never include paths or text in advice.
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {resolve,relative,isAbsolute,sep} from 'node:path'

const budget=20*1024
const scanLimit=1024*1024
const evidence=/\.(?:patch|diff|log|txt|md|xml|json|ya?ml|sql|[cm]?[jt]sx?|cs|py|go|java|rs|rb|swift)$/i

function scoped(cwd,file){
  const actual=realpathSync(file)
  const rel=relative(realpathSync(cwd),actual)
  if(!isAbsolute(rel) && !rel.split(sep).some(p=>p==='..'||p==='.git'))return true
  // Desktop stores reviewer patches in its per-user scratchpad outside Git.
  const scratch=/^\/(?:private\/)?tmp\/claude-(\d+)\/s\/[\w-]+\/scratchpad\/[^/]+\.(?:diff|patch)$/i.exec(actual)
  return !!scratch && Number(scratch[1])===process.getuid?.()
}

// Read at most a bounded prefix, counting bytes including line terminators.
// Keep room for line numbers. A late offset in a huge patch gets small pages
// instead of scanning the entire patch in every hook.
function page(fd,size,first,wanted){
  const bytes=Buffer.alloc(Math.min(size,first===1?budget+1:scanLimit))
  if(readSync(fd,bytes,0,bytes.length,0)!==bytes.length || bytes.includes(0))return
  let pos=0
  for(let line=1;line<first;line++){
    pos=bytes.indexOf(10,pos)+1
    if(!pos)return bytes.length<size?8:undefined
  }
  const start=pos
  for(let count=0;count<wanted;count++){
    if(pos>=size)return
    const end=bytes.indexOf(10,pos)
    if(end===-1 && bytes.length<size)return count||1
    pos=end===-1?size:end+1
    if(pos-start+(count+1)*16>budget)return count||1
  }
}

export function reviewRead(cwd,input){
  const {file_path:path,offset=1,limit=Infinity}=input
  if(typeof path!=='string' || !evidence.test(path) || path.startsWith('~') || path.split(/[\\/]/).includes('..') ||
     input.pages!==undefined || !Number.isSafeInteger(offset) || offset<0 ||
     (input.limit!==undefined && (!Number.isSafeInteger(limit) || limit<2 || !Number.isSafeInteger(offset+limit))))return
  const file=resolve(cwd,path),first=offset||1
  let fd
  try{
    const stat=lstatSync(file)
    if(!stat.isFile() || stat.size<budget || !scoped(cwd,file))return
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const current=fstatSync(fd)
    if(!current.isFile() || current.dev!==stat.dev || current.ino!==stat.ino || current.size!==stat.size)return
    const count=page(fd,stat.size,first,limit)
    if(!count || count>=limit || !Number.isSafeInteger(first+count))return
    const next='offset='+(first+count)+(input.limit===undefined?'':' limit='+(limit-count))
    return {updatedInput:{...input,limit:count},
      additionalContext:'Delivery narrowed this Read to '+count+' lines. After a full page continue at '+next+
        ' until the requested range is complete or EOF. Report any missing or clipped lines before approval.'}
  }catch{ /* Leave unreadable files to the native tool. */ }
  finally{if(fd!==undefined)closeSync(fd)}
}
