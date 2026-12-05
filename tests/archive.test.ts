
import {strict as a} from 'node:assert';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setUp,slot} from './support.js';
import {
  buildArchivePlan,transferItems,ArchiveInterrupted,
  archiveHandoverView,archiveRecords,archiveShowView,
} from '../src/archive/archive.js';
import {feed} from '../src/bulletin/feed.js';
import {outstanding} from '../src/bulletin/outstanding.js';
import {audienceReport} from '../src/bulletin/review.js';
import {handoverBoard} from '../src/show/handover.js';
import {nowShowing} from '../src/bulletin/now.js';
import {fingerprint} from '../src/store/json.js';

type Fixture=ReturnType<typeof setUp>;

interface Timeline {
  open:number;check:number;in:number;start:number;lamp:number;cue:number;
  end:number;out:number;clear:number;
}

/** 把一个场次沿真实链路办到正式清场（closed）；时间轴由调用方保证单调。 */
function closeOne(f:Fixture,id:string,t:Timeline,o:{
  desk?:string;op?:string;stage?:string;qty?:number;
}={}) {
  const desk=o.desk??'aud';
  const op=o.op??'tech';
  const stage=o.stage??'hall';
  const qty=o.qty??18;
  f.run('chief',t.open,'open',{slot:id,programme:1});
  f.run(desk,t.check,'check',{kind:'crew',key:desk},id);
  f.run(op,t.check,'check',{kind:'crew',key:op},id);
  f.run(desk,t.check,'check',{kind:'audience',key:id},id);
  f.run('chief',t.check,'check',{kind:'stage',key:stage},id);
  f.run(op,t.check,'check',{kind:'device',key:'light'},id);
  f.run(op,t.check,'check',{kind:'device',key:'projector'},id);
  f.run('chief',t.check,'attest',{phase:'content',pack:'pack-1',edition:1,description:'核对素材'},id);
  f.run(op,t.check,'attest',{phase:'technician',pack:'pack-1',edition:1,description:'空台验证'},id);
  f.run(desk,t.in,'headcount',{kind:'in',quantity:qty},id);
  f.run('chief',t.start,'start',{},id);
  f.run(op,t.lamp,'cue',{cue:'lamp',action:'run'},id);
  f.run(op,t.cue,'cue',{cue:'voice',action:'skip',note:'现场口述'},id);
  f.run(op,t.cue,'cue',{cue:'screen',action:'run'},id);
  f.run('chief',t.end,'end',{kind:'complete'},id);
  f.run(desk,t.out,'headcount',{kind:'out',quantity:qty},id);
  f.run('chief',t.clear,'clear',{basis:'零人且重复巡视确认空台'},id);
}

const FIRST_T:Timeline={open:100,check:100,in:101,start:120,lamp:121,cue:135,end:260,out:281,clear:285};
const SECOND_LATE_T:Timeline={open:296,check:296,in:297,start:300,lamp:301,cue:315,end:440,out:455,clear:460};

/** 标准首场：first@120/hall，285 正式释放。 */
function closeFirst(f:Fixture,handover?:{id:string;at:number;next?:string}) {
  f.plan();
  closeOne(f,'first',FIRST_T);
  if (handover) {
    f.run('chief',handover.at,'handoff',
      {id:handover.id,next:handover.next??'second',reason:'清场后向后班交接'},'first');
  }
}

function allSequences(f:Fixture) {
  const s=f.store.state();
  return [...s.notices,...f.archive!.allNotices()]
    .sort((x,y)=>x.sequence-y.sequence).map(n=>n.sequence);
}

test('负责人预览清单区分转走与保留，非负责人和错误令牌不能办理',t=>{
  const f=setUp();
  t.after(()=>f.store.close());
  closeFirst(f);
  const plan=buildArchivePlan(f.store.state());
  a.deepEqual(plan.scope,['first']);
  a.equal(plan.moves.shows,1);
  a.equal(plan.moves.notices,4); // schedule-change(first) + admission + live + completed
  a.equal(plan.moves.handovers,0);
  a.ok(plan.retains.some(r=>r.kind==='notice-sequence'));
  a.ok(plan.retains.some(r=>r.kind==='release-ledger'));
  a.ok(plan.retains.some(r=>r.kind==='receipts'));
  f.fails(()=>f.run('aud',290,'archive',{token:plan.token}),'role');
  f.fails(()=>f.run('chief',290,'archive',{token:'bad-token'}),'archive-token');
  a.equal(f.archive!.counts().shows,0);
  a.equal(f.store.state().turns.length,1);
  // 显式带上尚未登记的第二场：预览报告未知，已清场的 first 仍是唯一合格项
  a.throws(()=>buildArchivePlan(f.store.state(),{slots:['first','second']}),/归档场次不存在：second/);
});

