// Test-only original ticket excerpts. Use a private directory outside Git.
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'

let fixtureDir
export function sourceFile(url,scratch){
  if(!scratch && !fixtureDir){
    fixtureDir=mkdtempSync(join(tmpdir(),'delivery source '))
    process.once('exit',()=>rmSync(fixtureDir,{recursive:true,force:true}))
  }
  const path=join(scratch??fixtureDir,randomUUID()+'.txt')
  writeFileSync(path,url+'\nOriginal acceptance condition: an authorized customer can view the changed record.',{mode:0o600})
  return path
}

export function sourceRead(url,path){
  const content=readFileSync(path,'utf8')
  if(!content.startsWith(url+'\n'))throw Error('Wrong fixture ticket')
  const totalLines=content.split('\n').length
  return {hook_event_name:'PostToolUse',tool_name:'Read',tool_input:{file_path:path},tool_response:{
    type:'text',file:{filePath:path,content,numLines:totalLines,startLine:1,totalLines}
  }}
}
