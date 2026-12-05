
import {check,choice,key,keys,shape} from '../domain/input.js';
import {fingerprint} from '../store/json.js';
import type {Context,State} from '../domain/model.js';
import {
  checkHandoverConfirm,compareHandover,handoverHash,
  type Handover,type HandoverSnapshot,
} from '../show/handover.js';
import type {Notice,ReleaseFact,Turn} from '../domain/model.js';
import {ArchiveDb,type ArchiveJobRow} from './store.js';

export interface ArchiveItemPlan {
  slot:string;
  turn:Turn;
  notices:Notice[];
  handovers:Handover[];
  noticeSequences:number[];
  pendingHandoverIds:string[];
}

export interface ArchiveExcluded {
  slot:string;
  status:string;
  reason:'running'|'not-cleared'|'already-archived'|'unknown';
}

export interface ArchivePlan {
  revision:number;
  token:string;
  jobId:string;
  scope:string[];
  eligible:ArchiveItemPlan[];
  excluded:ArchiveExcluded[];
  moves:{shows:number;notices:number;handovers:number};
  warnings:{code:string;slot?:string;detail:unknown}[];
  retains:{kind:string;label:string;value:unknown}[];
}

interface PlanRaw {
  slots?:unknown;
}

function planRaw(raw:unknown):PlanRaw {
  const d=shape(raw??{},[],['slots']);
  return {slots:d.slots};
}

/** 计算归档预计清单：哪些已清场场次可转走，哪些在线内容必须保留。纯读，不落库。 */
export function buildArchivePlan(s:State,raw:unknown={}):ArchivePlan {
  const d=planRaw(raw);
  const requested=d.slots===undefined?null:keys(d.slots,'归档场次',0,200);
  const excluded:ArchiveExcluded[]=[];
  const items:ArchiveItemPlan[]=[];

  const consider=(id:string)=>{
    const turn=s.turns.find(t=>t.id===id);
    if (turn) {
      if (turn.status==='closed') {
        const notices=s.notices.filter(n=>n.slot===id);
        const handovers=s.handovers.filter(h=>h.slot===id);
        items.push({
          slot:id,turn,notices,handovers,
          noticeSequences:notices.map(n=>n.sequence),
          pendingHandoverIds:handovers.filter(h=>h.state==='pending').map(h=>h.id),
        });
      } else {
        excluded.push({slot:id,status:turn.status,
          reason:turn.status==='cancelled'?'not-cleared':'running'});
      }
      return;
    }
    if (s.releases.some(r=>r.slot===id)) {
      excluded.push({slot:id,status:'archived',reason:'already-archived'});
      return;
    }
    excluded.push({slot:id,status:'missing',reason:'unknown'});
    check(false,'slot','归档场次不存在：'+id,404);
  };

  if (requested) {
    check(requested.length>0,'slots','请至少指定一个归档场次',400);
    for (const id of requested) consider(id);
  } else {
    for (const t of s.turns) {
      if (t.status==='closed') consider(t.id);
      else excluded.push({slot:t.id,status:t.status,
        reason:t.status==='cancelled'?'not-cleared':'running'});
    }
  }

  const scope=items.map(i=>i.slot).sort();
  const noticeCount=items.reduce((n,i)=>n+i.notices.length,0);
  const handoverCount=items.reduce((n,i)=>n+i.handovers.length,0);
  const token=fingerprint({revision:s.revision,scope,noticeSeq:s.noticeSeq??0});
  const jobId='arc-'+fingerprint(scope).slice(0,16);

  const warnings:ArchivePlan['warnings']=[];
  for (const item of items) {
    const lagging=s.receipts.filter(r=>item.noticeSequences.some(seq=>seq>r.sequence));
    if (lagging.length) {
      warnings.push({code:'pending-notices',slot:item.slot,detail:{
        sequences:item.noticeSequences,
        consumers:lagging.map(r=>({consumer:r.consumer,confirmed:r.sequence})),
        note:'欠收公告随细账转入归档库，原序号不变，接收方仍可按游标拉取与确认',
      }});
    }
    for (const h of item.handovers.filter(h=>h.state==='pending')) {
      warnings.push({code:'pending-handover',slot:item.slot,detail:{
        id:h.id,next:h.next,offeredAt:h.createdAt,enteredBy:h.enteredBy,
        note:'未确认交接连同两边状态快照归档；条件未变可继续确认，改期或资源变化后按 handover-stale 拒绝',
      }});
    }
  }

  const retainedSlots=[...new Set([...s.releases.map(r=>r.slot),...scope])].sort();
  const retains:ArchivePlan['retains']=[
    {kind:'notice-sequence',label:'公告全局序号高水位（归档不重新编号）',
      value:s.noticeSeq??s.notices.at(-1)?.sequence??0},
    {kind:'receipts',label:'接收方确认游标（继续驱动欠收拉取）',
      value:s.receipts.map(r=>({consumer:r.consumer,sequence:r.sequence,at:r.at}))},
    {kind:'release-ledger',label:'在线舞台释放台账（下一场安全校验使用的权威时刻）',value:retainedSlots},
    {kind:'programmes',label:'已发布日程版本（/programme?revision 仍可回读）',
      value:s.programmes.map(p=>p.revision)},
    {kind:'registry',label:'名录（人员/舞台/设备/节目版本）',
      value:{workers:s.workers.length,stages:s.stages.length,devices:s.devices.length,editions:s.editions.length}},
    {kind:'event-journal',label:'命令与事件落账表保留全部流水',value:'events/commands'},
  ];

  return {
    revision:s.revision,token,jobId,scope,eligible:items,excluded,
    moves:{shows:items.length,notices:noticeCount,handovers:handoverCount},
    warnings,retains,
  };
}