test('归档后旧序号不重编号，分页游标连续，欠收公告仍可取得和确认',t=>{
  const f=setUp();
  t.after(()=>f.store.close());
  closeFirst(f);
  a.deepEqual(allSequences(f),[1,2,3,4,5,6]);
  const plan=buildArchivePlan(f.store.state());
  const out=f.run('chief',290,'archive',{token:plan.token}) as any;
  a.deepEqual(out.archived,['first']);
  a.equal(out.moved.notices,4);
  const s=f.store.state();
  a.equal(s.turns.length,0);
  a.equal(s.releases.length,1);
  a.equal(s.releases[0].clearedAt,285);
  a.equal(s.noticeSeq,6);
  a.deepEqual(s.notices.map(n=>n.sequence),[1,3]); // 全局 programme 公告与 second 改期公告留在线上
  a.equal(f.archive!.counts().shows,1);
  a.equal(f.archive!.counts().notices,4);

  // 与公开接口相同的合并分页逐页回读，序号集合与归档前完全一致
  const p1=feed(s,0,3,f.archive);
  a.deepEqual(p1.items.map(n=>n.sequence),[1,2,3]);
  a.equal(p1.cursor,3); a.equal(p1.hasMore,true); a.equal(p1.newest,6);
  const p2=feed(s,p1.cursor,3,f.archive);
  a.deepEqual(p2.items.map(n=>n.sequence),[4,5,6]);
  a.equal(p2.hasMore,false);
  const p3=feed(s,p2.cursor,10,f.archive);
  a.deepEqual(p3.items,[]);
  a.equal(p3.cursor,6); a.equal(p3.hasMore,false);
  a.deepEqual(allSequences(f),[1,2,3,4,5,6]);

  // 接收方先确认在线序号 3，归档库中的 4/5/6 仍算欠收
  f.run('screen',292,'ack',{consumer:'screen',sequence:3});
  const wait=outstanding(f.store.state(),{consumers:['screen']},f.archive);
  const me=wait.consumers[0];
  a.equal(me.last,3); a.equal(me.count,3);
  a.deepEqual(me.byKind,{programme:0,admission:1,live:1,held:0,resumed:0,
    completed:1,cancelled:0,'schedule-change':0});
  // 之后确认归档里的最高序号（旧公告仍可确认）
  f.run('screen',295,'ack',{consumer:'screen',sequence:6});
  const done=outstanding(f.store.state(),{consumers:['screen']},f.archive);
  a.equal(done.consumers[0].count,0);
  f.fails(()=>f.run('screen',296,'ack',{consumer:'screen',sequence:4}),'receipt-backward');

  // 观众细账与三类查询都能从归档读出
  const report=audienceReport(f.store.state(),'first',f.archive);
  a.equal(report.storage,'archive');
  a.equal(report.counts.fullyClear,true);
  a.deepEqual(report.public.map(n=>n.sequence),[4,5,6]);
  const view=archiveShowView(f.store.state(),f.archive!,'first');
  a.equal(view.category,'archive-record');
  a.equal(view.closure.clearedAt,285);
  a.deepEqual(view.closure.crewBatches.map((c:any)=>c.who).sort(),['aud','tech']);
  const board=handoverBoard(f.store.state(),'first',f.archive);
  a.equal(board.archived,true); a.equal(board.status,'closed');
  const records=archiveRecords(f.store.state(),f.archive,{});
  a.ok(records.groups.record.some((r:any)=>r.slot==='first'));
  a.ok(records.groups.closure.some((r:any)=>r.slot==='first'&&r.storage==='archive'));
  a.equal(nowShowing(f.store.state(),296).slots.some(x=>x.id==='first'),false);
});

