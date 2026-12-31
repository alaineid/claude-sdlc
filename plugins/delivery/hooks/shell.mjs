// SessionStart sets up a conditional Bash environment. No PATH shim, shell
// command rewriting, git config writes, or changes to the parent process.
import {appendFileSync,constants,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {hash} from '../scripts/store.mjs'
import {quote} from '../scripts/commands.mjs'

export const sessionDir=session=>join(homedir(),'.claude','delivery-v1','shell',hash(session))
export function scopeShell(session,root){
  if(!session)return
  const dir=sessionDir(session),active=join(dir,'active')
  try{
    if(!root){unlinkSync(active);return}
    if(!isAbsolute(root)||/[\r\n]/.test(root))return
    // Never introduce files during a check if the host did not load our environment.
    if(!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())return
    const stat=lstatSync(active,{throwIfNoEntry:false})
    if(stat?.isFile() && stat.size<=4096 && readFileSync(active,'utf8')===root+'\n')return
    const temp=join(dir,randomUUID())
    writeFileSync(temp,root+'\n',{mode:0o600,flag:'wx'})
    renameSync(temp,active)
  }catch{ /* Optional isolation. Do not change permissions on a failed hook. */ }
}

export function environment(session){
  const dir=sessionDir(session),marker=quote(join(dir,'active')),pids=quote(join(dir,'shells'))
  // Use a single static script. A checkout name is read as data, never sourced.
  // Append after existing Git config pairs, including the caller's account settings.
  return [
    '',
    'if [ -f '+marker+' ] && IFS= read -r _delivery_root < '+marker+'; then',
    '  case "$PWD/" in',
    '    "$_delivery_root/"*)',
    // Match other shells: pass an unmatched pattern on as text. A search filter
    // such as --include=*.ts then works with or without quotes.
    '      if [ -n "${ZSH_VERSION:-}" ]; then setopt no_nomatch; fi',
    '      case "${GIT_CONFIG_COUNT:-0}" in',
    '        *[!0-9]*|0?*|?????*) ;;',
    '        *)',
    '          export "GIT_CONFIG_KEY_${GIT_CONFIG_COUNT:-0}=core.fsmonitor"',
    '          export "GIT_CONFIG_VALUE_${GIT_CONFIG_COUNT:-0}=false"',
    '          export GIT_CONFIG_COUNT=$((${GIT_CONFIG_COUNT:-0}+1))',
    '          ;;',
    '      esac',
    '      if [ ! -L '+pids+' ]; then printf "%s\\n" "$$" 2>/dev/null >> '+pids+' || true; fi',
    '      ;;',
    '  esac',
    '  unset _delivery_root',
    'fi',''
  ].join('\n')
}

// True only when this session loaded the environment above and a shell has
// already run it inside this checkout. Otherwise callers keep their own checks.
export function shellReady(session,cwd){
  if(!session||typeof cwd!=='string')return false
  try{
    const dir=sessionDir(session),file=name=>lstatSync(join(dir,name))
    if(![file('active'),file('globs'),file('shells')].every(stat=>stat.isFile()) || !file('shells').size || file('active').size>4096)return false
    const root=readFileSync(join(dir,'active'),'utf8').replace(/\n$/,'')
    return isAbsolute(root) && (cwd+'/').startsWith(root+'/')
  }catch{return false}
}

export function install(event,file=process.env.CLAUDE_ENV_FILE){
  if(event.hook_event_name!=='SessionStart'||!event.session_id||!file||!isAbsolute(file))return
  mkdirSync(sessionDir(event.session_id),{mode:0o700,recursive:true})
  appendFileSync(file,environment(event.session_id),{
    flag:constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,mode:0o600})
  try{writeFileSync(join(sessionDir(event.session_id),'globs'),'',{mode:0o600,flag:'wx'})}catch(error){if(error.code!=='EEXIST')throw error}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{install(JSON.parse(readFileSync(0,'utf8')))}
  catch{console.error('Delivery could not prepare child Git settings. Check the session environment before running tests.')}
}
