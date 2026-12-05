
import {strict as a} from 'node:assert';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {apiFixture,slot} from './support.js';

type Service=Awaited<ReturnType<typeof apiFixture>>;

/** 经真实 HTTP 命令链把 first 办到正式清场，公告序号固定为 1..6。 */
async function closeFirstHttp(service:Service,handover?:{id:string;at:number}) {
  const d=service.command;
  await d('sched',10,'propose',{id:'day',base:0,title:'当日展演',slots:[slot(),slot('second',300)]});
  await d('chief',11,'activate',{id:'day'});
  await d('chief',100,'open',{slot:'first',programme:1});
  for (const [actor,kind,key] of [
    ['aud','crew','aud'],['tech','crew','tech'],['aud','audience','first'],
    ['chief','stage','hall'],['tech','device','light'],['tech','device','projector'],
  ] as const) {
    await d(actor,100,'check',{kind,key},'first');
  }
  await d('chief',100,'attest',{phase:'content',pack:'pack-1',edition:1,description:'核对素材'},'first');
  await d('tech',100,'attest',{phase:'technician',pack:'pack-1',edition:1,description:'空台验证'},'first');
  await d('aud',101,'headcount',{kind:'in',quantity:18},'first');
  await d('chief',120,'start',{},'first');
  await d('tech',121,'cue',{cue:'lamp',action:'run'},'first');
  await d('tech',135,'cue',{cue:'voice',action:'skip',note:'现场口述'},'first');
  await d('tech',135,'cue',{cue:'screen',action:'run'},'first');
  await d('chief',260,'end',{kind:'complete'},'first');
  await d('aud',281,'headcount',{kind:'out',quantity:18},'first');
  await d('chief',285,'clear',{basis:'零人，合签清场'},'first');
  if (handover) {
    await d('chief',handover.at,'handoff',
      {id:handover.id,next:'second',reason:'清场后交班'},'first');
  }
}

test('HTTP 预览鉴权、办理中确认旧公告触发刷新、旧序号跨归档分页与重启持久化',async t=>{
  const root=await mkdtemp(join(tmpdir(),'stage-archive-http-'));
  const file=join(root,'state.sqlite');
  let service=await apiFixture(file);
  try {
    await closeFirstHttp(service);

    // 预览需要值守身份且仅负责人
    a.equal((await service.get('/ops/archive/plan')).status,401);
    a.equal((await service.get('/ops/archive/plan','aud')).status,403);
    const planResp=await service.get('/ops/archive/plan','chief');
    a.equal(planResp.status,200);
    const plan=await planResp.json();
    a.deepEqual(plan.scope,['first']);
    a.equal(plan.moves.notices,4);
    a.ok(plan.token);

    // 负责人确认清单期间，接收方确认了一条旧公告（序号 6），修订前进
    await service.command('screen',292,'ack',{consumer:'screen',sequence:6});

    // 用旧预览令牌办理会被拒绝，要求重新查看清单
    const stale=await service.command('chief',295,'archive',{token:plan.token},undefined,409);
    a.equal(stale.result.error,'archive-token');

    // 重新预览后按新令牌办理成功
    const plan2=await (await service.get('/ops/archive/plan','chief')).json();
    a.notEqual(plan2.token,plan.token);
    const done=await service.command('chief',296,'archive',{token:plan2.token});
    a.deepEqual(done.result.result.archived,['first']);
    a.equal(done.result.result.moved.notices,4);

    // 公开公告分页：序号不重编号，跨在线/归档连续
    const p1=await (await service.get('/notices?after=0&limit=3')).json();
    a.deepEqual(p1.items.map((n:any)=>n.sequence),[1,2,3]);
    a.equal(p1.cursor,3); a.equal(p1.hasMore,true);
    const p2=await (await service.get('/notices?after=3&limit=3')).json();
    a.deepEqual(p2.items.map((n:any)=>n.sequence),[4,5,6]);
    a.equal(p2.hasMore,false);
    const p3=await (await service.get('/notices?after=5&limit=10')).json();
    a.deepEqual(p3.items.map((n:any)=>n.sequence),[6]);

    // 另一个接收方在归档后确认归档里的旧序号 4，欠收统计仍准确
    await service.command('aud',297,'ack',{consumer:'late-desk',sequence:4});
    const outstanding=await (await service.get(
      '/ops/outstanding?consumers=screen,late-desk&slots=first','chief')).json();
    const byName=Object.fromEntries(outstanding.consumers.map((c:any)=>[c.name,c]));
    a.equal(byName.screen.count,0);
    a.equal(byName['late-desk'].last,4);
    a.equal(byName['late-desk'].count,2); // 序号 5、6

    // 归档细账查询与分类记录
    const show=await (await service.get('/ops/archive/show?id=first','chief')).json();
    a.equal(show.category,'archive-record');
    a.equal(show.closure.clearedAt,285);
    a.deepEqual(show.noticeSequences,[2,4,5,6]);
    const records=await (await service.get('/ops/archive/records?kind=closure','chief')).json();
    a.ok(records.items.some((r:any)=>r.slot==='first'&&r.storage==='archive'));
    const now=await (await service.get('/now')).json();
    a.equal(now.slots.some((x:any)=>x.id==='first'),false);

    // 重启服务（主库与归档库均为文件）：归档记录、游标与修订都还在
    const revBefore=service.store.state().revision;
    await service.close();
    service=await apiFixture(file,true);
    service.setTime(300);
    const health=await (await service.get('/health')).json();
    a.equal(health.status,'ready');
    a.equal(health.archive,'loaded');
    a.equal(service.store.state().revision,revBefore);
    const reopenedShow=await (await service.get('/ops/archive/show?id=first','chief'));
    a.equal(reopenedShow.status,200);
    const reopenedFeed=await (await service.get('/notices?after=5&limit=10')).json();
    a.deepEqual(reopenedFeed.items.map((n:any)=>n.sequence),[6]);
    // 重启后再次办理：无合格场次，安全空转且不重复写入
    const plan3=await (await service.get('/ops/archive/plan','chief')).json();
    const again=await service.command('chief',400,'archive',{token:plan3.token});
    a.deepEqual(again.result.result.archived,[]);
    a.equal(service.archive.counts().shows,1);
  } finally {
    await service.close();
    await rm(root,{recursive:true,force:true});
  }
});

