
import {check,find,shape} from './input.js';
import {note,type Context,type State,type Turn,type WorkerRole} from './model.js';
import {acknowledge} from '../bulletin/feed.js';
import {activate,propose} from '../program/decide.js';
import {
  admission,clearStage,dispatch,endShow,openAdmission,pauseShow,resumeShow,startShow,
} from '../show/actions.js';
import {clearTrouble,markReady,reportTrouble} from '../show/readiness.js';
import {attestPack,withdrawPack} from '../show/pack.js';
import {offerHandover,acceptHandover} from '../show/handover.js';
import {receiveArchivedHandover,runArchive} from '../archive/archive.js';
import type {Command} from '../store/store.js';

const targets={
  handoff:offerHandover,
  receive:acceptHandover,
  attest:attestPack,
  withdraw:withdrawPack,
  check:(s:State,c:Context,t:Turn,p:unknown)=>markReady(s,c,t,p),
  headcount:admission,
  start:(s:State,c:Context,t:Turn,p:unknown)=>{shape(p,[]);return startShow(s,c,t);},
  cue:dispatch,
  hold:pauseShow,
  resume:(s:State,c:Context,t:Turn,p:unknown)=>{shape(p,[]);return resumeShow(s,c,t);},
  end:endShow,
  clear:clearStage,
};

const actions={propose,activate,open:openAdmission,trouble:reportTrouble,repair:clearTrouble,ack:acknowledge};

const grants:Record<keyof typeof targets|keyof typeof actions|'archive',readonly WorkerRole[]>={
  propose:['planner'],
  activate:['manager'],
  open:['manager'],
  handoff:['manager'],
  receive:['desk','operator'],
  attest:['manager','operator'],
  withdraw:['manager'],
  check:['manager','operator','desk'],
  headcount:['desk'],
  start:['manager'],
  cue:['operator'],
  hold:['manager'],
  resume:['manager'],
  end:['manager'],
  clear:['manager'],
  trouble:['manager','operator'],
  repair:['manager'],
  ack:['observer','desk'],
  archive:['manager'],
};

export function apply(s:State,c:Context,command:Command) {
  const type=command.type;
  check(Object.hasOwn(grants,type),'operation','场务动作不存在',404);
  const operation=type as keyof typeof grants;
  check(grants[operation].includes(c.actor.role),'role','该职务无权办理此操作',403);

  if (type==='archive') {
    check(command.target===null,'target','归档办理不需要场次号',400);
    check(c.archive,'archive','归档库尚未载入',503);
    return runArchive(s,c,command.args,c.archive);
  }

  if (Object.hasOwn(targets,type)) {
    check(command.target,'target','场次号不能为空',400);
    // 交接的交出侧场次可能已归档：在线场次找不到时走归档复核确认通道。
    if (type==='receive'&&!s.turns.some(t=>t.id===command.target)) {
      check(c.archive,'archive','归档库尚未载入',503);
      return receiveArchivedHandover(s,c,command.target!,command.args,c.archive);
    }
    const t=find(s.turns,command.target,'进行中的场次');
    const run=targets[type as keyof typeof targets];
    const output=run(s,c,t,command.args);
    if (!c.changes.length) note(c,'noop',t.id,{action:type});
    return output;
  }
  check(command.target===null,'target','此操作不需要场次号',400);
  return actions[type as keyof typeof actions](s,c,command.args);
}