export class ArchiveInterrupted extends Error {
  constructor(readonly code='archive-interrupted') {
    super('归档写入在条目中途停止');
  }
}

export interface TransferResult {
  processed:number;
  notices:number;
  handovers:number;
  resumed:boolean;
}

/**
 * 逐条把计划条目写入归档库。每条目一个事务且全部主键幂等；
 * hooks.failAfterItems 用于模拟写到一半停止（测试/故障恢复演练）。
 */
export function transferItems(
  archive:ArchiveDb,
  items:ArchiveItemPlan[],
  jobId:string,
  at:number,
  hooks:{failAfterItems?:number}={},
):TransferResult {
  const doneSlots=archive.doneItemSlots(jobId);
  const resumed=doneSlots.size>0;
  let notices=0;
  let handovers=0;
  let processed=0;
  items.forEach((item,index)=>{
    archive.transaction(()=>{
      archive.putShow(item.turn,jobId,at);
      for (const n of item.notices) archive.putNotice(n,jobId);
      for (const h of item.handovers) archive.putHandover(h,jobId,at);
      archive.markItem(jobId,item.slot,'done',item.notices.length,item.handovers.length,at);
    });
    notices+=item.notices.length;
    handovers+=item.handovers.length;
    processed+=1;
    const job=archive.getJob(jobId);
    if (job) {
      job.done_shows=processed;
      job.moved_notices=notices;
      job.moved_handovers=handovers;
      job.updated_at=at;
      archive.upsertJob(job);
    }
    if (hooks.failAfterItems!==undefined && processed>=hooks.failAfterItems) {
      throw new ArchiveInterrupted();
    }
  });
  return {processed,notices,handovers,resumed};
}

