import { randomUUID } from 'node:crypto';
import { ScanInventoryLimitError,type ScanProgress,type ScanReport,type ScanIssue } from './scanner.js';
import { MetadataReadError } from './metadata-reader.js';

export interface ScanJob { id: string; rootId: string; status: 'queued' | 'running' | 'completed' | 'failed'; diagnosticCount?:number; progress?: ScanProgress; report?: ScanReport; error?: string; failureCode?: 'metadata_failed' | 'mount_unavailable' | 'scan_limit' | 'source_unavailable' }
export class ScanRequestError extends Error { constructor(readonly statusCode: 400 | 404 | 409 | 429, message: string) { super(message); } }
/** One active scan, at most eight waiting, and one hundred retained statuses.
 * Jobs are process-local; restart drops queued work and status, never catalog data.
 */
export class ScanJobs {
  private readonly jobs = new Map<string, ScanJob>();
  private readonly pending: { job: ScanJob; actor: string }[] = [];
  private readonly issues = new Map<string,{total:number;wmaUnsupportedCount:number;items:Array<{relativePath:string;pathTruncated:boolean;reason:ScanIssue['reason']}>}>();
  private running = false;
  constructor(private readonly rootIds: readonly string[], private readonly scannerForActor: (actor: string) => { scanRoot(rootId: string, onProgress?: (progress: ScanProgress) => void, onIssue?: (issue:ScanIssue)=>void): Promise<ScanReport> }, private readonly audiobookRootIds:readonly string[]=[]) {}
  isAudiobookIndexing():boolean {return [...this.jobs.values()].some(job=>job.status==='running'&&this.audiobookRootIds.includes(job.rootId));}
  roots():string[] {return [...this.rootIds];}
  recent():ScanJob[] {return [...this.jobs.keys()].reverse().map(id=>this.get(id));}
  start(rootId: string, actor: string): ScanJob {
    if (!this.rootIds.includes(rootId)) throw new ScanRequestError(400, 'Unknown configured root');
    if ([...this.jobs.values()].some(job => job.rootId === rootId && (job.status === 'queued' || job.status === 'running'))) throw new ScanRequestError(409, 'Root scan already pending');
    if (this.pending.length >= 8) throw new ScanRequestError(429, 'Scan queue full');
    while (this.jobs.size >= 100) {
      const oldest = [...this.jobs.values()].find(job => job.status === 'completed' || job.status === 'failed');
      if (!oldest) throw new ScanRequestError(429, 'Scan history full');
      this.jobs.delete(oldest.id);this.issues.delete(oldest.id);
    }
    const job: ScanJob = { id: randomUUID(), rootId, status: 'queued' };
    this.jobs.set(job.id, job);this.issues.set(job.id,{total:0,wmaUnsupportedCount:0,items:[]}); this.pending.push({ job, actor });
    setImmediate(() => { void this.drain(); });
    return { ...job };
  }
  get(id: string): ScanJob {
    const job = this.jobs.get(id);
    if (!job) throw new ScanRequestError(404, 'Unknown scan');
    return { ...job, ...(job.progress ? { progress: { ...job.progress } } : {}), ...(job.report ? { report: { ...job.report } } : {}) };
  }
  getIssues(id:string) {
    const job=this.get(id),issues=this.issues.get(id)!;
    return {status:job.status,total:issues.total,wmaUnsupportedCount:issues.wmaUnsupportedCount,truncated:issues.total>issues.items.length,items:issues.items.map(item=>({...item}))};
  }
  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (let next = this.pending.shift(); next; next = this.pending.shift()) {
        next.job.status = 'running';
        try { next.job.report = await this.scannerForActor(next.actor).scanRoot(next.job.rootId, value => {
          if (next.job.status !== 'running' || !value || !['scanning','reconciling'].includes(value.phase) ||
              ![value.entriesSeen,value.audioProcessed,value.rejected,value.bytesHashed].every(n => Number.isSafeInteger(n) && n >= 0)) return;
          const counts = value.phase==='reconciling' && Number.isSafeInteger(value.reconciledSources) && Number.isSafeInteger(value.totalSources) && value.reconciledSources! >= 0 && value.totalSources! >= value.reconciledSources! && value.totalSources === value.audioProcessed
            ? {reconciledSources:value.reconciledSources!,totalSources:value.totalSources!} : {};
          const parse=value.metadataParseAttempts,memory=value.metadataMemoryHits,persistent=value.metadataPersistentHits;
          const metadata=[parse,memory,persistent].every(n=>Number.isSafeInteger(n)&&n!>=0)&&parse!+memory!+persistent!<=value.entriesSeen
            ? {metadataParseAttempts:parse!,metadataMemoryHits:memory!,metadataPersistentHits:persistent!} : {};
          next.job.progress = { phase: value.phase, entriesSeen: value.entriesSeen, audioProcessed: value.audioProcessed, rejected: value.rejected, bytesHashed: value.bytesHashed, ...(Number.isSafeInteger(value.skipped)&&value.skipped!>=0?{skipped:value.skipped}:{}), ...counts, ...metadata };
        }, issue=>{
          if(next.job.status!=='running'||!issue||!['unsupported_audio','unsupported_wma','invalid_audio','metadata_limit','metadata_timeout'].includes(issue.reason)||typeof issue.relativePath!=='string')return;
          const list=this.issues.get(next.job.id)!;list.total++;
          next.job.diagnosticCount=list.total;
          if(issue.reason==='unsupported_wma'&&++list.wmaUnsupportedCount>5)return;
          const item={relativePath:issue.relativePath.slice(0,1024).replace(/[\u0000-\u001f\u007f]/g,'�'),pathTruncated:issue.relativePath.length>1024,reason:issue.reason};
          if(list.items.length<25)list.items.push(item);else if(issue.reason==='metadata_timeout')list.items[24]=item;
        }); next.job.status = 'completed'; }
        catch (error) {
          next.job.status = 'failed';
          next.job.failureCode = error instanceof MetadataReadError ? 'metadata_failed'
            : error instanceof Error && /^(Missing mount identity|Unsupported mount verifier platform|Mount identity unavailable|Mount identity changed|Unapproved nested mount)$/.test(error.message) ? 'mount_unavailable'
            : error instanceof ScanInventoryLimitError ? 'scan_limit'
            : error instanceof Error && (/^(Scan entry limit reached|Scan depth limit reached|Media processing time limit reached)$/.test(error.message) || error.name === 'AbortError' || error.name === 'TimeoutError') ? 'scan_limit' : 'source_unavailable';
          next.job.error = error instanceof ScanInventoryLimitError ? 'Scan inventory capacity reached. Review the library size before retrying. Catalog unchanged.' : next.job.progress?.phase==='reconciling' ? 'Scan failed; catalog update was not confirmed' : 'Scan unavailable; catalog was not reconciled';
        }
      }
    } finally { this.running = false; }
  }
}