test('未确认旧交接连同两边快照归档，条件未变时仍可继续确认并留凭据',t=>{
  const f=setUp();
  t.after(()=>f.store.close());
  closeFirst(f,{id:'night',at:290});
  const plan=buildArchivePlan(f.store.state());
  a.ok(plan.warnings.some(w=>w.code==='pending-handover'&&(w.detail as any).id==='night'));
  f.run('chief',295,'archive',{token:plan.token});

  const stored=f.archive!.getHandover('night')!;
  a.equal(stored.state,'pending');
  a.equal(stored.snapshot.status,'closed');
  a.equal(stored.snapshot.clearAt,285);
  a.equal(stored.snapshot.inside,0);
  a.deepEqual(stored.snapshot.nextStaff,['aud','tech']);
  const stageShare=stored.snapshot.shared.find(r=>r.kind==='stage'&&r.resource==='hall')!;
  a.equal(stageShare.plannedFree,252); // 120 + 节目时长120 + 清场12（计划口径）
  a.equal(stageShare.nextNeed,280);   // 第二场入场 300-20

  const view=archiveHandoverView(f.store.state(),f.archive,'night');
  a.equal(view.category,'handover-summary');
  a.equal(view.live.valid,true);
  a.equal(view.live.stillScheduled,true);

  // 后班实际值守人员通过原 receive 命令确认（路由到归档复核通道）
  const receipt=f.run('tech',300,'receive',{id:'night',confirmation:'observed'},'first') as any;
  a.equal(receipt.archived,true);
  a.equal(receipt.entry.state,'confirmed');
  a.equal(receipt.entry.acknowledgedBy,'tech');
  a.equal(f.archive!.getHandover('night')!.state,'confirmed');
  a.equal(f.archive!.getHandover('night')!.acknowledgedAt,300);

  const after=archiveHandoverView(f.store.state(),f.archive,'night');
  a.equal(after.handover.state,'confirmed');
  const recs=archiveRecords(f.store.state(),f.archive,{kind:'handover'});
  a.equal(recs.items.length,1);
  a.equal((recs.items[0] as any).category,'handover-summary');
  f.fails(()=>f.run('tech',301,'receive',{id:'night',confirmation:'observed'},'first'),'handover');
});

test('接班场次未开门即改期后旧交接 stale 拒绝；释放台账守住开门安全校验',t=>{
  const f=setUp();
  t.after(()=>f.store.close());
  closeFirst(f,{id:'night',at:290});
  const plan=buildArchivePlan(f.store.state());
  f.run('chief',291,'archive',{token:plan.token}); // 时钟到 291

  // 归档后、改期前：294 早于真实释放+撤布置阈值 295，开门被在线台账拒绝
  f.fails(()=>f.run('chief',294,'open',{slot:'second',programme:1}),'device-reset');

  // 第二场当时未开门，随后改期到 360（入场 340）并正式生效
  const moved=f.run('sched',310,'propose',{id:'move-late',base:1,title:'第二场改期',
    slots:[slot(),slot('second',360)]}) as any;
  a.equal(moved.review.eligible,true);
  f.run('chief',311,'activate',{id:'move-late'});
  const s2=f.store.state();
  a.equal(s2.programmes.at(-1)!.revision,2);
  a.equal(s2.programmes.at(-1)!.slots.find(x=>x.id==='second')!.starts,360);

  const view=archiveHandoverView(s2,f.archive,'night');
  a.equal(view.live.valid,false);
  a.ok(view.live.reason!.includes('变化'));
  f.fails(()=>f.run('tech',320,'receive',{id:'night',confirmation:'observed'},'first'),
    'handover-stale');
  const board=handoverBoard(s2,'first',f.archive);
  a.equal(board.stale,1);
  a.equal(board.pending,0);
  // 改期产生的新序号继续递增且与归档序号连成 1..8
  a.deepEqual(allSequences(f),[1,2,3,4,5,6,7,8]);

  // 到达阈值并按新日程版本开门成功：安全校验走在线释放台账而非归档快照
  const opened=f.run('chief',345,'open',{slot:'second',programme:2}) as any;
  a.equal(opened.status,'admission');
});