/** 归档办理命令：预览令牌核对 → 幂等传输 → 主状态裁剪与释放台账登记（同一主事务内）。 */
export function runArchive(s:State,c:Context,raw:unknown,archive:ArchiveDb) {
  const d=shape(raw??{},[],['token','slots','job','confirm']);
  const plan=buildArchivePlan(s,{slots:d.slots});
  if (d.token!==undefined && d.token!==null) {
    check(typeof d.token==='string' && d.token===plan.token,
      'archive-token','归档清单预览已变化，请重新查看预计转走与保留内容');
  }
  if (!plan.eligible.length) {
    return {jobId:null,token:plan.token,archived:[],moved:{shows:0,notices:0,handovers:0},
      resumed:false,excluded:plan.excluded,message:'当前没有可归档的已清场场次'};
  }
  const jobId=d.job===undefined||d.job===null?plan.jobId:key(d.job,'归档作业编号');
  const scopeKey=fingerprint(plan.scope);
  const previous=archive.getJob(jobId)??archive.findJobByScope(scopeKey);
  const resumed=Boolean(previous&&(previous.done_shows>0||archive.doneItemSlots(jobId).size>0));
  const job:ArchiveJobRow=previous??{
    id:jobId,scope:scopeKey,status:'running',
    total_shows:plan.eligible.length,done_shows:0,moved_notices:0,moved_handovers:0,
    created_at:c.at,updated_at:c.at,finished_at:null,
  };
  job.id=jobId;
  job.scope=scopeKey;
  job.status='running';
  job.total_shows=plan.eligible.length;
  job.updated_at=c.at;
  archive.upsertJob(job);

  let transfer:TransferResult;
  try {
    transfer=transferItems(archive,plan.eligible,jobId,c.at);
  } catch (error) {
    job.status='failed';
    job.updated_at=c.at;
    archive.upsertJob(job);
    throw error;
  }

  // 所有细账已 durable 落入归档库后，才裁剪在线状态并登记安全台账。
  const ids=new Set(plan.scope);
  for (const item of plan.eligible) {
    const t=item.turn;
    const stage=s.stages.find(v=>v.id===t.slot.stage);
    const release:ReleaseFact={
      slot:t.id,
      programme:t.programme,
      stage:t.slot.stage,
      clearedAt:t.changedAt,
      actualEnd:t.actualEnd,
      turnSeconds:stage?.turnSeconds??0,
      slotSnapshot:t.slot,
      equipment:t.slot.equipment,
      crew:t.slot.crew,
      archivedAt:c.at,
      jobId,
    };
    s.releases.push(release);
    // 每场次一条归档落账事件，/ops/events?subject=<场次> 仍可追到办理记录。
    c.changes.push({type:'archive',subject:t.id,data:{
      jobId,clearedAt:t.changedAt,archivedAt:c.at,
      notices:item.noticeSequences,handovers:item.pendingHandoverIds,
    }});
  }

  s.turns=s.turns.filter(t=>!ids.has(t.id));
  s.notices=s.notices.filter(n=>!ids.has(n.slot));
  s.handovers=s.handovers.filter(h=>!ids.has(h.slot));
  s.noticeSeq=Math.max(s.noticeSeq??0,archive.maxNoticeSequence());

  job.status='done';
  job.done_shows=plan.eligible.length;
  job.moved_notices=transfer.notices;
  job.moved_handovers=transfer.handovers;
  job.updated_at=c.at;
  job.finished_at=c.at;
  archive.upsertJob(job);

  return {
    jobId,token:plan.token,resumed,
    archived:plan.scope,
    moved:{shows:plan.eligible.length,notices:transfer.notices,handovers:transfer.handovers},
    releases:s.releases.length,
    excluded:plan.excluded,
    warnings:plan.warnings,
    items:plan.eligible.map(i=>({
      slot:i.slot,clearedAt:i.turn.changedAt,
      notices:i.noticeSequences,handovers:i.handovers.map(h=>h.id),
      pending:i.pendingHandoverIds,
    })),
  };
}

/** 归档后继续确认旧接班：从归档库还原交出侧场次，按当前日程重算两边快照。 */
export function receiveArchivedHandover(s:State,c:Context,target:string,raw:unknown,archive:ArchiveDb) {
  const d=shape(raw,['id','confirmation']);
  const id=key(d.id,'交接编号');
  const mark=choice(d.confirmation,['observed'],'确认方式');
  const entry=archive.getHandover(id);
  check(entry,'handover','归档交接不存在',404);
  check(entry.slot===target,'handover-slot','该凭单属于另一场次');
  const from=archive.getShow(entry.slot);
  check(from,'archive','归档场次细账缺失，无法复核交接条件',500);
  const current=checkHandoverConfirm(s,from,entry,c.actor);
  entry.state='confirmed';
  entry.acknowledgedBy=c.actor.id;
  entry.acknowledgedAt=c.at;
  archive.updateHandover(entry);
  c.changes.push({type:'handover-confirm',subject:from.id,
    data:{id:entry.id,confirmation:mark,archived:true}});
  return {entry,current,archived:true};
}

