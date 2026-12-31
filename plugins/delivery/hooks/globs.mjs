import {lstatSync} from 'node:fs'
import {join} from 'node:path'

// A native Glob may already spell out a short list under this exact checkout.
// Leave the input and Claude permissions intact. Never expand absolute globs.
export function checkoutList({pattern,path},root){
  if(typeof pattern!=='string'||pattern.length>1024||!root||root==='/'||(path!==undefined&&path!==root)||
     /[?*{}[\]\\]/.test(root)||!pattern.startsWith(root+'/{')||!pattern.endsWith('}'))return false
  const names=pattern.slice(root.length+2,-1).split(',')
  if(names.length<2||names.length>32)return false
  return names.every(name=>{
    let file=root
    const parts=name.split('/')
    if(!parts.every(item=>/^[\w.-]+$/.test(item)&&!['.','..','.git'].includes(item.toLowerCase())))return false
    for(const part of parts){
      file=join(file,part)
      try{if(lstatSync(file).isSymbolicLink())return false}
      catch(e){return e.code==='ENOENT'}
    }
    return true
  })
}

// Native Grep and Glob use shell-independent patterns. Flatten only bounded
// positive alternatives. Do not expand shell input, parents or absolute paths.
const guidance='Use one simple glob or split this pattern into smaller searches under a confirmed path.'
export function nativeFilter(tool,input){
  const field=tool==='Glob'?'pattern':'glob'
  const value=input[field]
  if(typeof value!=='string'||!/[{}]/.test(value))return
  // A generated file can carry a braced ID in its name. Match it literally.
  const named=value.replace(/\{([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\}/gi,'[{]$1[}]')
  if(named!==value && !/[{}]/.test(named.replace(/\[[{}]\]/g,'')) && named.length<=1024 && !named.startsWith('/') && !named.split('/').includes('..'))
    return {...input,[field]:named}
  if(value.length>1024 || !/^[\w.*?{},/ @+()-]+$/.test(value))return guidance
  let pos=0,groups=0
  function expand(depth){
    if(depth>5)throw Error()
    const alternatives=[]
    let products=['']
    while(pos<value.length){
      const c=value[pos++]
      if(c==='}' || c===','){
        if(!depth || products.includes(''))throw Error()
        alternatives.push(...products)
        if(alternatives.length>32)throw Error()
        if(c==='}'){
          if(alternatives.length===products.length)throw Error()
          return alternatives
        }
        products=['']
      }else if(c==='{'){
        groups++
        const items=expand(depth+1)
        if(items.length*products.length>32)throw Error()
        products=products.flatMap(prefix=>items.map(item=>prefix+item))
      }else products=products.map(prefix=>prefix+c)
    }
    if(depth)throw Error()
    return products
  }
  try{
    const patterns=expand(0)
    if(patterns.some(s=>s.startsWith('/')||s.split('/').includes('..')))return guidance
    if(groups===1)return
    const flat='{'+patterns.join(',')+'}'
    if(flat.length>2048)return guidance
    return {...input,[field]:flat}
  }catch{return guidance}
}
