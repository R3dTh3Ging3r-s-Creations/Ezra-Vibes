import {MusicListeningTracker,type ListeningSettings} from './music-listening-tracker';
export interface QualifiedAudiobookListen {id:string;bookId:string;chapterId:string;listenedMs:number;generation:number}
type Options={now:()=>number;loadSettings:(profile:string)=>Promise<ListeningSettings>;submit:(profile:string,event:QualifiedAudiobookListen)=>Promise<void>};
/** A per-chapter observation; loading or selecting a chapter is not playback. */
export class AudiobookListeningTracker {
 private context:{profile:string;bookId:string;chapterId:string;occurrence:string}|null=null;
 private readonly tracker:MusicListeningTracker;
 constructor(options:Options){
  this.tracker=new MusicListeningTracker({...options,submit:async(profile,event)=>{
   const current=this.context;if(!current||current.profile!==profile||current.bookId!==event.mediaId)return;
   await options.submit(profile,{id:event.id,bookId:current.bookId,chapterId:current.chapterId,listenedMs:event.listenedMs,generation:event.generation});
  }});
 }
 setContext(profile:string|null,bookId:string|null,chapterId:string|null,mediaId:string|null,occurrence:string){
  const key=profile&&bookId&&chapterId&&mediaId?JSON.stringify([chapterId,mediaId,occurrence]):'';
  if(this.context&&this.context.profile===profile&&this.context.bookId===bookId&&this.context.chapterId===chapterId&&this.context.occurrence===key)return;
  this.context=profile&&bookId&&chapterId&&mediaId?{profile,bookId,chapterId,occurrence:key}:null;
  this.tracker.setContext(profile&&key?profile:null,bookId&&key?bookId:null,key);
 }
 applySettings(profile:string,settings:ListeningSettings){this.tracker.applySettings(profile,settings);}
 playing(position:number){this.tracker.playing(position);}
 pause(){this.tracker.pause();}
 seeking(){this.tracker.seeking();}
 progress(position:number,seeking:boolean,rate:number){this.tracker.progress(position,seeking,rate);}
}
