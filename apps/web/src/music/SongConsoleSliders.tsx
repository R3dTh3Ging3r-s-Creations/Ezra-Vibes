import {useId} from 'react';
import './song-console-sliders.css';

type Props={time:number;duration:number;volume:number;ready:boolean;onSeek:(value:number)=>void;onVolume:(value:number)=>void};
const clock=(seconds:number)=>`${Math.floor(seconds/60)}:${String(Math.floor(seconds%60)).padStart(2,'0')}`;
export function SongConsoleSliders({time,duration,volume,ready,onSeek,onVolume}:Props){
 const id=useId(), total=Number.isFinite(duration)&&duration>0?duration:null;
 const elapsed=Math.max(0,Math.min(Number.isFinite(time)?time:0,total??Number.MAX_SAFE_INTEGER));
 const position=clock(elapsed), end=total!==null?clock(total):'--:--';
 const percent=Math.round(volume*100)+'%';
 return <div className="song-console-sliders" role="group" aria-label="Track position and volume">
  <div className="song-console-slider">
   <div className="song-console-slider-heading"><label htmlFor={id+'-seek'}>Seek within track</label><span aria-hidden="true">{position} / {end}</span></div>
   <input id={id+'-seek'} aria-valuetext={total===null?position:`${position} of ${end}`} type="range" min="0" max={total??1} step="1" value={Math.min(elapsed,total??1)} disabled={!ready||total===null} onChange={event=>onSeek(Number(event.target.value))}/>
  </div>
  <div className="song-console-slider">
   <div className="song-console-slider-heading"><label htmlFor={id+'-volume'}>Volume</label><span aria-hidden="true">{percent}</span></div>
   <input id={id+'-volume'} aria-valuetext={percent} aria-describedby={id+'-volume-help'} type="range" min="0" max="1" step="0.05" value={volume} onChange={event=>onVolume(Number(event.target.value))}/>
   <small id={id+'-volume-help'}>On devices that control volume themselves, use the device volume buttons.</small>
  </div>
 </div>;
}