test('HTTP 专用归档入口与作业台账可用',async t=>{
  const service=await apiFixture();
  t.after(service.close);
  await closeFirstHttp(service);
  const plan=await (await service.get('/ops/archive/plan','chief')).json();
  const resp=await service.post('/ops/archive','chief',{token:plan.token});
  a.equal(resp.status,200);
  const body=await resp.json();
  a.ok(body.revision>0);
  a.deepEqual(body.result.archived,['first']);
  a.ok(body.result.jobId);
  const jobs=await (await service.get('/ops/archive/jobs','chief')).json();
  a.equal(jobs.jobs.length,1);
  a.equal(jobs.jobs[0].status,'done');
  const job=await (await service.get('/ops/archive/job?id='+body.result.jobId,'chief')).json();
  a.equal(job.job.status,'done');
  a.deepEqual(job.items.map((i:any)=>i.slot),['first']);
});

test('HTTP 归档旧交接条件未变可确认；改期后 receive 409 handover-stale 且分类查询可见',async t=>{
  const service=await apiFixture();
  t.after(service.close);
  await closeFirstHttp(service,{id:'night',at:290} as any);
  // closeFirstHttp 的 handover 参数形态是 {id,at}
  const plan=await (await service.get('/ops/archive/plan','chief')).json();
  await service.command('chief',295,'archive',{token:plan.token});

  const view=await (await service.get('/ops/archive/handover?id=night','chief')).json();
  a.equal(view.category,'handover-summary');
  a.equal(view.live.valid,true);
  a.equal(view.snapshot.clearAt,285);

  const received=await service.command('tech',300,'receive',
    {id:'night',confirmation:'observed'},'first');
  a.equal(received.result.result.entry.state,'confirmed');
  a.equal(received.result.result.entry.acknowledgedBy,'tech');

  // 第二个夹具：改期发生在归档之后、确认之前
  const service2=await apiFixture();
  t.after(service2.close);
  await closeFirstHttp(service2,{id:'night2',at:290});
  const plan2=await (await service2.get('/ops/archive/plan','chief')).json();
  await service2.command('chief',295,'archive',{token:plan2.token});
  await service2.command('sched',310,'propose',{id:'move-late',base:1,title:'改期',
    slots:[slot(),slot('second',360)]});
  await service2.command('chief',311,'activate',{id:'move-late'});
  const stale=await service2.command('tech',320,'receive',
    {id:'night2',confirmation:'observed'},'first',409);
  a.equal(stale.result.error,'handover-stale');
  const handovers=await (await service2.get('/ops/archive/records?kind=handover','chief')).json();
  a.equal(handovers.items.length,1);
  a.equal(handovers.items[0].state,'pending');
  a.equal(handovers.items[0].live.valid,false);
  // 改期后的新日程开门仍走完整安全校验（释放台账阈值已过，时间窗口合法）
  const opened=await service2.command('chief',345,'open',{slot:'second',programme:2});
  a.equal(opened.result.result.status,'admission');
});
