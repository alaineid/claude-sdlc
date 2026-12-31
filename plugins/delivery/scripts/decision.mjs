// Only describe a pending workflow decision. This never supplies an answer,
// authorizes a tool, or turns a model response into consent.
import {hash} from './store.mjs'

export function decisionQuestion(run,line){
  if(!line)return
  const key=line.split(' ').at(-2)
  const criterion=run.criteria[Number(key.slice(1))-1]
  let question,description
  if(line.startsWith('approve bootstrap ')){
    question='Create an empty root commit and push it to '+run.bootstrap.target+' on the verified empty origin?'
    description='Initialize that branch with the empty commit only.'
  }else if(line.startsWith('approve deferral ')){
    question='Defer '+key+' for this run? Requirement '+JSON.stringify(criterion)+'. Reason '+JSON.stringify(run.deferrals[key].reason)+'.'
    description='Mark '+key+' as deferred in the report. It will remain incomplete.'
  }else if(line.startsWith('allow push for CI ')){
    question='Push candidate '+run.candidate.token+' for CI before '+key+' passes? Requirement '+JSON.stringify(criterion)+'.'
    description='Let CI run for this candidate. Acceptance still requires a tester pass.'
  }else return
  // A replacement request must have its own question even for identical text.
  const ref=hash(JSON.stringify([line,run.session])).slice(0,16)
  return {questions:[{header:'Delivery',question:question+' ['+run.id+'/'+ref+']',multiSelect:false,options:[
    {label:'Decline',description:'Keep the existing restriction.'},
    {label:'Allow',description}
  ]}]}
}
