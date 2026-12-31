// Denial-only keys for repeated invocations. Neither a match nor an empty
// result can authorize a launch, reserve a gate or prove that a test ran.
import {realpathSync} from 'node:fs'
import {basename,relative,resolve} from 'node:path'
import {hash} from './store.mjs'

// Inspect simple literal command segments. Preserve quoted separators and
// arguments, ignoring only output redirections. Never evaluate shell text.
export function* segments(command){
  const token=/[ \t\r]+|#[^\n]*|(?:\d*|&)>>?&\d+|(?:\d*|&)>>?|&&|\|\|?|[;&\n]|(?:'[^']*'|"[^"]*"|[^\s'"\\`;&|<>()])+/y
  let words=[],redirect=false
  while(token.lastIndex<command.length){
    const part=token.exec(command)?.[0]
    if(!part)return // Includes heredocs, substitutions and unsupported shell syntax.
    if(/^[ \t\r#]/.test(part))continue
    if(/^(?:\d*|&)>/.test(part)){redirect=!/>&\d+$/.test(part);continue}
    if(/^[;&|\n]/.test(part)){
      if(words.length)yield [words,part]
      words=[]
      redirect=false
    }else if(redirect)redirect=false
    else words.push(part.replace(/'([^']*)'|"([^"]*)"/g,(_,a,b)=>a??b))
  }
  if(words.length && !redirect)yield [words,'']
}

// Strip only known reporting options of the corresponding runner. Keep
// filters, projects, environments, user scripts and forwarded argv distinct.
function reports(args,flags,values){
  const keep=[]
  for(let i=0;i<args.length;i++){
    const arg=args[i]
    if(arg==='--')return keep.concat(args.slice(i))
    if(flags.test(arg))continue
    if(values){
      const name=arg.split(/[=:]/,1)[0]
      if(values.test(name) && (arg!==name || i+1<args.length)){
        if(arg===name)i++
        continue
      }
    }
    keep.push(arg)
  }
  return keep
}

function unittest(args,cwd){
  const rest=reports(args,/^(?:-[bvq]+|--(?:buffer|quiet|verbose|locals))$/,/^--durations$/)
  if(rest.length && rest[0]!=='discover')return rest
  const discovery={s:'.',p:'test*.py',t:null}
  for(let i=1;i<rest.length;i++){
    const part=/^(?:-([spt])=?(.*)|--(start-directory|pattern|top-level-directory)(?:=(.*))?)$/.exec(rest[i])
    if(!part)return rest // Includes a focused -k selection.
    const key=part[1]??part[3][0]
    const value=part[2]||part[4]||rest[++i]
    if(!value)return rest
    discovery[key]=key==='p'?value:relative(cwd,resolve(cwd,value))||'.'
  }
  return ['discover',discovery]
}

function invocation(words,cwd){
  let [bin,...args]=words
  const tool=basename(bin)
  if(['npm','pnpm','yarn'].includes(tool)){
    const keep=[]
    for(let i=0;i<args.length;i++){
      const arg=args[i]
      if(arg==='--' || (keep.length && tool!=='npm')){
        keep.push(...args.slice(i))
        break
      }
      if(['--silent','-s','--quiet'].includes(arg))continue
      if(['--prefix','--cwd'].includes(arg) && args[i+1])cwd=resolve(cwd,args[++i])
      else if(/^--(?:prefix|cwd)=.+/.test(arg))cwd=resolve(cwd,arg.slice(arg.indexOf('=')+1))
      else keep.push(arg)
    }
    args=keep
    if(args[0]==='run' && args[1]==='test')args.shift()
    if(args[0]==='t')args[0]='test'
  }else if(/^python[\d.]*$/.test(tool)){
    while(/^-[Bu]+$/.test(args[0]))args.shift()
    if(args[0]==='-m' && args[1]==='unittest')args=['-m','unittest',...unittest(args.slice(2),cwd)]
    if(args[0]==='-m' && args[1]==='pytest'){
      if(bin==='python'||bin==='python3'){bin='pytest';args=args.slice(2)}
      else args=['-m','pytest',...pytest(args.slice(2))]
    }
  }else if(tool==='git'){
    // These settings never change what a read reports.
    for(;;){
      if(['--no-pager','--no-optional-locks'].includes(args[0]))args=args.slice(1)
      else if(args[0]==='-c' && args[1]==='core.fsmonitor=false')args=args.slice(2)
      else if(args[0]==='-C' && args[1]){cwd=resolve(cwd,args[1]);args=args.slice(2)}
      else break
    }
  }else if(tool==='node' && args.includes('--test'))
    args=reports(args,/^--no-warnings$/,/^--test-reporter(?:-destination)?$/)
  else if(tool==='dotnet' && ['test','vstest','build'].includes(args[0]))
    args=reports(args,/^--?nologo$/,/^(?:-v|-l|--verbosity|--logger|--results-directory)$/)
  else if(/^xunit\.console.*\.exe$/i.test(tool) ||
    (tool==='mono' && /^xunit\.console.*\.exe$/i.test(basename(args[0]??''))))
    args=reports(args,/^-(?:nologo|quiet|verbose)$/,/^-(?:xml|xmlv1|html|nunit|junit)$/)
  if(basename(bin)==='pytest')args=pytest(args)
  return [cwd,[bin,...args]]
}
function pytest(args){
  return reports(args,/^(?:-[qvs]+|--(?:quiet|verbose|showlocals|disable-warnings))$/,
    /^--(?:tb|capture|color|junit-?xml|log-file|durations)$/)
}

export function gateAliases(command,root,cwd=root){
  const keys=new Set()
  function visit(text,dir,depth){
    if(depth>3 || typeof text!=='string' || text.length>65536)return
    for(const [words,op] of segments(text)){
      if(words[0]==='cd' && words.length===2 && ['&&',';','\n'].includes(op)){
        dir=resolve(dir,words[1])
        continue
      }
      let i=0
      while(words[i]){
        const tool=basename(words[i])
        if(/^(?:PYTHONUNBUFFERED|NO_COLOR|FORCE_COLOR|DOTNET_NOLOGO)=/.test(words[i]))i++
        else if(['env','command','exec','time'].includes(tool)){
          i++
          if(words[i]==='--' || (tool==='time' && words[i]==='-p'))i++
        }else if(tool==='timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(words[i+1]))i+=2
        else break
      }
      if(!words[i])continue
      if(/^(?:bash|sh|zsh)$/.test(basename(words[i])) && /^-l?c$/.test(words[i+1])){
        visit(words[i+2],dir,depth+1)
        continue
      }
      let [path,args]=invocation(words.slice(i),dir)
      try {path=realpathSync(path)} catch { /* A separate check validates paths. */ }
      keys.add(hash(JSON.stringify([relative(root,path),args])))
    }
  }
  visit(command,cwd,0)
  return [...keys]
}
