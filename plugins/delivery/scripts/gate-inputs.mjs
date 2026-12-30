// Local checks only. Never execute a test, import a project module, or infer
// a build command. One group represents interchangeable files for one input.
import {lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join,relative,resolve} from 'node:path'

function safe(path){
  return typeof path==='string' && path.length<=512 && !/[\x00-\x1f\\:*?[\]{}$~|]/.test(path) &&
    path.split('/').every(part=>part && !['.','..','.git'].includes(part.toLowerCase()))
}
function inspect(root,path){
  if(!safe(path))return
  try{
    let file=root,stat
    for(const part of path.split('/')){
      if(stat && !stat.isDirectory())return
      file=join(file,part)
      stat=lstatSync(file)
      if(stat.isSymbolicLink())return
    }
    return stat
  }catch{return}
}

export function requires(run,key,paths){
  const index=/^G[1-9]\d*$/.test(key)?Number(key.slice(1))-1:-1
  if(!run.work?.gates[index] || run.verification?.final || run.verification?.hold ||
    !paths.length || paths.length>64 || !paths.every(safe))
    throw Error('Before final, supply an existing gate and literal checkout-relative prerequisite files')
  const required=run.work.requiredFiles??={}
  required[key]=[...new Set([...(required[key]??[]),...paths])]
}

export function missingInputs(run,key){
  const result={}
  for(const [i] of (run.work?.gates??[]).entries()){
    const id='G'+(i+1)
    if(key && id!==key)continue
    const groups=[...(run.work.sources?.[id]??[]).map(path=>[path]),...(run.work.requiredFiles?.[id]??[]).map(path=>[path]),...(run.work.inferred?.[id]??[])]
    const missing=groups.filter(group=>!group.some(path=>inspect(run.root,path)?.isFile()))
    if(missing.length)result[id]=missing
  }
  return Object.keys(result).length?result:undefined
}