// ---- 查询视图：明确区分实际结案、接班摘要与归档历史 ---------------------

export interface Revalidation {
  stillScheduled:boolean;
  valid:boolean;
  reason:string|null;
  current:HandoverSnapshot|null;
}

export function revalidateHandover(s:State,archive:ArchiveDb|null|undefined,h:Handover):Revalidation {
  const from=s.turns.find(t=>t.id===h.slot)??archive?.getShow(h.slot);
  const stillScheduled=s.programmes.at(-1)!.slots.some(v=>v.id===h.next);
  if (!from) return {stillScheduled,valid:false,reason:'missing-from-record',current:null};
  try {
    const current=compareHandover(s,from,h.next);
    if (handoverHash(current)===h.deltaHash) {
      return {stillScheduled,valid:true,reason:null,current};
    }
    return {stillScheduled,valid:false,
      reason:'handover-stale: 场次或接班状态变化，请重新发出交接',current};
  } catch (error) {
    return {stillScheduled,valid:false,
      reason:error instanceof Error?error.message:String(error),current:null};
  }
}

function closureView(t:Turn,storage:'live'|'archive',s:State,archivedAt?:number,jobId?:string) {
  const stage=s.stages.find(v=>v.id===t.slot.stage);
  return {
    category:'closure' as const,
    storage,
    slot:t.id,
    programme:t.programme,
    stage:t.slot.stage,
    status:t.status,
    actualStart:t.actualStart,
    actualEnd:t.actualEnd,
    clearedAt:t.status==='closed'?t.changedAt:null,
    turnSeconds:stage?.turnSeconds??null,
    archivedAt:archivedAt??null,
    jobId:jobId??null,
    crowd:{in:t.ticketedIn,out:t.ticketedOut,inside:t.ticketedIn-t.ticketedOut},
    crewBatches:t.checks.filter(v=>v.kind==='crew').map(v=>({who:v.who,at:v.at,key:v.key})),
    checks:t.checks,
  };
}

/** 面向负责人预览界面的精简清单：不含整场细账（细账走 /ops/archive/show）。 */
export function planView(plan:ArchivePlan) {
  return {
    revision:plan.revision,
    token:plan.token,
    jobId:plan.jobId,
    scope:plan.scope,
    moves:plan.moves,
    warnings:plan.warnings,
    retains:plan.retains,
    excluded:plan.excluded,
    items:plan.eligible.map(i=>({
      slot:i.slot,
      status:i.turn.status,
      programme:i.turn.programme,
      clearedAt:i.turn.changedAt,
      noticeCount:i.notices.length,
      notices:i.noticeSequences,
      handovers:i.handovers.map(h=>({id:h.id,state:h.state,next:h.next})),
      pending:i.pendingHandoverIds,
    })),
  };
}

/** 同一交接在主状态与归档库同时出现时（传输后、主事务提交前的崩溃窗口）按 id 去重，归档为准。 */
function dedupeHandovers(live:Handover[],archived:Handover[]):Handover[] {
  const byId=new Map<string,Handover>();
  for (const h of live) byId.set(h.id,h);
  for (const h of archived) byId.set(h.id,h);
  return [...byId.values()];
}

export function archiveShowView(s:State,archive:ArchiveDb,id:string) {
  const meta=archive.listShowSummaries().find(r=>r.slot===id);
  const turn=archive.getShow(id);
  check(turn,'archive','归档场次不存在：'+id,404);
  const notices=archive.noticesForSlot(id);
  const handovers=dedupeHandovers(
    s.handovers.filter(h=>h.slot===id||h.next===id),
    archive.listHandovers().filter(h=>h.slot===id||h.next===id),
  ).map(h=>({...h,live:revalidateHandover(s,archive,h)}));
  const release=s.releases.find(r=>r.slot===id)??null;
  return {
    category:'archive-record' as const,
    slot:id,
    archivedAt:meta?.archived_at??null,
    jobId:meta?.job_id??null,
    release,
    closure:closureView(turn,'archive',s,meta?.archived_at,meta?.job_id),
    record:turn,
    notices:notices.map(n=>({sequence:n.sequence,kind:n.kind,at:n.at,title:n.title,body:n.body,programme:n.programme})),
    noticeSequences:notices.map(n=>n.sequence),
    handovers,
  };
}