test('贴边改期候选与归档真实释放区间冲突时不能激活；运行中场次不会被归档',t=>{
  const f=setUp();
  t.after(()=>f.store.close());
  closeFirst(f);
  const plan=buildArchivePlan(f.store.state());
  f.run('chief',290,'archive',{token:plan.token});

  // 第二场改到 275 开演/255 入场：按计划口径首场舞台区间 252 已结束，
  // 但按台账真实清场 285，舞台仍占用到 285 —— 必须报 stage:hall 冲突。
  const tight=f.run('sched',300,'propose',{id:'tight',base:1,title:'贴边',
    slots:[slot(),slot('second',275)]}) as any;
  a.equal(tight.review.eligible,false);
  a.ok(tight.review.clashes.some((c:any)=>c.resource==='stage:hall'&&
    c.first==='first'&&c.second==='second'),JSON.stringify(tight.review.clashes));
  f.fails(()=>f.run('chief',301,'activate',{id:'tight'}),'collision');
  a.equal(f.store.state().programmes.at(-1)!.revision,1);

  // 只开门、尚未清场的场次永远不在归档范围
  const live=setUp();
  t.after(()=>live.store.close());
  live.plan();
  live.open('first',100,1);
  const livePlan=buildArchivePlan(live.store.state());
  a.deepEqual(livePlan.scope,[]);
  a.ok(livePlan.excluded.some(e=>e.slot==='first'&&e.reason==='running'));
  const noop=live.run('chief',101,'archive',{}) as any;
  a.deepEqual(noop.archived,[]);
  a.equal(live.store.state().turns.length,1);
  a.equal(live.archive!.counts().shows,0);
});

test('归档写到一半停止后用同一作业重试幂等完成；重开数据库后归档记录仍在',async t=>{
  const root=await mkdtemp(join(tmpdir(),'stage-archive-'));
  const dbFile=join(root,'state.sqlite');
  let f2:Fixture|undefined;
  try {
    const f=setUp(dbFile);
    f.plan([slot('first',120,'hall',['aud','tech']),slot('second',300,'hall',['aud','tech'])]);
    closeOne(f,'first',FIRST_T);
    closeOne(f,'second',SECOND_LATE_T);
    const plan=buildArchivePlan(f.store.state());
    a.deepEqual(plan.scope,['first','second']);
    const jobId=plan.jobId;
    f.archive!.upsertJob({id:jobId,scope:fingerprint(plan.scope),status:'running',
      total_shows:2,done_shows:0,moved_notices:0,moved_handovers:0,
      created_at:500,updated_at:500,finished_at:null});

    // 模拟写完第一条目后停止
    a.throws(()=>transferItems(f.archive!,plan.eligible,jobId,500,{failAfterItems:1}),
      ArchiveInterrupted);
    a.ok(f.archive!.getShow('first'));
    a.equal(f.archive!.getShow('second'),undefined);
    a.deepEqual([...f.archive!.doneItemSlots(jobId)],['first']);
    a.equal(f.archive!.getJob(jobId)?.done_shows,1);

    // 同一进程内用新命令重试：确定性作业续跑，主键覆盖写，最终一致
    const retry=f.run('chief',510,'archive',{token:plan.token}) as any;
    a.equal(retry.resumed,true);
    a.deepEqual(retry.archived,['first','second']);
    a.equal(f.store.state().turns.length,0);
    a.equal(f.store.state().releases.length,2);
    a.equal(f.archive!.counts().shows,2);
    a.equal(f.archive!.getJob(jobId)?.status,'done');
    a.deepEqual([...f.archive!.doneItemSlots(jobId)].sort(),['first','second']);

    // 再办一次：已无合格场次，安全空转
    const again=f.run('chief',520,'archive',{}) as any;
    a.deepEqual(again.archived,[]);
    a.equal(again.jobId,null);

    // 模拟进程退出：关闭两个库后用新 Store/ArchiveDb 重开同一文件
    f.store.close();
    f2=setUp(dbFile);
    a.equal(f2.archive!.counts().shows,2);
    const plan2=buildArchivePlan(f2.store.state());
    a.deepEqual(plan2.scope,[],'主状态已裁剪，重开后不会重复归档');
    const view=archiveShowView(f2.store.state(),f2.archive!,'second');
    a.equal(view.closure.clearedAt,460);
  } finally {
    f2?.store.close();
    await rm(root,{recursive:true,force:true});
  }
});
