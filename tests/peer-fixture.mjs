// Synthetic Desktop metadata in an isolated test home. No real chat or tracker data.
import {randomUUID} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

export function exampleTask(kind,id='2608'){
  return 'Next task for you: Azure Boards Task '+id+', "Add the remaining fields", from your hand-over list. '+
    'Run it with the delivery plugin, as you did for 2463: /delivery:'+kind+' '+id+
    '\n\nShow the dry run and ask before writing. No release or merge.'
}

export function peerFixture(home,sessionId,body){
  const ownerAccountUuid=randomUUID(),ownerOrganizationUuid=randomUUID(),parent=randomUUID()
  const sender='local_'+randomUUID()
  const support=process.platform==='darwin'?join(home,'Library/Application Support'):
    process.platform==='win32'?join(home,'AppData/Roaming'):join(home,'.config')
  const dir=join(support,'Claude/claude-code-sessions',ownerAccountUuid,ownerOrganizationUuid)
  mkdirSync(dir,{recursive:true})
  const file=join(dir,sender+'.json')
  writeFileSync(file,JSON.stringify({sessionId:sender,cliSessionId:parent}))
  const launch={type:'derived-from',sessionId,sessions:[{type:'claude_code_session',via:'launch',id:parent,started:sessionId}]}
  const bridge={type:'bridge-session',sessionId,ownerAccountUuid,ownerOrganizationUuid}
  const row={type:'user',sessionId,cwd:home,uuid:randomUUID(),timestamp:new Date().toISOString(),
    isSidechain:false,isMeta:true,promptSource:'system',turnOrigin:'peer',entrypoint:'claude-desktop',
    origin:{kind:'peer',hostInjected:true,from:sender,name:'Coordinator',body},
    message:{role:'user',content:'Another Claude session sent a message:\n<cross-session-message from="'+sender+
      '" from-name="Coordinator">\n'+body+'\n</cross-session-message>\n\nHost reminder.'}}
  return {launch,bridge,row,file}
}
