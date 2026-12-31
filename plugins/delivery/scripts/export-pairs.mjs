// Advisory only. Compare changed outputs by their exact byte hashes at freeze
// or blob IDs at the PR head. Never read a second version from the checkout.
import {execFileSync} from 'node:child_process'

export function exportPairs(files,roots=[],outputs=[]){
  const managed=new Map()
  function identify(path){
    const match=/^((?:.*\/)?)(?:([^/]+)_managed|managed)\//i.exec(path)
    if(match)managed.set(match[0],match[1]+(match[2]??'unmanaged')+'/')
  }
  for(const path of files.keys())identify(path)
  for(const path of [...roots,...outputs])identify(path+'/')
  if(!managed.size)return
  // A producer may declare two sibling directories with its own name for
  // the ordinary output. Only infer that sibling for a literal managed root.
  if(outputs.length===2){
    const i=outputs.findIndex(path=>/(^|\/)managed$/i.test(path))
    if(i!==-1){
      const root=outputs[i],other=outputs[1-i]
      const parent=path=>path.slice(0,path.lastIndexOf('/')+1)
      if(parent(root)===parent(other) && !files.has(other) && !managed.has(other+'/'))
        managed.set(root+'/',other+'/')
    }
  }
  const ordinary=new Set(managed.values()),left=new Set(),right=[]
  for(const path of files.keys()){
    for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)){
      const prefix=path.slice(0,i+1)
      if(ordinary.has(prefix)){left.add(path);break}
      if(managed.has(prefix)){
        right.push([path,managed.get(prefix)+path.slice(i+1)])
        break
      }
    }
  }
  if(!left.size && !right.length)return
  const report={paired:0,suffixPairs:0,identical:0,different:0,deleted:0,unsupported:0,oneSided:0,examples:[],omitted:0}
  let remaining=1600
  function issue(reason,...paths){
    report[reason]++
    const example={reason,paths}
    const size=JSON.stringify(example).length
    if(size>remaining || report.examples.length>=6){report.omitted++;return}
    report.examples.push(example)
    remaining-=size
  }
  // Preserve exact names first. An alias must never consume a file twice.
  right.sort((a,b)=>Number(left.has(b[1]))-Number(left.has(a[1])))
  for(const [path,exact] of right){
    const peer=left.has(exact)?exact:exact.replace(/_managed(\.xml)$/i,'$1')
    if(!left.delete(peer)){issue('oneSided',path);continue}
    report.paired++
    if(peer!==exact)report.suffixPairs++
    const a=files.get(peer),b=files.get(path)
    if(!a || !b)issue('unsupported',peer,path)
    else if(a!==b)issue('different',peer,path)
    else if(a==='deleted')report.deleted++
    else report.identical++
  }
  for(const path of left)issue('oneSided',path)
  return report
}

// Match the standalone review's merge-base diff, including additions and
// deletions. Do not run filters, fetch promised blobs or consult the index.
export function prExportPairs(cwd,base,head){
  try{
    if(![base,head].every(id=>/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(id)))throw Error('Missing exact commit')
    const raw=execFileSync('git',['--no-optional-locks','--no-replace-objects','-c','core.fsmonitor=false',
      'diff','--no-ext-diff','--no-textconv','--no-color','--no-renames','--no-relative','--raw','--no-abbrev','-z',base+'...'+head,'--'],
      {cwd,timeout:2500,maxBuffer:4194304,stdio:['ignore','pipe','ignore'],
       env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}})
    const rows=new TextDecoder('utf-8',{fatal:true}).decode(raw).split('\0')
    const files=new Map()
    for(let i=0;i<rows.length-1;i+=2){
      const [,mode,,oid,status]=rows[i].split(' ')
      if(!rows[i+1] || !status)throw Error('Incomplete raw diff')
      files.set(rows[i+1],status==='D'?'deleted':/^100(644|755)$/.test(mode)?oid:null)
    }
    return exportPairs(files)
  }catch{
    return {unavailable:true,required:'Check paired exports on the exact host diff. Report any missing evidence.'}
  }
}
