import {destinations} from './acceptance.mjs'

// Decode one item, never search arbitrary response text for embedded tickets.
function unwrap(value,depth=0){
  if(!value || value.isError || value.is_error || depth>6)return
  if(typeof value==='string'){
    if(value.length>4*1024*1024)return
    const wrapped=/^<<([\w.-]+)>>[^\n]*\n([\s\S]*)\n<<\/\1>>$/.exec(value.trim())
    return unwrap(JSON.parse(wrapped?.[2]??value),depth+1)
  }
  if(Array.isArray(value))return value.length===1?unwrap(value[0],depth+1):undefined
  if(value.fields && typeof value.fields==='object')return value
  return unwrap(value.structuredContent??(value.type==='text'?value.text:value.content),depth+1)
}

function azureUrls({id,url,_links,fields}){
  if(typeof id!=='string' && !Number.isInteger(id))return
  const projects=new Set()
  let org
  for(const link of [url,_links?.html?.href]){
    if(link===undefined)continue
    if(typeof link!=='string')return
    const match=/^https:\/\/dev\.azure\.com\/([a-z0-9][a-z0-9-]{0,49})\/(?:([^/?#]+)\/)?(?:_apis\/wit\/workitems|_workitems\/edit)\/([1-9]\d{0,9})\/?$/i.exec(link)
    if(!match || match[3]!==String(id) || (org && match[1]!==org))return
    org=match[1]
    if(match[2])projects.add(decodeURIComponent(match[2]))
  }
  if(!org)return
  if(fields['System.TeamProject']!==undefined)projects.add(fields['System.TeamProject'])
  const guid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
  const urls=[]
  // Azure returns the same project by GUID in links and by name in fields.
  if(projects.size>2 || projects.size===2 && new Set([...projects].map(p=>guid.test(p))).size!==2)return
  for(const project of projects){
    if(typeof project!=='string' || !project.trim() || project.length>256 || /^\.{1,2}$|['%/\\?#\x00-\x1f]/.test(project))return
    urls.push('https://dev.azure.com/'+org+'/'+encodeURIComponent(project)+'/_workitems/edit/'+id)
  }
  return urls
}

function jiraUrls({key,id,self}){
  if(typeof key!=='string' || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key) ||
    typeof self!=='string' || (id!==undefined && typeof id!=='string' && !Number.isInteger(id)))return
  const u=new URL(self)
  const issue=/^\/rest\/api\/(?:[23]|latest)\/issue\/([^/]+)\/?$/.exec(u.pathname)?.[1]
  if(u.protocol!=='https:' || u.username || u.password || u.port || !issue ||
    issue!==key && (!/^[1-9]\d*$/.test(issue) || id!==undefined && issue!==String(id)))return
  return [u.origin+'/browse/'+key]
}

// Jira ADF can split a sentence across styled text nodes. Exclude metadata.
function visible(node,depth=0){
  if(typeof node==='string')return node
  if(!node || depth>24)return ''
  if(node.type==='text' && typeof node.text==='string')return node.text
  if(Array.isArray(node.content))return node.content.map(n=>visible(n,depth+1)).join(node.type==='paragraph'?'':' ')
  return ''
}

export function sourceTargets(response){
  try{
    const item=unwrap(response)
    if(!item)return
    const urls=item.key?jiraUrls(item):azureUrls(item)
    if(!urls?.length)return
    const fields=item.key?Object.keys(item.fields).filter(k=>/^acceptance[ _-]*criteria$/i.test(item.names?.[k]??k)):
      ['Microsoft.VSTS.Common.AcceptanceCriteria']
    const targets=new Set()
    for(const field of fields){
      const text=visible(item.fields[field]).replace(/<[^<>]*>|&nbsp;|&#160;/gi,' ')
      // Bound scans of large untrusted fields. Overlap by one full acceptance row.
      for(let i=0;i<text.length && targets.size<2;i+=700)
        for(const target of destinations('check',text.slice(i,i+1400)))targets.add(target)
    }
    if(targets.size)return {urls,targets:['ticket','pr'].filter(t=>targets.has(t))}
  }catch{ /* Malformed or unsupported provider data cannot change the scope. */ }
}
