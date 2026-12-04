import type { ReactNode } from 'react';
import './playback-console.css';

function ControlIcon({kind}:{kind:'previous'|'next'|'play'|'pause'|'up'|'down'}) {
 const paths={previous:'M5 5v14m14-14L8 12l11 7Z',next:'M19 5v14M5 5l11 7-11 7Z',play:'m8 5 12 7-12 7Z',pause:'M9 5v14m6-14v14',up:'M7 10v10H3V10Zm0 9h11c1 0 2-1 2-2l1-6c0-1-1-2-2-2h-5l1-4c0-2-2-2-3-1L7 10',down:'M7 14V4H3v10Zm0-9h11c1 0 2 1 2 2l1 6c0 1-1 2-2 2h-5l1 4c0 2-2 2-3 1l-5-6'};
 return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d={paths[kind]}/></svg>;
}

export function SongTransport({canPrevious,canNext,playing,ready,busy,onPrevious,onToggle,onNext,rail=false}:{canPrevious:boolean;canNext:boolean;playing:boolean;ready:boolean;busy:boolean;onPrevious:()=>void;onToggle:()=>void;onNext:()=>void;rail?:boolean}) {
 return <div className={rail?"song-transport player-transport song-transport-rail":"song-transport"} role="group" aria-label="Song playback">
  <button type="button" disabled={!canPrevious||busy} onClick={onPrevious}><ControlIcon kind="previous"/><span>Previous track</span></button>
  <button type="button" className={rail?"song-transport-primary primary-play":"song-transport-primary"} disabled={!ready} onClick={onToggle}><ControlIcon kind={playing?'pause':'play'}/><span>{playing?'Pause':'Play'}</span></button>
  <button type="button" disabled={!canNext||busy} onClick={onNext}><ControlIcon kind="next"/><span>Skip track</span></button>
 </div>;
}

export function StationFeedbackControls({vote,busy,onVote}:{vote?:'up'|'down'|null;busy:boolean;onVote:(vote:'up'|'down')=>void}) {
 return <div className="station-reactions" role="group" aria-label="Station feedback">
  <div className="station-reactions-copy"><strong>Tune this station</strong><p>Feedback is private to you and this station.</p></div>
  <div className="station-reactions-choices">
   <button type="button" aria-pressed={vote==='up'} disabled={busy} onClick={()=>onVote('up')}><ControlIcon kind="up"/><span>Thumbs up</span></button>
   <button type="button" aria-pressed={vote==='down'} disabled={busy} onClick={()=>onVote('down')}><ControlIcon kind="down"/><span>Thumbs down</span></button>
  </div>
  {vote && <p className="station-reactions-status">{vote==='up'?'Thumbs up selected.':'Thumbs down selected.'}</p>}
 </div>;
}

export function SongConsole({children}:{children:ReactNode}) {
 return <div className="song-console">{children}</div>;
}
