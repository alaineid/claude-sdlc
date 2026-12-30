// Availability hints only. Never invoke a program or load project configuration.
import {accessSync,constants,statSync,readdirSync} from 'node:fs'
import {delimiter,join,isAbsolute} from 'node:path'

function available(tool){
  const suffixes=process.platform==='win32'?['','.exe','.cmd','.bat']:['']
  for(const dir of (process.env.PATH??'').split(delimiter).filter(isAbsolute)){
    for(const suffix of suffixes)try{
      const path=join(dir,tool+suffix)
      if(!statSync(path).isFile())continue
      accessSync(path,constants.X_OK)
      return true
    }catch{}
  }
  return false
}
const args=process.argv.slice(2)
if(!args.length || args.length>24 || !args.every(name=>/^[a-zA-Z0-9][\w+.-]{0,63}$/.test(name))){
  console.error('Supply up to 24 plain executable names.')
  process.exitCode=1
}else{
  const tools=Object.fromEntries(args.map(tool=>[tool,available(tool)]))
  const result={tools}
  if('terraform' in tools){
    const data=process.env.TF_DATA_DIR||'.terraform'
    const present=path=>{try{return readdirSync(path).length>0}catch{return false}}
    const providerCache=present(join(data,'providers'))
    result.terraform={providerCache,initialized:providerCache?null:false,advice:providerCache?
      'Provider cache found. Confirm backend and module initialization separately before schema or plan.':
      'No provider cache here. Check permitted init prerequisites in an isolated copy before schema or validation. Never apply or migrate state as a probe.'}
  }
  console.log(JSON.stringify(result))
}
