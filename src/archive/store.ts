
import {DatabaseSync} from 'node:sqlite';
import {check} from '../domain/input.js';
import type {Handover} from '../show/handover.js';
import type {Notice,Turn} from '../domain/model.js';
import {ordered,parsed} from '../store/json.js';

/**
 * 归档库与平日主库分离：主库的状态 JSON 只保留在线运转所需内容，
 * 已清场场次的细账、公告原文与旧交接快照落入这里。
 *
 * 写入按“场次条目”幂等落库，并有作业/条目进度表：
 * 中途停止后重试会复用同一作业并覆盖写同一批主键，不会产生重复或半条记录。
 */
export class ArchiveDb {
  private readonly db:DatabaseSync;

  constructor(file:string) {
    this.db=new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS archive_jobs (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        total_shows INTEGER NOT NULL,
        done_shows INTEGER NOT NULL DEFAULT 0,
        moved_notices INTEGER NOT NULL DEFAULT 0,
        moved_handovers INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS archive_items (
        job_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        status TEXT NOT NULL,
        notice_count INTEGER NOT NULL DEFAULT 0,
        handover_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, slot)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS archive_shows (
        slot TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS archive_notices (
        sequence INTEGER PRIMARY KEY,
        slot TEXT NOT NULL,
        job_id TEXT NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS arch_notice_slot ON archive_notices(slot, sequence);
      CREATE TABLE IF NOT EXISTS archive_handovers (
        id TEXT PRIMARY KEY,
        slot TEXT NOT NULL,
        next_slot TEXT NOT NULL,
        job_id TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS arch_handover_slot ON archive_handovers(slot);
    `);
  }

  close() {
    this.db.close();
  }

  ping():boolean {
    this.db.prepare('SELECT 1 AS ok').get();
    return true;
  }

  transaction<T>(action:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result=action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- jobs -------------------------------------------------------------

  getJob(id:string):ArchiveJobRow|undefined {
    return this.db.prepare('SELECT * FROM archive_jobs WHERE id=?').get(id) as ArchiveJobRow|undefined;
  }

  findJobByScope(scope:string):ArchiveJobRow|undefined {
    return this.db.prepare('SELECT * FROM archive_jobs WHERE scope=? ORDER BY created_at DESC LIMIT 1')
      .get(scope) as ArchiveJobRow|undefined;
  }

  listJobs(limit=50):ArchiveJobRow[] {
    return this.db.prepare('SELECT * FROM archive_jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as ArchiveJobRow[];
  }

  upsertJob(row:ArchiveJobRow):void {
    this.db.prepare(`INSERT INTO archive_jobs
      (id,scope,status,total_shows,done_shows,moved_notices,moved_handovers,created_at,updated_at,finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        status=excluded.status,total_shows=excluded.total_shows,done_shows=excluded.done_shows,
        moved_notices=excluded.moved_notices,moved_handovers=excluded.moved_handovers,
        updated_at=excluded.updated_at,finished_at=excluded.finished_at`)
      .run(row.id,row.scope,row.status,row.total_shows,row.done_shows,row.moved_notices,
        row.moved_handovers,row.created_at,row.updated_at,row.finished_at);
  }

  listItems(jobId:string):ArchiveItemRow[] {
    return this.db.prepare('SELECT * FROM archive_items WHERE job_id=? ORDER BY slot')
      .all(jobId) as unknown as ArchiveItemRow[];
  }

  markItem(jobId:string,slot:string,status:string,noticeCount:number,handoverCount:number,at:number):void {
    this.db.prepare(`INSERT INTO archive_items
      (job_id,slot,status,notice_count,handover_count,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(job_id,slot) DO UPDATE SET status=excluded.status,
        notice_count=excluded.notice_count,handover_count=excluded.handover_count,updated_at=excluded.updated_at`)
      .run(jobId,slot,status,noticeCount,handoverCount,at);
  }

  doneItemSlots(jobId:string):Set<string> {
    const rows=this.db.prepare(
      "SELECT slot FROM archive_items WHERE job_id=? AND status='done'",
    ).all(jobId) as Array<{slot:string}>;
    return new Set(rows.map(v=>v.slot));
  }

  // ---- documents ---------------------------------------------------------

  putShow(turn:Turn,jobId:string,at:number):void {
    this.db.prepare(`INSERT INTO archive_shows(slot,job_id,archived_at,body) VALUES(?,?,?,?)
      ON CONFLICT(slot) DO UPDATE SET job_id=excluded.job_id,archived_at=excluded.archived_at,body=excluded.body`)
      .run(turn.id,jobId,at,ordered(turn));
  }

  getShow(slot:string):Turn|undefined {
    const row=this.db.prepare('SELECT body FROM archive_shows WHERE slot=?').get(slot) as
      {body:string}|undefined;
    return row?parsed<Turn>(row.body):undefined;
  }

  listShowSummaries():ArchiveShowRow[] {
    return this.db.prepare('SELECT slot,job_id,archived_at FROM archive_shows ORDER BY archived_at,slot')
      .all() as unknown as ArchiveShowRow[];
  }

  putNotice(notice:Notice,jobId:string):void {
    this.db.prepare(`INSERT INTO archive_notices(sequence,slot,job_id,body) VALUES(?,?,?,?)
      ON CONFLICT(sequence) DO UPDATE SET slot=excluded.slot,job_id=excluded.job_id,body=excluded.body`)
      .run(notice.sequence,notice.slot,jobId,ordered(notice));
  }

  hasNotice(sequence:number):boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM archive_notices WHERE sequence=?').get(sequence));
  }

  getNotice(sequence:number):Notice|undefined {
    const row=this.db.prepare('SELECT body FROM archive_notices WHERE sequence=?').get(sequence) as
      {body:string}|undefined;
    return row?parsed<Notice>(row.body):undefined;
  }

  maxNoticeSequence():number {
    const row=this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM archive_notices')
      .get() as {n:number};
    return row.n;
  }

  /** 与主库公告游标语义一致：严格大于 after，按序号升序。 */
  noticesAfter(after:number,limit:number):Notice[] {
    const rows=this.db.prepare('SELECT body FROM archive_notices WHERE sequence>? ORDER BY sequence LIMIT ?')
      .all(after,limit) as {body:string}[];
    return rows.map(r=>parsed<Notice>(r.body));
  }

  noticesForSlot(slot:string):Notice[] {
    const rows=this.db.prepare('SELECT body FROM archive_notices WHERE slot=? ORDER BY sequence')
      .all(slot) as {body:string}[];
    return rows.map(r=>parsed<Notice>(r.body));
  }

  allNotices():Notice[] {
    const rows=this.db.prepare('SELECT body FROM archive_notices ORDER BY sequence').all() as
      {body:string}[];
    return rows.map(r=>parsed<Notice>(r.body));
  }

  allShows():Turn[] {
    const rows=this.db.prepare('SELECT body FROM archive_shows ORDER BY archived_at,slot').all() as
      {body:string}[];
    return rows.map(r=>parsed<Turn>(r.body));
  }

  countNoticesForSlot(slot:string):number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM archive_notices WHERE slot=?').get(slot) as {n:number}).n;
  }

  putHandover(h:Handover,jobId:string,at:number):void {
    this.db.prepare(`INSERT INTO archive_handovers(id,slot,next_slot,job_id,archived_at,body)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET slot=excluded.slot,next_slot=excluded.next_slot,
        job_id=excluded.job_id,archived_at=excluded.archived_at,body=excluded.body`)
      .run(h.id,h.slot,h.next,jobId,at,ordered(h));
  }

  getHandover(id:string):Handover|undefined {
    const row=this.db.prepare('SELECT body FROM archive_handovers WHERE id=?').get(id) as
      {body:string}|undefined;
    return row?parsed<Handover>(row.body):undefined;
  }

  listHandovers(slot?:string):Handover[] {
    const rows=slot===undefined
      ? this.db.prepare('SELECT body FROM archive_handovers ORDER BY archived_at,id').all() as {body:string}[]
      : this.db.prepare('SELECT body FROM archive_handovers WHERE slot=? ORDER BY archived_at,id')
          .all(slot) as {body:string}[];
    return rows.map(r=>parsed<Handover>(r.body));
  }

  updateHandover(h:Handover):void {
    this.db.prepare('UPDATE archive_handovers SET body=? WHERE id=?').run(ordered(h),h.id);
  }

  /** 供测试/运维核对：归档库内各表计数。 */
  counts():{shows:number;notices:number;handovers:number;jobs:number} {
    const one=(sql:string)=>Number((this.db.prepare(sql).get() as {n:number}).n);
    return {
      shows:one('SELECT COUNT(*) AS n FROM archive_shows'),
      notices:one('SELECT COUNT(*) AS n FROM archive_notices'),
      handovers:one('SELECT COUNT(*) AS n FROM archive_handovers'),
      jobs:one('SELECT COUNT(*) AS n FROM archive_jobs'),
    };
  }
}

export interface ArchiveJobRow {
  id:string;
  scope:string;
  status:'running'|'done'|'failed';
  total_shows:number;
  done_shows:number;
  moved_notices:number;
  moved_handovers:number;
  created_at:number;
  updated_at:number;
  finished_at:number|null;
}

export interface ArchiveItemRow {
  job_id:string;
  slot:string;
  status:'pending'|'done';
  notice_count:number;
  handover_count:number;
  updated_at:number;
}

export interface ArchiveShowRow {
  slot:string;
  job_id:string;
  archived_at:number;
}

/** 主库文件对应的归档库路径；:memory: 时使用独立内存库。 */
export function archivePathFor(dbFile:string):string {
  if (dbFile===':memory:') return ':memory:';
  return dbFile.replace(/\.sqlite3?$/i,'')+'.archive.sqlite3';
}

/** 简单的故障注入点：仅用于归档传输的可恢复性测试。 */
export interface TransferHooks {
  failAfterItems?:number;
  onItem?:(slot:string,done:number,total:number)=>void;
}

export function assertArchiveReady(archive:ArchiveDb|null|undefined):asserts archive is ArchiveDb {
  check(archive,'archive','归档库尚未载入',503);
}
