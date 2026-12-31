// Read one explicit Delivery command from a launch prompt or a coordinator message.
// Desktop adds its own headings around whatever the launching session wrote, so
// headings can repeat. Never infer a command from prose around it.
import {Refused} from './desktop.mjs'

const FROM=String.raw`(?: \(from the session that started this one\))?:[ \t]*$`
const TASK=new RegExp('^(?:Task|Next task for you)'+FROM)
const BACKGROUND=new RegExp('^Background'+FROM)
const HOSTED=/^Background \(from the session that started this one\):[ \t]*$/
const LINE=/^[ \t]*\/(?:delivery:)?(?:build-feature|fix-bug|review-pr)\b/
const COMMAND=/^\/(delivery:(?:build-feature|fix-bug|review-pr))[ \t]+([^\x00-\x1f]+)$/

function split(text){
  return text.trim().replace(/\r\n/g,'\n').replace(/^(Task|Next task for you):[ \t]+(?=\/delivery:)/gm,'$1:\n').split('\n')
}
// A Task heading that only introduces another heading says nothing. Drop it, and
// drop blank lines between a Task heading and its command. Keep all other text.
function collapse(lines){
  const out=[]
  for(const line of lines){
    const heading=TASK.test(line) || BACKGROUND.test(line)
    if(heading || LINE.test(line)){
      let end=out.length
      while(end && !out[end-1].trim())end--
      if(end && TASK.test(out[end-1]))out.length=heading?end-1:end
    }
    out.push(line)
  }
  return out
}
function under(lines,index){
  const match=COMMAND.exec(lines[index]??'')
  const args=match?.[2].trim()
  if(!args)throw new Refused('The line right under Task: must be the namespaced command with its arguments on the same line.')
  return {name:match[1],args}
}

// The first prompt of a session that another session started. Returns nothing for an
// ordinary prompt, and throws when a delegated command is present but unclear.
export function launchTask(text){
  const raw=split(text)
  if(!TASK.test(raw[0]) && !HOSTED.test(raw[0]))return
  const lines=collapse(raw)
  const commands=lines.filter(line=>LINE.test(line)).length
  if(!commands)return
  if(commands>1)throw new Refused('The task has more than one Delivery command line. Keep exactly one.')
  const heads=lines.flatMap((line,i)=>TASK.test(line)?[i]:[])
  if(heads.length!==1)throw new Refused('The task has separate Task sections. Keep one, with the command right under it.')
  return under(lines,heads[0]+1)
}

// A later message from the session that started this one.
export function followupTask(body){
  const mentions=body.match(/\/(?:delivery:)?(?:build-feature|fix-bug|review-pr)\b/gi)?.length??0
  if(!mentions)throw new Refused('The latest message from the other session names no Delivery command.')
  if(mentions>1)throw new Refused('The message names more than one Delivery command. Send one message with exactly one.')
  const lines=collapse(split(body))
  const heads=lines.flatMap((line,i)=>/^(?:Next task for you|Task)(?: \(from the session that started this one\))?:/i.test(line)?[i]:[])
  if(!heads.length && COMMAND.test(lines[0]))return under(lines,0)
  if(heads.length>1)throw new Refused('The message has separate Task sections. Keep one, with the command right under it.')
  if(heads.length && TASK.test(lines[heads[0]]) && (!heads[0] || BACKGROUND.test(lines[0])))return under(lines,heads[0]+1)
  // An explicit inline ticket handoff, with the ticket repeated after the command.
  const inline=/^Next task for you: (?:(?:Azure Boards|Azure DevOps|Jira) )?(?:Task|Bug|Issue|Story|Ticket) (?:AB#)?([1-9]\d*|[A-Z][A-Z0-9_]*-\d+)(?:, [^?\r\n]{1,500})?\. Run it with the delivery plugin(?:, as you did for (?:AB#)?(?:[1-9]\d*|[A-Z][A-Z0-9_]*-\d+))?: \/(delivery:(?:build-feature|fix-bug)) \1[ \t]*$/.exec(lines[0])
  if(inline)return {name:inline[2],args:inline[1]}
  throw new Refused('The message mentions a Delivery command but does not assign it. Start the message with Task: and put the command on the next line.')
}
