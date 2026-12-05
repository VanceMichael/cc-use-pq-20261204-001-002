
import {check,choice,find,key,shape,string} from '../domain/input.js';
import {note,recent,type Context,type State,type Turn} from '../domain/model.js';
import {reservations} from '../program/capacity.js';
import {fingerprint} from '../store/json.js';
import {deviceIssue,gate,inside,pendingCues} from './readiness.js';

export interface HandoverSnapshot {
  from:string;
  to:string;
  programme:number;
  status:string;
  inside:number;
  clearAt:number|null;
  shared:{kind:string;resource:string;plannedFree:number;nextNeed:number}[];
  devices:{device:string;fault:string|null}[];
  pending:string[];
  nextStaff:string[];
}

export interface Handover {
  id:string;
  slot:string;
  next:string;
  state:'pending'|'confirmed';
  programme:number;
  createdAt:number;
  enteredBy:string;
  reason:string;
  deltaHash:string;
  /** 发出当时两边看到的状态快照；归档后据此回读与条件复核。 */
  snapshot:HandoverSnapshot;
  acknowledgedAt:number|null;
  acknowledgedBy:string|null;
}

function compared(s:State,t:Turn,nextId:string):HandoverSnapshot {
  const schedule=recent(s);
  const next=find(schedule.slots,nextId,'后续场次');
  check(next.starts>t.slot.starts,'handover-order','接班应是开始计划更晚的场次');
  const old=reservations(s,t.slot);
  const future=reservations(s,next);
  const mine=new Map(old.map(r=>[r.kind+':'+r.resource,r]));
  const shared=future.filter(r=>mine.has(r.kind+':'+r.resource)).map(r=>({
    kind:r.kind,resource:r.resource,
    plannedFree:mine.get(r.kind+':'+r.resource)!.end,
    nextNeed:r.start,
  }));
  check(shared.length>0,'unrelated','所选后续场次没有共同场务资源');
  const critical=pendingCues(t).filter(c=>c.critical).map(c=>c.id);
  const devices=shared.filter(r=>r.kind==='device').map(r=>({
    device:r.resource,fault:deviceIssue(s,r.resource)?.id??null,
  }));
  return {
    from:t.id,to:next.id,programme:schedule.revision,
    status:t.status,inside:inside(t),clearAt:t.status==='closed'?t.changedAt:null,
    shared,devices,pending:critical,
    nextStaff:next.crew,
  };
}

function hash(d:HandoverSnapshot) {
  return fingerprint({
    from:d.from,to:d.to,programme:d.programme,status:d.status,inside:d.inside,clearAt:d.clearAt,
    shared:d.shared,devices:d.devices,pending:d.pending,nextStaff:d.nextStaff,
  });
}

/** 供归档回读复核使用：按当前在线日程重算交接两边状态。 */
export function compareHandover(s:State,t:Turn,nextId:string):HandoverSnapshot {
  return compared(s,t,nextId);
}

export function handoverHash(d:HandoverSnapshot):string {
  return hash(d);
}

export function offerHandover(s:State,c:Context,t:Turn,raw:unknown) {
  const d=shape(raw,['id','next','reason']);
  const id=key(d.id,'交接编号');
  const next=key(d.next,'接班场次');
  const reason=string(d.reason,'交接说明',380);
  check(!s.handovers.some(v=>v.id===id),'handover','交接编号已经使用');
  const current=compared(s,t,next);
  const entry:Handover={
    id,slot:t.id,next,state:'pending',programme:current.programme,
    createdAt:c.at,enteredBy:c.actor.id,reason,deltaHash:hash(current),
    snapshot:current,
    acknowledgedAt:null,acknowledgedBy:null,
  };
  s.handovers.push(entry);
  note(c,'handover',t.id,{id,next});
  return {entry,current};
}

export function acceptHandover(s:State,c:Context,t:Turn,raw:unknown) {
  const d=shape(raw,['id','confirmation']);
  const entry=find(s.handovers,key(d.id,'交接编号'),'交接');
  const mark=choice(d.confirmation,['observed'],'确认方式');
  const current=checkHandoverConfirm(s,t,entry,c.actor);
  entry.state='confirmed';
  entry.acknowledgedBy=c.actor.id;
  entry.acknowledgedAt=c.at;
  note(c,'handover-confirm',t.id,{id:entry.id,confirmation:mark});
  return {entry,current};
}

/**
 * 交接确认的统一条件复核：对在线场次与已归档（从归档库还原的）出场次同样适用。
 * 任何排程改期、人员/资源/故障/人数变化都会使快照哈希失配。
 */
export function checkHandoverConfirm(s:State,t:Turn,entry:Handover,actor:{id:string}) {
  check(entry.slot===t.id,'handover-slot','该凭单属于另一场次');
  check(entry.state==='pending','handover','交接已经确认');
  const current=compared(s,t,entry.next);
  check(current.nextStaff.includes(actor.id),'handover-staff','需后续场次实际值守人员确认');
  check(entry.enteredBy!==actor.id,'handover-review','同一人不能代办两侧');
  check(hash(current)===entry.deltaHash,'handover-stale','场次或接班状态变化，请重新发出交接');
  return current;
}

export function handoverBoard(s:State,slot:string,archive?:{getShow(id:string):Turn|undefined;listHandovers(slot?:string):Handover[]}|null) {
  const live=s.turns.find(v=>v.id===slot);
  const archivedTurn=!live?archive?.getShow(slot):undefined;
  const t=live??archivedTurn;
  check(t,'slot','场次不存在：'+slot,404);
  const allHandovers=[...s.handovers,...(archive?.listHandovers()??[])];
  const seen=new Set<string>();
  const transfers=allHandovers
    .filter(v=>(v.slot===slot||v.next===slot)&&!seen.has(v.id)&&seen.add(v.id))
    .map(h=>{
      const from=s.turns.find(v=>v.id===h.slot)??archive?.getShow(h.slot);
      const stillScheduled=recent(s).slots.some(v=>v.id===h.next);
      if (!from||!stillScheduled) return {entry:h,valid:false,current:null};
      let update:HandoverSnapshot|null=null;
      try {
        update=compared(s,from,h.next);
      } catch {
        return {entry:h,valid:false,current:null};
      }
      return {entry:h,valid:hash(update)===h.deltaHash,current:update};
    });
  const ready=gate(s,t);
  return {
    slot,status:t.status,archived:!live,transfers,
    confirmed:transfers.filter(x=>x.valid&&x.entry.state==='confirmed').length,
    pending:transfers.filter(x=>x.valid&&x.entry.state==='pending').length,
    stale:transfers.filter(x=>!x.valid).length,
    preparation:ready.lacking,
  };
}
