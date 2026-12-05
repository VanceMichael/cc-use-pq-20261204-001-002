
import {check,count,key,shape,string} from '../domain/input.js';
import {note,recent,type Context,type Notice,type State} from '../domain/model.js';
import type {ArchiveDb} from '../archive/store.js';

export function notify(
  state:State,
  ctx:Context,
  notice:Omit<Notice,'sequence'|'at'>,
):Notice {
  const next=(state.noticeSeq??state.notices.at(-1)?.sequence??0)+1;
  const item={...notice,sequence:next,at:ctx.at};
  state.noticeSeq=next;
  state.notices.push(item);
  note(ctx,'notice',item.slot,{sequence:item.sequence,kind:item.kind});
  return item;
}

export function acknowledge(state:State,ctx:Context,raw:unknown) {
  const d=shape(raw,['consumer','sequence']);
  const consumer=key(d.consumer,'接收方');
  check(ctx.actor.role!=='observer'||consumer===ctx.actor.id,'receipt-owner','观察员仅能确认自己的接收进度',403);
  const seq=count(d.sequence,'公开序号',1,Number.MAX_SAFE_INTEGER);
  const known=state.notices.some(n=>n.sequence===seq)||Boolean(ctx.archive?.hasNotice(seq));
  check(known,'notice','公开序号不存在',404);
  const receipt=state.receipts.find(r=>r.consumer===consumer);
  check(!receipt||seq>=receipt.sequence,'receipt-backward','接收方不能倒退已确认游标');
  if (receipt?.sequence===seq) return receipt;
  const current={consumer,sequence:seq,at:ctx.at};
  if (receipt) state.receipts[state.receipts.indexOf(receipt)]=current;
  else state.receipts.push(current);
  note(ctx,'receipt',consumer,{sequence:seq});
  return current;
}

/**
 * 公告游标读：在线公告与归档公告按全局序号合并。归档绝不重新编号，
 * 因此接收方在归档前后使用同一个 after 游标即可连续分页。
 */
export function feed(state:State,after:number,limit:number,archive?:ArchiveDb|null) {
  const active=state.notices.filter(n=>n.sequence>after);
  const archived=archive?archive.noticesAfter(after,limit+1):[];
  const page=[...active,...archived]
    .sort((a,b)=>a.sequence-b.sequence)
    .slice(0,limit);
  const cursor=page.at(-1)?.sequence??after;
  const newest=Math.max(
    state.noticeSeq??0,
    state.notices.at(-1)?.sequence??0,
    archive?.maxNoticeSequence()??0,
  );
  const hasMore=state.notices.some(n=>n.sequence>cursor)||
    Boolean(archive&&archive.noticesAfter(cursor,1).length>0);
  return {after,cursor,hasMore,newest,items:page};
}

export function publicProgramme(state:State,revision?:number) {
  const current=revision===undefined?recent(state):state.programmes.find(p=>p.revision===revision);
  check(current,'programme','发布版本不存在',404);
  const stages=new Map(state.stages.map(x=>[x.id,x.name]));
  return {
    revision:current.revision,
    title:current.title,
    publishedAt:current.publishedAt,
    slots:current.slots.map(s=>({
      id:s.id,
      name:state.editions.find(e=>e.production===s.production&&e.version===s.version)!.label,
      stage:stages.get(s.stage),
      starts:s.starts,
      admission:s.admission,
      capacity:s.capacity,
    })),
  };
}

export function receiptCoverage(state:State,consumers:string[]) {
  const newest=Math.max(state.noticeSeq??0,state.notices.at(-1)?.sequence??0);
  return consumers.map(consumer=>{
    const r=state.receipts.find(x=>x.consumer===consumer);
    return {consumer,confirmed:r?.sequence??0,newest,pending:newest-(r?.sequence??0),at:r?.at??null};
  });
}

export function optionalBody(value:unknown,label:string):string|null {
  return value===null||value===undefined?null:string(value,label,360);
}
