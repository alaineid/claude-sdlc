// A display label only. Never turn a title or an incidental key into a ticket,
// an instruction, a shell command or permission to read the tracker.
import {parse} from './ticket.mjs'

function keyFor(ref){
  if(/^#?[1-9]\d{0,9}$/.test(ref))return ref
  try{
    const item=parse(ref)
    return item.tracker==='azure'?'AB#'+item.key:item.key
  }catch{return undefined}
}

function label(key,text){
  let summary=text.trim().replace(/^(?:[:|,]\s*|[-–]\s+)/u,'')
  if(/(?:https?:\/\/|(?:^|\s)[/~]|[<>]|(?:api[ _-]?key|token|secret|password|authorization)\s*[:=]|\bbearer\s+|\b(?:sk-[a-z0-9-]+|gh[pousr]_\w+))/i.test(summary))
    summary=''
  const title=key && summary?key+': '+summary:key||summary
  if(!title)return
  if(title.length<=120)return title
  return title.slice(0,119).replace(/[\uD800-\uDBFF]$/,'').trimEnd()+'…'
}

export function sessionTitle(args,primary){
  if(typeof args!=='string')return
  const text=args.trim().split(/[\r\n]/,1)[0].replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim()
  const ref=/^(?:(?:ticket|work item|issue) +)?(https:\/\/\S+|AB#[1-9]\d{0,9}|[A-Z][A-Z0-9_]*-[1-9]\d*|#?[1-9]\d{0,9})(?=$|[\s:,|])/i.exec(text)
  const key=ref && keyFor(ref[1].replace(/:$/,''))
  const scoped=primary && keyFor(primary)
  if(scoped && key && key!==scoped && key.replace(/^#/,'')!==scoped.replace(/^AB#/,''))
    return label(scoped,'')
  return label(scoped||key,key?text.slice(ref[0].length):text)
}

export function commandTitle(args){
  const task=args.trim().replace(/^(?:--(?:plan|pr|local|design)(?:\s+|$))+/,'')
  if(task && !task.startsWith('--'))return sessionTitle(task)
}

// Parse display metadata only. Host selection and authentication stay with the coordinator.
export function reviewTitle(args){
  const text=args.trim().split(/[\r\n]/,1)[0].replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim()
  const short=/^(?:(?:PR|MR) *)?([#!]?)([1-9]\d*)(?=$|[\s:])/i.exec(text)
  if(short)return label((short[1]==='!'||/^MR/i.test(text)?'MR !':'PR #')+short[2],text.slice(short[0].length))
  const [ref,...words]=text.split(' ')
  try{
    const url=new URL(ref)
    if(url.protocol==='https:' && !url.username && !url.password){
      const match=/\/(pull|pullrequest|merge_requests)\/([1-9]\d*)(?:\/|$)/i.exec(url.pathname)
      if(match)return label((match[1].toLowerCase()==='merge_requests'?'MR !':'PR #')+match[2],words.join(' '))
    }
  }catch{ /* The current branch may have no explicit PR reference. */ }
  return 'PR review'
}
