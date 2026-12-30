import {execFileSync} from 'node:child_process'
import {basename} from 'node:path'
import {realpathSync,statSync} from 'node:fs'
import {relative,resolve} from 'node:path'
import {segments} from '../scripts/gate-equivalence.mjs'

const directory='Confirm the working directory with Glob first. Use paths relative to the selected package only once.'
const quoting='Close shell quotes and quote the entire filter. Prefer native Grep with one glob.'
const fetchAdvice='Prepare fetch with git -c core.fsmonitor=false fetch and the verified remote and ref. Do not change global Git configuration.'

// Inspect individual Git invocations, including those after cd and fetch.
// The -c flag is local to one invocation and is never inherited by the next.
export function monitorProblem(command,cwd){
  if(!/\bgit\b/.test(command) || !/\b(?:status|diff|diff-files|diff-index|ls-files|grep|show)\b/.test(command))return
  const configs=new Map()
  for(const [words] of segments(command)){
    if(words[0]==='cd' && words[1]){cwd=resolve(cwd,words.at(-1));continue}
    let i=0
    while(/^(?:command|env|[A-Za-z_]\w*=.*)$/.test(words[i]))i++
    if(basename(words[i++]??'')!=='git')continue
    let dir=cwd,setting
    while(words[i]?.startsWith('-')){
      const flag=words[i++]
      if(flag==='-C')dir=resolve(dir,words[i++]??'')
      else if(flag.startsWith('-C'))dir=resolve(dir,flag.slice(2))
      else if(flag==='-c'){
        const value=words[i++]??''
        if(/^core\.fsmonitor=/i.test(value))setting=value.slice(value.indexOf('=')+1)
      }else if(['--git-dir','--work-tree','--namespace'].includes(flag))i++
    }
    const indexRead=words[i]==='show' && words.slice(i+1).some(arg=>arg.startsWith(':'))
    if(!indexRead && !['status','diff','diff-files','diff-index','ls-files','grep'].includes(words[i]))continue
    if(setting===undefined){
      if(!configs.has(dir)){
        let value=''
        try{value=execFileSync('git',['--no-optional-locks','config','--get','core.fsmonitor'],
          {cwd:dir,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:600}).trim()}catch{}
        configs.set(dir,value)
      }
      setting=configs.get(dir)
    }
    if(setting && !/^(?:false|no|off|0)$/i.test(setting))
      return 'This checkout uses a file monitor. Use git -c core.fsmonitor=false '+words[i]+' with the same arguments. Include -c on every Git read, including after &&. Do not change repository or global settings.'
  }
}

export function fetchProblem(command){
  if(!command.includes('fetch'))return
  for(const [words] of segments(command)){
    if(words[0]!=='git')continue
    let safe=false
    for(let i=1;i<words.length;i++){
      if(words[i]==='-C'){i++;continue}
      if(words[i]==='-c'){
        const arg=words[++i]??''
        if(/^core\.fsmonitor=/i.test(arg))safe=/^core\.fsmonitor=(false|off|0)$/i.test(arg)
        continue
      }
      if(words[i].startsWith('-'))continue
      if(words[i]==='fetch' && !safe)return fetchAdvice
      break
    }
  }
}

// Remove a redundant working directory only for a literal local status
// read. Never change the target, options, or a compound command.
export function sameStatus(command,cwd){
  if(typeof command!=='string'||command.length>4096 || /[\r\n]/.test(command))return
  const m=/^git -c core\.fsmonitor=false -C (?:'([^']+)'|"([^"$\x60\\]+)"|([a-zA-Z0-9_./-]+)) (status(?: (?:-sb|--short|--branch|--porcelain(?:=v[12])?|--untracked-files=(?:all|normal|no)))*)$/.exec(command)
  if(!m)return
  const folder=m[1]??m[2]??m[3]
  if(!folder.startsWith('/') && folder!=='.')return
  try{
    if(realpathSync(folder==='.'?cwd:folder)===realpathSync(cwd))return 'git -c core.fsmonitor=false '+m[4]
  }catch{}
}

// Parse only simple literal command boundaries, retaining the original quoting.
// Never rebuild a shell expression or treat these probes as gate evidence.
export function commandProblem(command,cwd,shell){
  // zsh treats an unquoted question mark as a glob. Skip quoted tokens.
  if(/^\s*(?:[\w]+=[^\s]+\s+)*(?:curl|az|wget)\s/.test(command)){
    for(const part of command.matchAll(/'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]+/g)){
      if(/^(?:--[\w-]+=)?https?:\/\/[^\s?\\]*\?/.test(part[0]))
        return 'Quote the entire URL including the query string. Keep each option separate.'
    }
  }
  if(command.length>16384 || !/^\s*(?:cd|grep|rg|node)\s/.test(command) || /<<|\$\(|\x60/.test(command))return
  const token=/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\.|&&|[;\n]|[^'"\x60&;\\\n]+/y
  const initial=cwd
  let part='',changed=false
  while(token.lastIndex<command.length){
    const at=token.lastIndex
    const item=token.exec(command)?.[0]
    if(!item)return /^['"]/.test(command.slice(at))?quoting:undefined
    if(/^(?:&&|;|\n)$/.test(item)){
      const problem=check(part)
      if(problem)return problem
      part=''
    }else part+=item
  }
  return check(part)

  function check(raw){
    const text=raw.trim()
    const cd=/^cd\s+(?:--\s+)?(?:'([^']+)'|"([^"$\\]+)"|([^\s'"\\$*?~|><]+))$/.exec(text)
    if(cd){
      cwd=resolve(cwd,cd[1]??cd[2]??cd[3])
      changed=true
      // External scratch trees and mounted test paths belong to their own runners.
      if(relative(initial,cwd).split('/')[0]==='..')return
      try{if(!statSync(cwd).isDirectory())return directory}catch{return directory}
      return
    }
    const file=/^node\s+(?:'([^']+\.[cm]?js)'|"([^"$\\]+\.[cm]?js)"|([\w./@-]+\.[cm]?js))(?=\s|$)/.exec(text)
    if(file && changed){
      const target=resolve(cwd,file[1]??file[2]??file[3])
      try{if(!statSync(target).isFile())return directory}catch{return directory}
    }
    if(/^(?:grep|rg)\s/.test(text)){
      const literal=text.replace(/'[^']*'|"[^"]*"/g,'Q')
      if(/\s(?:-g|--(?:glob|include|exclude|exclude-dir))\s+[^\s]*[*?[\]{}]/.test(literal))
        return 'Quote the complete search filter, including a separate -g or --include value. Prefer native Grep.'
      if(changed)return shell(text,cwd,{})
    }
  }
}