export function archiveHandoverView(s:State,archive:ArchiveDb|null|undefined,id:string) {
  const h=s.handovers.find(v=>v.id===id)??archive?.getHandover(id);
  check(h,'handover','交接不存在：'+id,404);
  const from=s.turns.find(t=>t.id===h.slot)??archive?.getShow(h.slot);
  return {
    category:'handover-summary' as const,
    handover:h,
    snapshot:h.snapshot??null,
    live:revalidateHandover(s,archive,h),
    from:from?{slot:from.id,status:from.status,changedAt:from.changedAt,
      clearedAt:from.status==='closed'?from.changedAt:null}:null,
    storage:s.handovers.some(v=>v.id===id)?'live':'archive',
  };
}

export interface ArchiveRecordsResponse {
  counts:ReturnType<ArchiveDb['counts']>;
  groups:{
    closure:unknown[];
    handover:unknown[];
    record:unknown[];
  };
  items:unknown[];
}

/** 统一归档查询：三类记录显式分类，避免把结案事实、接班摘要与历史细账混为一谈。 */
export function archiveRecords(s:State,archive:ArchiveDb|null|undefined,filter:{kind?:string;slot?:string}={}) :ArchiveRecordsResponse {
  const kind=filter.kind;
  check(kind===undefined||['closure','handover','record'].includes(kind),
    'kind','记录类别只能是 closure / handover / record',400);
  const slot=filter.slot?key(filter.slot,'场次'):undefined;

  const closures:unknown[]=[];
  for (const t of s.turns) {
    if (slot&&t.id!==slot) continue;
    if (t.status==='closed') closures.push(closureView(t,'live',s));
  }
  if (archive) {
    for (const meta of archive.listShowSummaries()) {
      if (slot&&meta.slot!==slot) continue;
      const t=archive.getShow(meta.slot);
      if (t) closures.push(closureView(t,'archive',s,meta.archived_at,meta.job_id));
    }
  }

  const handovers:unknown[]=[];
  const allH=dedupeHandovers(s.handovers,archive?.listHandovers()??[]);
  for (const h of allH) {
    if (slot&&h.slot!==slot&&h.next!==slot) continue;
    handovers.push({
      category:'handover-summary',
      id:h.id,slot:h.slot,next:h.next,state:h.state,
      programme:h.programme,createdAt:h.createdAt,enteredBy:h.enteredBy,reason:h.reason,
      acknowledgedAt:h.acknowledgedAt,acknowledgedBy:h.acknowledgedBy,
      snapshot:h.snapshot??null,
      storage:s.handovers.some(v=>v.id===h.id)?'live':'archive',
      live:revalidateHandover(s,archive,h),
    });
  }

  const records:unknown[]=[];
  if (archive) {
    for (const meta of archive.listShowSummaries()) {
      if (slot&&meta.slot!==slot) continue;
      records.push({
        category:'archive-record',slot:meta.slot,jobId:meta.job_id,archivedAt:meta.archived_at,
        noticeCount:archive.countNoticesForSlot(meta.slot),
        handoverCount:archive.listHandovers(meta.slot).length,
        release:s.releases.find(r=>r.slot===meta.slot)??null,
      });
    }
  }

  const groups={closure:closures,handover:handovers,record:records};
  const items=kind==='closure'?closures:kind==='handover'?handovers:kind==='record'?records:[
    ...closures,...handovers,...records,
  ];
  return {counts:archive?.counts()??{shows:0,notices:0,handovers:0,jobs:0},groups,items};
}

export function archiveJobs(archive:ArchiveDb) {
  return {jobs:archive.listJobs().map(j=>({...j,items:archive.listItems(j.id)}))};
}
