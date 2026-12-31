// A test tool can leave a file in the checkout after the freeze. Moving exactly
// those files away restores the reviewed candidate, so nothing needs another
// review. The matching token is the proof. It says nothing about commands that
// ran meanwhile, so those run again. No content is ever deleted.
import {constants,copyFileSync,linkSync,lstatSync,mkdirSync,unlinkSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {git,snapshot} from './store.mjs'
import {quote} from './commands.mjs'

// Returns the untracked files that are new since the freeze, or the paths that
// changed in any other way.
function drift(p,run){
  const then=run.manifest,now={}
  const {token,...at}=snapshot(p,now)
  const {token:frozen,...before}=run.candidate
  if(!then?.paths || then.manual || JSON.stringify(at)!==JSON.stringify(before))return {}
  const changed=Object.keys(then.paths).filter(path=>then.paths[path]!==now.paths[path])
  const added=Object.keys(now.paths).filter(path=>!Object.hasOwn(then.paths,path))
  const untracked=new Set(git(p.root,'ls-files','--others','--exclude-standard','-z').split('\0'))
  const files=added.filter(path=>untracked.has(path))
  const regular=path=>lstatSync(join(p.root,path),{throwIfNoEntry:false})?.isFile()
  if(changed.length || files.length!==added.length || then.index!==now.index || !files.every(regular))
    return {changed:[...changed,...added]}
  return {files}
}
const listed=paths=>paths.slice(0,8).map(path=>JSON.stringify(path)).join(', ')+(paths.length>8?' and '+(paths.length-8)+' more':'')

export function staleCandidate(p,run,token){
  const stale='Stale candidate. Freeze and verify again.'
  if(!p.git || run.phase!=='review' || !run.candidate?.token || token!==run.candidate.token)return stale
  try{
    const {files,changed}=drift(p,run)
    if(changed?.length)return stale+' Changed since the freeze: '+listed(changed)+'.'
    if(!files?.length)return stale
    return 'Stale candidate. The only difference is new untracked files: '+listed(files)+
      '. Inspect them. If a test tool or agent left them, move them to private scratch with stray '+run.id+' '+token+' '+
      (files.length>8?'<each path or folder>':files.map(quote).join(' '))+
      ' and '+(run.verification?.final && !run.verification.hold?'let the tester repeat the registered commands that already started. ':'repeat this command. ')+
      'The reviews stay valid. If they belong to the change, freeze and verify again.'
  }catch{return stale}
}

// Never replaces a file that appeared at the target meanwhile.
function move(from,to){
  mkdirSync(dirname(to),{recursive:true,mode:0o700})
  try{linkSync(from,to)}
  catch(error){
    if(error.code==='EEXIST')throw error
    copyFileSync(from,to,constants.COPYFILE_EXCL)
  }
  unlinkSync(from)
}

export function moveStray(p,run,token,names){
  if(!p.git || run.phase!=='review' || !run.candidate?.token || token!==run.candidate.token)
    throw Error('Use stray only on the current frozen candidate.')
  if(!names.length)throw Error('Name each new file or its folder.')
  const {files}=drift(p,run)
  if(!files?.length)throw Error(files?'Nothing new since the freeze.':'Other files changed since the freeze, or a new one is not a regular file. Freeze and verify again.')
  const belongs=(path,name)=>path===name || path.startsWith(name.replace(/\/$/,'')+'/')
  const unknown=names.filter(name=>!files.some(path=>belongs(path,name)))
  if(unknown.length)throw Error('Not a new untracked file: '+listed(unknown)+'. New since the freeze: '+listed(files)+'.')
  const left=files.filter(path=>!names.some(name=>belongs(path,name)))
  if(left.length)throw Error('Also new since the freeze: '+listed(left)+'. Name every stray file, or freeze and verify again.')
  const scratch=join(p.dir,run.id+'.stray-'+randomBytes(6).toString('hex'))
  const moved=[]
  try{
    for(const path of files){
      move(join(p.root,path),join(scratch,path))
      moved.push(path)
    }
    if(snapshot(p).token!==token)throw Error('The checkout still differs from the reviewed candidate. Freeze and verify again.')
  }catch(error){
    const kept=moved.filter(path=>{
      try{move(join(scratch,path),join(p.root,path));return false}catch{return true}
    })
    throw Error(error.message+(kept.length?' These files could not go back because something else is there now: '+listed(kept)+'. They are in '+scratch+'.':' The files are back in place.'))
  }
  return {scratch,files}
}
