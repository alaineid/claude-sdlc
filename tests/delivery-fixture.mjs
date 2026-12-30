import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

export const plugin=fileURLToPath(new URL('../plugins/delivery/',import.meta.url))
export const session='run-fixture-1234'
export function fixture(t,kind,{slash=false,domains='none',tier='standard',criterion='Guard rejects edits'}={}){
  const cwd=mkdtempSync(join(tmpdir(),'delivery run '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const opts={cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:cwd,TMPDIR:tmpdir(),GIT_CONFIG_NOSYSTEM:'1'}}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',...args],opts)
  const write=(path,text)=>writeFileSync(join(cwd,path),text)
  git('init','-qb','task')
  mkdirSync(join(cwd,'outputs'))
  write('CLAUDE.md','1. **'+'\x60outputs/\x60'+'** contains generated files. Never edit them by hand.\n2. **\x60src/\x60** is ordinary code.')
  write('outputs/core.xml','base')
  git('add','.')
  git('commit','-qm','base')
  const cli=(...args)=>spawnSync(process.execPath,[plugin+'scripts/run.mjs',...args],opts)
  const pre=(command,more)=>hook('preflight','Bash',{command},more).permissionDecisionReason
  if(slash){
    hook('approval','',{}, {hook_event_name:'UserPromptSubmit',prompt:'/'+kind+' --local guard'})
    assert.match(pre('git fetch origin')??'',/core.fsmonitor=false/)
    assert.equal(pre('git -c core.fsmonitor=false fetch origin'),undefined)
  }
  const start=JSON.parse(cli('start',kind,session,tier,'local',domains,'Add guard',criterion).stdout)
  const call=(op,...args)=>cli(op,start.id,...args)
  const run=(...args)=>{
    const res=call(...args)
    assert.equal(res.status,0,res.stderr)
    return JSON.parse(res.stdout)
  }
  function hook(name,tool_name,tool_input,more={}){
    const input=JSON.stringify({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name,tool_input,permission_mode:'auto',...more})
    return JSON.parse(execFileSync(process.execPath,[plugin+'hooks/'+name+'.mjs'],{...opts,input})||'{}').hookSpecificOutput??{}
  }
  const stop=(role,extra={})=>hook('usage','Agent',{}, {hook_event_name:'SubagentStop',agent_id:role+'1',
    agent_type:'delivery:'+role,last_assistant_message:'Completed the scoped assignment',...extra})
  const post=(command,tool_response,extra)=>hook('observe','Bash',{command},{hook_event_name:'PostToolUse',tool_response,...extra})
  return {cwd,git,start,call,run,hook,pre,post,write,stop}
}
