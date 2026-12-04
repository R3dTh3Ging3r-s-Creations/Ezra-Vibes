import {useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import './AudioVisualizer.css';

const modes = ['Off','Spectrum','Waveform','Mirrored Spectrum','Pulse'] as const;
type Mode = typeof modes[number];
type CaptureAudio = HTMLAudioElement & {captureStream?:()=>MediaStream};
type Props = {target:HTMLDivElement|null;audio:React.RefObject<HTMLAudioElement|null>;sourceKey:string;mediaItemId:string;playing:boolean;ready:boolean};

/** Each bar is one measured FFT bin. Mirroring reflects those same bins around the midline. */
function drawSpectrum(paint:CanvasRenderingContext2D,bins:Uint8Array,width:number,height:number,mirror:boolean){
 const bars=32,step=width/bars,center=height/2,range=(mirror?center:height)-4;
 for(let i=0;i<bars;i++){
  const size=bins[i]*range/255;
  if(size<1)continue;
  paint.fillRect(i*step+1,(mirror?center:height)-size,step-3,mirror?size*2:size);
 }
}
function drawWaveform(paint:CanvasRenderingContext2D,wave:Uint8Array,width:number,height:number){
 paint.lineWidth=2;
 paint.lineJoin='round';
 paint.beginPath();
 for(let i=0;i<wave.length;i++){
  const x=i*width/(wave.length-1), y=height/2-(wave[i]-128)*(height/2-4)/128;
  if(i===0)paint.moveTo(x,y);else paint.lineTo(x,y);
 }
 paint.stroke();
}
function pulseLevel(wave:Uint8Array){
 let sum=0;
 for(const sample of wave){const amplitude=(sample-128)/128;sum+=amplitude*amplitude;}
 return Math.min(1,Math.sqrt(sum/wave.length)*2);
}
function drawPulse(paint:CanvasRenderingContext2D,width:number,height:number,level:number){
 // Always use the same ink and no flashes or opacity changes. A low-pass
 // RMS envelope controls only a small outward motion; silence is still.
 const radius=Math.min(width,height)*(.20+.15*level);
 paint.lineWidth=2.5;
 paint.beginPath();
 paint.arc(width/2,height/2,radius,0,Math.PI*2);
 paint.stroke();
 paint.beginPath();
 paint.arc(width/2,height/2,radius*.68,0,Math.PI*2);
 paint.stroke();
}

function musicCaptureUrl(src:string) {
 const url = new URL(src,location.href);
 return url.origin === location.origin && url.protocol === location.protocol &&
  /^\/api\/media\/[^/]+$/.test(url.pathname) &&
  (url.search === '' || url.search === '?format=mp3') ? url : null;
}


export function AudioVisualizer({target,audio,sourceKey,mediaItemId,playing,ready}:Props) {
 const id = useId();
 const [mode,setMode] = useState<Mode>('Off');
 const modeRef = useRef(mode);modeRef.current=mode;
 const shown=target!==null,enabled=mode!=='Off';
 const [context,setContext] = useState<AudioContext|null>(null);
 const [failed,setFailed] = useState(false);
 const [reduced,setReduced] = useState(()=>matchMedia('(prefers-reduced-motion: reduce)').matches);
 const choice = useRef<AudioContext|null>(null);
 const canvas = useRef<HTMLCanvasElement>(null);
 const releaseGraph = useRef<(()=>void)|null>(null);
 const available = typeof AudioContext === 'function' &&
  typeof (HTMLMediaElement.prototype as CaptureAudio).captureStream === 'function';
 const currentSrc=audio.current?.currentSrc;
 const sourceUnavailable=!!(ready&&currentSrc&&!musicCaptureUrl(currentSrc));
 const stop = () => {
  releaseGraph.current?.();
  if(choice.current) {void choice.current.close().catch(()=>{});choice.current=null;}
 };
 useEffect(() => {
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const disable = () => {stop();setMode('Off');setContext(null);};
  const change = () => {setReduced(preference.matches);if(preference.matches)disable();};
  const visibility = () => {if(document.hidden)disable();};
  preference.addEventListener?.('change',change);
  document.addEventListener('visibilitychange',visibility);
  return () => {
   preference.removeEventListener?.('change',change);
   document.removeEventListener('visibilitychange',visibility);
   stop();
  };
 }, []);

 useEffect(()=>{
  if(!shown){stop();setContext(null);setMode('Off');}
 },[shown]);

 function select(next:Mode) {
  if(next==='Off') {stop();setContext(null);setMode(next);return;}
  if(!available||reduced||sourceUnavailable||document.hidden||failed)return;
  setMode(next);
  if(choice.current)return;
  try {
   const opened = new AudioContext();
   choice.current = opened;
   // Resume in the explicit radio interaction; do not touch native media.
   void opened.resume().then(()=>{
    if(choice.current===opened)setContext(opened);
   },()=>{
    if(choice.current===opened){stop();setFailed(true);setMode('Off');}
   });
  } catch {stop();setFailed(true);setMode('Off');}
 }

 useEffect(() => {
  if(!shown||!enabled||!context||!playing||!ready)return;
  const element = audio.current as CaptureAudio|null;
  let surface:HTMLCanvasElement|null=null,paint:CanvasRenderingContext2D|null=null,color='';
  let capture:MediaStream|undefined,owned:MediaStreamTrack|undefined,source:MediaStreamAudioSourceNode|undefined;
  let analyser:AnalyserNode|undefined,frame=0,listen: (()=>void)|undefined,disposed=false;
  const clean = () => {
   if(disposed)return;
   disposed=true;
   if(releaseGraph.current===clean)releaseGraph.current=null;
   cancelAnimationFrame(frame);
   if(listen)capture?.removeEventListener('addtrack',listen);
   owned?.stop();
   source?.disconnect();analyser?.disconnect();
   if(paint&&surface)paint.clearRect(0,0,surface.width,surface.height);
  };
  const fail = () => {clean();stop();setContext(null);setFailed(true);setMode('Off');};
  try {
   if(!element?.captureStream)throw Error('Capture unavailable');
   if(musicCaptureUrl(element.currentSrc)?.pathname!=='/api/media/'+encodeURIComponent(mediaItemId))return;
   const capturedSrc = element.currentSrc;
   const active = () => !disposed&&choice.current===context&&!document.hidden&&
    element.currentSrc===capturedSrc&&!element.paused&&!element.ended;
   capture = element.captureStream();
   releaseGraph.current=clean;
   const wire = () => {
    if(!active()||owned)return;
    // A newly decoded track can be added after captureStream returns.
    const original = capture?.getAudioTracks().find(track=>track.readyState==='live');
    if(!original)return;
    try {
     // Browsers can share source tracks between streams. Stop only our clone.
     owned = original.clone();
     source = context.createMediaStreamSource(new MediaStream([owned]));
     const sampler = context.createAnalyser();
     analyser=sampler;
     sampler.fftSize = 512;
     source.connect(sampler); // Analysis only; native output remains outside Web Audio.
     const bins = new Uint8Array(sampler.frequencyBinCount),wave=new Uint8Array(sampler.fftSize);
     let last=0,lastInk=0,level=0;
     const draw = (now:number) => {
      if(!active())return;
      frame = requestAnimationFrame(draw);
      const destination=canvas.current;
      if(now-last<33||!destination?.isConnected)return;
      if(surface!==destination){
       surface=destination;
       paint=surface.getContext('2d');lastInk=-Infinity;
      }
      if(!paint)return;
      if(now-lastInk>=250){lastInk=now;color=getComputedStyle(destination).color;}
      const {width,height}=destination;
      const elapsed=Math.min(100,now-last);
      last=now;paint.clearRect(0,0,width,height);
      paint.strokeStyle=color;paint.fillStyle=color;
      switch(modeRef.current){
       case 'Spectrum':case 'Mirrored Spectrum':
        sampler.getByteFrequencyData(bins);
        drawSpectrum(paint,bins,width,height,modeRef.current==='Mirrored Spectrum');
        break;
       case 'Waveform':
        sampler.getByteTimeDomainData(wave);
        drawWaveform(paint,wave,width,height);
        break;
       case 'Pulse': {
        sampler.getByteTimeDomainData(wave);
        const target=pulseLevel(wave);
        level+=(target-level)*(1-Math.exp(-elapsed/240));
        drawPulse(paint,width,height,level);
        break;
       }
      }
     };
     frame=requestAnimationFrame(draw);
    } catch {fail();}
   };
   listen=wire;
   capture.addEventListener('addtrack',wire);
   wire();
  } catch {fail();}
  return clean;
 }, [audio,sourceKey,mediaItemId,playing,ready,shown,enabled,context]);

 const blocked=failed||!available||reduced||sourceUnavailable;
 const status=reduced?'Visualizer is off while Reduce Motion is on.':failed||sourceUnavailable?'Visualizer unavailable for this audio.':!available?'Visualizer unavailable in this browser.':
  mode==='Off'?'Visualizer off.':!playing||!ready?'Visualizer waits for playback.':!context?'Starting visualizer.':`${mode} selected.`;
 // One host and one graph; only the visible destination owns this canvas.
 if(!target)return null;
 return createPortal(<section className="audio-visualizer" aria-label="Audio visualizer">
  <details className="audio-visualizer-settings">
   <summary>Visualizer settings</summary>
   <fieldset aria-describedby={id+'-status'}>
    <legend>Audio visualizer</legend>
    <div className="audio-visualizer-modes">{modes.map(option=><label key={option}>
     <input type="radio" name={id} checked={mode===option} disabled={option!=='Off'&&blocked} onChange={()=>select(option)} />{option}
    </label>)}</div>
   </fieldset>
  </details>
  <p id={id+'-status'} role="status">{status}</p>
  {mode!=='Off'&&!blocked&&<canvas ref={canvas} width="480" height="96" aria-hidden="true" />}
 </section>,target);
}
