// A private, content-addressed copy of the exact host payload. Never evaluate it.
import {closeSync,constants,existsSync,fstatSync,openSync,readFileSync,writeFileSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {hash} from './store.mjs'
import {inspectBody,section} from './pr-state.mjs'

function path(p,run,digest){
  return join(p.dir,run.id+'.pr-'+digest+'.md')
}
export function checkedFile(p,run,file,digest){
  if(!digest || file!==path(p,run,digest))return false
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    return stat.isFile() && !(stat.mode&0o077) && stat.size<=1048576 && hash(readFileSync(fd))===digest
  }finally{closeSync(fd)}
}
// The coordinator supplies a trusted, reviewed template with a single slot.
export function insertSection(template,block){
  if(!template)return block
  if(!isAbsolute(template))throw Error('Supply an absolute path to the reviewed PR template.')
  const fd=openSync(template,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile() || stat.size>524288)throw Error('Use a bounded regular template file.')
    const parts=readFileSync(fd,'utf8').split('{{delivery}}')
    if(parts.length!==2)throw Error('Expected exactly one {{delivery}} slot.')
    return parts.join(block)
  }finally{closeSync(fd)}
}
export function prepareFile(p,run,body){
  const proof=run.publicationText
  if(inspectBody(body,proof.head).block!==section(proof.text,proof.head) || Buffer.byteLength(body)>1048576)
    throw Error('Expected one complete verification section and a bounded description.')
  const digest=hash(body),file=path(p,run,digest)
  // Reuse an identical file without rewriting it. Always recheck the actual bytes and mode.
  let reused=existsSync(file)
  if(!reused){
    try{writeFileSync(file,body,{flag:'wx',mode:0o600})}
    catch(error){if(error.code!=='EEXIST')throw error; reused=true}
  }
  if(!checkedFile(p,run,file,digest))throw Error('The private PR body file changed. Inspect it before continuing.')
  proof.payload=digest
  return {bodyFile:file,bodySha256:digest,reused}
}
