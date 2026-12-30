import {after} from 'node:test'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const previous=process.env.HOME
const home=mkdtempSync(join(tmpdir(),'delivery-github-'))
process.env.HOME=home
const dir=join(home,'.claude','delivery-v1')
mkdirSync(dir,{recursive:true})
export const file=join(dir,'github.json')
writeFileSync(file,JSON.stringify({workAlias:'github-work',workOwner:'example-org',workRoot:'/tmp/work',personalOwner:'sample-user'}))
after(()=>{
  if(previous===undefined)delete process.env.HOME
  else process.env.HOME=previous
  rmSync(home,{recursive:true,force:true})
})
