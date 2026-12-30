import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'

function id(text) {
  if(!/^[1-9][0-9]{0,9}$/.test(text)) throw Error('Expected Azure work item number')
  return Number(text)
}
function organization(value) {
  if(!/^[A-Za-z0-9][A-Za-z0-9-]{0,49}$/.test(value))throw Error('Expected Azure organization slug')
  return value
}
export function parse(ref) {
  if(typeof ref!=='string')throw Error('Missing reference')
  if (/^https:\/\//i.test(ref)){
    const url=new URL(ref)
    if(url.username||url.password||url.port) throw Error('Invalid tracker URL')
    const azure=/^\/([^/]+)\/([^/]+)\/_workitems\/edit\/(\d+)\/?$/i.exec(url.pathname)
    if(url.hostname==='dev.azure.com'&&azure)
      return {tracker:'azure',org:organization(azure[1]),project:decodeURIComponent(azure[2]),key:id(azure[3])}
    const jira=/^\/browse\/([A-Z][A-Z0-9_]*-[1-9]\d*)\/?$/i.exec(url.pathname)
    if(jira) return {tracker:'jira',site:url.origin,key:jira[1].toUpperCase()}
    throw Error('Unsupported ticket URL')
  }
  if(/^AB#\d+$/i.test(ref))return {tracker:'azure',key:id(ref.slice(3))}
  if(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/i.test(ref))return {tracker:'jira',key:ref.toUpperCase()}
  throw Error('Use a Jira key, AB#number or ticket URL')
}
export function retrieve(ref,context,exec=execFileSync) {
  const t=parse(ref)
  function get(cmd,args) {
    try {return JSON.parse(exec(cmd,args,{encoding:'utf8',timeout:25000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']}))}
    catch {throw Error('Ticket read failed. Check the configured integration, account and access.')}
  }
  if(t.tracker==='azure'){
    if(t.org&&context&&t.org!==context)throw Error('Azure organization mismatch')
    const org=organization(t.org||context||'')
    const item=get('az',['boards','work-item','show','--id',String(t.key),'--organization','https://dev.azure.com/'+org,'--output','json','--only-show-errors'])
    if(item.id!==t.key||!item.fields||t.project&&item.fields['System.TeamProject']!==t.project)throw Error('Wrong Azure item or project')
    const f=item.fields
    return {...t,org,project:f['System.TeamProject'],type:f['System.WorkItemType'],revision:item.rev,title:f['System.Title'],description:f['System.Description'],acceptance:f['Microsoft.VSTS.Common.AcceptanceCriteria'],reproduction:f['Microsoft.VSTS.TCM.ReproSteps'],state:f['System.State']}
  }
  if(t.site && context!==t.site)throw Error('Confirm the configured Jira site before fetching a URL')
  const item=get('acli',['jira','workitem','view',t.key,'--json','--fields','*all'])
  if(item.key!==t.key||!item.fields||t.site&&(!item.self||new URL(item.self).origin!==t.site))throw Error('Wrong Jira item or site')
  const f=item.fields
  const acceptance=Object.entries(f).filter(([k])=>/acceptance criteria|repro steps/i.test(item.names?.[k]||k))
  return {...t,title:f.summary,description:f.description,status:f.status?.name,acceptance:Object.fromEntries(acceptance)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const [, ,op,ref,context]=process.argv
    if(!['parse','get'].includes(op))throw Error('Expected parse or get')
    console.log(JSON.stringify(op==='parse'?parse(ref):retrieve(ref,context)))
  } catch(e){console.error(e.message);process.exitCode=1}
}
