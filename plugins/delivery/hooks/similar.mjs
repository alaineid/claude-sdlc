// Suggest where a mistyped path really is. Only a refused call reaches this, so
// no ordinary hook pays for the lookup. Reads the Git index, never file content.
import {execFileSync} from 'node:child_process'
import {isAbsolute,join,relative} from 'node:path'

export function similarPaths(cwd,path){
  try{
    const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],
      {cwd,encoding:'utf8',timeout:800,maxBuffer:2097152,stdio:['ignore','pipe','ignore']})
    // Work from the current folder, so a symlinked checkout path still matches.
    const target=join(git('rev-parse','--show-prefix').trim(),isAbsolute(path)?relative(cwd,path):path).replace(/\/$/,'')
    if(!target || target.startsWith('..') || target.length>400 || /[*?[\]\\\x00-\x1f]/.test(target))return []
    // Try the whole path under another folder first, then shorter endings.
    const parts=target.split('/')
    for(let i=0;i<Math.min(parts.length,4);i++){
      const tail=parts.slice(i).join('/'),found=new Set()
      for(const file of git('ls-files','-z','--',':(top,glob)**/'+tail,':(top,glob)**/'+tail+'/**').split('\0').filter(Boolean)){
        const at=('/'+file+'/').indexOf('/'+tail+'/')
        if(at>=0)found.add(file.slice(0,at+tail.length))
        if(found.size>3)break
      }
      // A common file name in many folders is not a useful suggestion.
      if(found.size)return found.size>3?[]:[...found]
    }
  }catch{ /* No suggestion. The refusal itself does not change. */ }
  return []
}
