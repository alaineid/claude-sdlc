// Local account routing belongs to the user, never the checked-out project.
// Only fixed CLI names are permitted. Unknown SSH aliases fail closed.
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join,resolve,sep} from 'node:path'

export function githubCLI(remote,root,owner,repo){
  const match=/^(?:git@([\w.-]+):|https:\/\/github\.com\/|ssh:\/\/git@([\w.-]+)\/)([\w.-]+)\/([\w.-]+)$/.exec(remote)
  if(!match || match[3].toLowerCase()!==owner.toLowerCase() ||
    match[4].replace(/\.git$/,'').toLowerCase()!==repo.toLowerCase())return
  const host=match[1]??match[2]??'github.com'
  let config
  try{config=JSON.parse(readFileSync(join(homedir(),'.claude','delivery-v1','github.json'),'utf8'))}
  catch(e){return e.code==='ENOENT' && host==='github.com'?'gh':undefined}
  const {workAlias,workOwner,workRoot,personalOwner}=config??{}
  if(![workAlias,workOwner,personalOwner].every(value=>typeof value==='string' && /^[\w.-]+$/.test(value)) ||
     workAlias==='github.com' || typeof workRoot!=='string' || !isAbsolute(workRoot) ||
     !isAbsolute(root) || !['github.com',workAlias].includes(host))return
  const path=resolve(workRoot)
  const work=host===workAlias || owner.toLowerCase()===workOwner.toLowerCase() ||
    ((root===path || root.startsWith(path+sep)) && owner.toLowerCase()!==personalOwner.toLowerCase())
  return work?'ghw':'ghp'
}
