export interface ListeningSettings { enabled: boolean; generation: number; retentionDays: 90; storedEvents?:number; maxEvents?:number }
export interface QualifiedListen { id: string; mediaId: string; listenedMs: number; generation: number }
type TrackerOptions = { now: () => number; loadSettings: (profile: string) => Promise<ListeningSettings>; submit: (profile: string, event: QualifiedListen) => Promise<void>; complete?: (profile:string,eventId:string,generation:number)=>Promise<void>; skip?: (profile:string,eventId:string,generation:number)=>Promise<void> };

/** Counts continuous advancing audio after privacy settings have been loaded.
 * This is a client observation, not proof that a person heard the sound. */
export class MusicListeningTracker {
  private context: { profile:string; mediaId:string; occurrence:string; settings:ListeningSettings|null; playedMs:number; mediaMs:number; canComplete:boolean; began:boolean; receipt:{id:string;sent:Promise<void>}|null; outcome:'completed'|'skipped'|null; reachedEnd:boolean } | null = null;
  private running = false;
  private suspended = false;
  private accessEpoch = 0;
  private anchor: { time:number; position:number } | null = null;
  constructor(private readonly options: TrackerOptions) {}
  setContext(profile:string|null,mediaId:string|null,occurrence:string):void {
    if (this.context && this.context.profile===profile && this.context.mediaId===mediaId && this.context.occurrence===occurrence) return;
    this.context = profile && mediaId ? { profile,mediaId,occurrence,settings:null,playedMs:0,mediaMs:0,canComplete:true,began:false,receipt:null,outcome:null,reachedEnd:false } : null;
    this.running = false; this.anchor = null; this.suspended = false; ++this.accessEpoch;
    const current = this.context;
    if (current) void this.options.loadSettings(current.profile).then(settings => { if (this.context === current) this.applySettings(current.profile,settings); }).catch(() => {});
  }
  /** Keep the occurrence/receipt, but do not credit playback while Members
   * access is unverified. A fresh privacy read precedes a new time anchor. */
  suspend():void { ++this.accessEpoch; this.suspended = true; this.pause(); }
  resumeVerified(profile:string,position:()=>number|null):void {
    const current=this.context;
    if(!this.suspended||!current||current.profile!==profile)return;
    const epoch=++this.accessEpoch;
    void this.options.loadSettings(profile).then(settings=>{
      if(this.context!==current||epoch!==this.accessEpoch||!this.suspended)return;
      if(!settings||typeof settings.enabled!=='boolean'||!Number.isSafeInteger(settings.generation)||
        settings.generation<1||settings.retentionDays!==90||
        current.settings&&(settings.generation<current.settings.generation||
          settings.generation===current.settings.generation&&settings.enabled!==current.settings.enabled))return;
      this.applySettings(profile,settings);
      const next=position();
      if(next===null)return;
      this.suspended=false;
      if(Number.isFinite(next))this.playing(next);
    }).catch(()=>{});
  }
  applySettings(profile:string,settings:ListeningSettings):void {
    const current=this.context;
    if(!current||current.profile!==profile||!settings||typeof settings.enabled!=='boolean'||!Number.isSafeInteger(settings.generation)||settings.generation<1||settings.retentionDays!==90)return;
    if(current.settings && settings.generation<=current.settings.generation)return;
    current.settings=settings;current.playedMs=0;current.mediaMs=0;current.began=false;current.canComplete=true;current.receipt=null;current.outcome=null;this.anchor=null;
  }
  playing(position:number):void {
    if(this.suspended)return;
    if(this.context?.settings?.enabled&&!this.context.began){this.context.began=true;this.context.canComplete&&=Number.isFinite(position)&&position<=0.5;}
    this.running=true; this.anchor=Number.isFinite(position)?{time:this.options.now(),position}:null; }
  pause():void { this.running=false; this.anchor=null; }
  seeking():void { this.anchor=null;if(this.context)this.context.canComplete=false; }
  progress(position:number,seeking:boolean,rate:number):void {
    const current=this.context,now=this.options.now();
    if(seeking&&current)current.canComplete=false;
    if(!current||this.suspended||!this.running||!current.settings?.enabled||seeking||!Number.isFinite(position)||!Number.isFinite(now)||!Number.isFinite(rate)||rate<=0||rate>4){this.anchor=null;return;}
    if(!current.began){current.began=true;current.canComplete&&=position<=0.5;}
    const previous=this.anchor;this.anchor={time:now,position};if(!previous)return;
    const wall=now-previous.time,advance=(position-previous.position)*1000;
    // Reject backwards jumps, discontinuities and long suspensions. The small
    // tolerance accommodates timeupdate scheduling without treating seeks as listening.
    if(advance>wall*rate+300||advance<0)current.canComplete=false;
    if(wall<=0||wall>15000||advance<=0||advance>wall*rate+300)return;
    current.playedMs+=Math.min(wall,advance/rate);
    current.mediaMs+=advance;
    if(current.playedMs>=10000&&!current.receipt){
      const id=crypto.randomUUID();
      const sent=this.options.submit(current.profile,{id,mediaId:current.mediaId,listenedMs:Math.min(3600000,Math.floor(current.playedMs)),generation:current.settings.generation});
      void sent.catch(()=>{});
      current.receipt={id,sent};
    }
  }
  ended(position:number,duration:number):void{
    if(this.suspended)return;
    const current=this.context;
    if(current)current.reachedEnd=true;
    if(!current?.settings?.enabled||!current.receipt||!current.began||!current.canComplete||current.outcome||
      !Number.isFinite(duration)||duration<=0||!Number.isFinite(position)||Math.abs(duration-position)>0.5||
      current.mediaMs<duration*900)return;
    current.outcome='completed';
    const {profile,receipt,settings}=current;
    void receipt.sent.then(()=>{
      if(current.settings!==settings)return;
      return this.options.complete?.(profile,receipt.id,settings.generation);
    }).catch(()=>{});
  }
  /** Only explicit user Next captures this. Invoke after a confirmed advance. */
  captureSkip(): (()=>void)|undefined {
    const current=this.context;
    if(this.suspended||!current?.settings?.enabled||!current.receipt||current.outcome||current.reachedEnd)return;
    const {profile,receipt,settings}=current;
    return ()=>{
      if(current.settings!==settings||current.receipt!==receipt||current.outcome||current.reachedEnd)return;
      current.outcome='skipped';
      void receipt.sent.then(()=>{
        if(current.settings!==settings)return;
        return this.options.skip?.(profile,receipt.id,settings.generation);
      }).catch(()=>{});
    };
  }

}