// Recognize straightforward unittest package fixtures with an explicit
// assertTrue(CONSTANT.is_file()). Only inspect literal project-root paths
// and a bounded list of literal configuration alternatives. Unknown runners,
// dynamic imports and other layouts use explicit "requires" entries.
export function discoverInputs(root,parsed){
  if(!parsed)return []
  const [dir,[bin,...argv]]=parsed
  const exe=bin.split('/').at(-1)==='mono'?argv[0]:bin
  if(/(?:^|\/)xunit\.console[\w.-]*\.exe$/i.test(exe)){
    const dll=argv[exe===bin?0:1]
    if(!/\.dll$/i.test(dll))return []
    const path=relative(root,resolve(root,dir,dll))
    return safe(path)?[[path]]:[]
  }
  if(!/(?:^|\/)python[\d.]*$/.test(bin))return []
  const module=argv.indexOf('-m')
  if(module<0 || argv[module+1]!=='unittest' || argv[module+2]!=='discover')return []
  const opts=argv.slice(module+3)
  if(opts.some(s=>s.startsWith('-k')))return []
  const flag=(short,long,fallback)=>{
    const i=opts.findIndex(s=>s===short || s===long)
    return i<0?fallback:opts[i+1]
  }
  const start=flag('-s','--start-directory','.')
  const pattern=flag('-p','--pattern','test*.py')
  if(!start || !pattern || !/^[\w.-]*\*?[\w.-]*\.py$/.test(pattern))return []
  const folder=relative(root,resolve(root,dir,start))
  if(folder && !inspect(root,folder)?.isDirectory())return []
  const match=new RegExp('^'+pattern.replaceAll('.','\\.').replace('*','.*')+'$')
  const groups=[]
  let bytes=0,count=0
  try{
    for(const name of readdirSync(join(root,folder))){
      if(!match.test(name) || ++count>512)continue
      const path=join(folder,name),stat=inspect(root,path)
      if(!stat?.isFile() || stat.size>256*1024 || (bytes+=stat.size)>4*1024*1024)continue
      const body=readFileSync(join(root,path),'utf8')
      const level=/^ROOT\s*=\s*Path\(__file__\)\.resolve\(\)\.parents\[(\d+)\]/m.exec(body)
      if(level?Number(level[1])!==(folder?folder.split('/').length:0):
        !/^ROOT(?:,\s*\w+)*\s*=\s*\w+\.ROOT\b/m.test(body))continue
      for(const [,key] of body.matchAll(/\bself\.assertTrue\(\s*([A-Z][A-Z_0-9]*)\.is_file\(\)/g)){
        const assignment=new RegExp('^'+key+'\\s*=\\s*','m').exec(body)
        if(!assignment)continue
        const expression=body.slice(assignment.index+assignment[0].length,assignment.index+800)
        const simple=/^ROOT\s*\/\s*['"]([^'"\n]+)['"][ \t]*(?:#.*)?$/m.exec(expression)
        const options=/^next\(\s*\(path for path in \(ROOT\s*\/\s*f['"]([^'"\n]+)['"]\s+for (\w+) in \((['"\w ,]+)\)\) if path\.is_file\(\)\)/.exec(expression)
        let paths=[]
        if(simple?.index===0)paths=[simple[1]]
        if(options && options[1].includes('{'+options[2]+'}')){
          const values=options[3].split(',').map(s=>/^['"](\w+)['"]$/.exec(s.trim())?.[1])
          if(values.every(Boolean))paths=values.map(s=>options[1].replace('{'+options[2]+'}',s))
        }
        if(paths.length && paths.length<=8 && paths.every(safe))groups.push(paths)
        if(groups.length===64)return groups
      }
    }
  }catch{ /* An incomplete scan is not evidence of readiness. */ }
  return groups
}

// Record only literal checkout paths that existed at registration. Build
// outputs (e.g. an xUnit DLL) may legitimately be created by an earlier gate.
export function sourceFiles(root,parsed){
  if(!parsed)return []
  const [dir,[bin,...args]]=parsed
  const name=bin.split('/').at(-1)
  let paths=[]
  const py=/^python[\d.]*$/.test(name)
  if(py && args.includes('discover') && args[args.indexOf('discover')-1]==='unittest'){
    const opts=args.slice(args.indexOf('discover')+1)
    const option=(key,long,fallback)=>{
      const index=opts.findIndex(x=>x===key||x===long||x.startsWith(long+'='))
      if(index<0)return fallback
      return opts[index].includes('=')?opts[index].slice(long.length+1):opts[index+1]
    }
    const folder=option('-s','--start-directory','.')
    const pattern=option('-p','--pattern')
    if(folder && pattern && /^[\w.-]+\.py$/.test(pattern))paths=[join(folder,pattern)]
  }else if(name==='node' && args.includes('--test')){
    paths=args.slice(args.indexOf('--test')+1).filter(s=>!s.startsWith('-') && /\.[cm]?[jt]sx?$/.test(s))
  }else if(name==='pytest' || py && args.includes('pytest')){
    paths=args.filter(s=>!s.startsWith('-') && /\.py(?:::|$)/.test(s)).map(s=>s.split('::')[0])
  }else if((py || name==='node') && args[0] && !args[0].startsWith('-') && /\.(?:py|[cm]?js)$/.test(args[0])){
    paths=[args[0]]
  }else if(name==='dotnet' && ['build','test'].includes(args[0]) && /\.(?:[cfv]sproj|vbproj|slnx?)$/i.test(args[1]))paths=[args[1]]
  return [...new Set(paths.map(file=>relative(root,resolve(root,dir,file))).filter(safe))]
}

export function checkSources(run,id,paths=run.work?.sources?.[id]??[]){
  const missing=paths.filter(file=>!inspect(run.root,file)?.isFile())
  if(missing.length)throw Error(id+' test input disappeared: '+missing.join(', ')+'. Confirm equivalent coverage and rebind only '+id+' before final. Never drop a required check.')
}
export const existingSources=(root,paths)=>paths.filter(file=>inspect(root,file)?.isFile())
