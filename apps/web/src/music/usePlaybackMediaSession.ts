import {useEffect, useLayoutEffect, useRef} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
import {loadPrivateMediaArtwork,type PrivateMediaArtwork} from './media-session-artwork';

type Controls = {
 key: string;
 title: string;
 artist: string;
 album?: string;
 artwork?: PrivateMediaArtwork;
 playing: boolean;
 ready: boolean;
 position: number;
 duration: number | null;
 playbackRate: number;
 toggle: () => void;
 stop: () => void;
 seek: (seconds: number) => void;
 skip?: (seconds: number) => void;
 previous?: () => void;
 next?: () => void;
};

/** Only the verified owner of the active medium can control it from the OS. */
export function usePlaybackMediaSession(controls: Controls | null) {
 const latest = useRef(controls);
 latest.current = controls;
 const key = controls?.key;
 const title = controls?.title;
 const artist = controls?.artist;
 const album = controls?.album;
 const artProfile=controls?.artwork?.profileId,artKind=controls?.artwork?.kind,artId=controls?.artwork?.id;
 const artKey=artProfile&&artKind&&artId?JSON.stringify([artProfile,artKind,artId]):undefined;
 const artLease=useRef<{key:string;src:string;type:string;generation:number}|null>(null);
 const currentArtKey=useRef(artKey);currentArtKey.current=artKey;
 const draw=useRef<()=>void>(()=>{});
 draw.current=()=>{
  if(typeof MediaMetadata==='undefined'||!('mediaSession' in navigator))return;
  const active=latest.current;
  const expected=active?.artwork?JSON.stringify([active.artwork.profileId,active.artwork.kind,active.artwork.id]):undefined;
  const lease=artLease.current;
  const art:MediaImage={src:new URL('/images/vibes-512.png',location.origin).href,type:'image/png',sizes:'512x512'};
  const images=lease&&lease.key===expected&&lease.generation===captureMemberRequestGeneration()
    ?[{src:lease.src,type:lease.type},art]:[art];
  try{navigator.mediaSession.metadata=active?new MediaMetadata({title:active.title,artist:active.artist,album:active.album,artwork:images}):null;}catch{/* Optional metadata. */}
 };
 useLayoutEffect(()=>{draw.current();return()=>{try{if('mediaSession' in navigator)navigator.mediaSession.metadata=null;}catch{/* Optional metadata. */}};},[key,title,artist,album,artKey]);
 useEffect(()=>{
  if(!artKey||!artProfile||!artKind||!artId||!('mediaSession' in navigator)||typeof MediaMetadata==='undefined')return;
  const controller=new AbortController(),generation=captureMemberRequestGeneration();
  const current=()=>!controller.signal.aborted&&currentArtKey.current===artKey&&generation===captureMemberRequestGeneration();
  const timeout=setTimeout(()=>controller.abort(),8000);
  let objectUrl:string|undefined;
  void loadPrivateMediaArtwork({profileId:artProfile,kind:artKind,id:artId},controller.signal,current).then(blob=>{
   if(!blob||!current())return;
   objectUrl=URL.createObjectURL(blob);
   artLease.current={key:artKey,src:objectUrl,type:blob.type,generation};draw.current();
  }).catch(()=>{}).finally(()=>clearTimeout(timeout));
  return()=>{
   controller.abort();clearTimeout(timeout);
   if(objectUrl){if(artLease.current?.src===objectUrl)artLease.current=null;URL.revokeObjectURL(objectUrl);}
  };
 },[artKey,artProfile,artKind,artId]);
 const playing = controls?.playing;
 const ready = controls?.ready;
 const position = controls?.position;
 const duration = controls?.duration;
 const playbackRate = controls?.playbackRate;
 const canSeekBy = !!controls?.skip;
 const canPrevious = !!controls?.previous;
 const canNext = !!controls?.next;
 useEffect(() => {
  if (!key || !('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  let active = true;
  const current = () => active && latest.current?.key === key ? latest.current : null;
  const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
   ['play', () => {const player = current(); if (player?.ready && !player.playing) player.toggle();}],
   ['pause', () => {const player = current(); if (player?.playing) player.stop();}],
   // Stop is not a seek. Keep a resume position, and make duplicate OS
   // actions idempotent rather than treating Stop as the UI's toggle.
   ['stop', () => current()?.stop()],
   ['seekto', ({seekTime}) => {
    const player = current();
    if (player?.ready && player.duration !== null && player.duration > 0 && typeof seekTime === 'number' && Number.isFinite(seekTime))
     player.seek(Math.max(0, Math.min(seekTime, player.duration)));
   }],
  ];
  if (canSeekBy) {
   const jump = (direction: -1 | 1, seekOffset?: number) => {
    const player = current();
    if (!player?.ready) return;
    const requested = typeof seekOffset === 'number' && Number.isFinite(seekOffset * 1000) && seekOffset > 0 ? seekOffset : 15;
    const duration = player.duration;
    const seconds = duration !== null && Number.isFinite(duration) && duration > 0 ? Math.min(requested, duration) : requested;
    player.skip?.(direction * seconds);
   };
   handlers.push(
    ['seekbackward', details => jump(-1, details?.seekOffset)],
    ['seekforward', details => jump(1, details?.seekOffset)],
   );
  }
  if (canPrevious) handlers.push(['previoustrack', () => current()?.previous?.()]);
  if (canNext) handlers.push(['nexttrack', () => current()?.next?.()]);
  for (const [action, handler] of handlers) {try {session.setActionHandler(action, handler);} catch { /* Not all OS actions are supported. */ }}
  return () => {
   active = false;
   for (const [action] of handlers) {try {session.setActionHandler(action, null);} catch { /* Unsupported action. */ }}
   try {session.playbackState = 'none';} catch { /* Optional state. */ }
   try {session.setPositionState?.();} catch { /* Optional position. */ }
  };
 }, [key, canSeekBy, canPrevious, canNext]);

 useEffect(() => {
  if (!key || !('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  try {session.playbackState = playing ? 'playing' : 'paused';} catch { /* Optional state. */ }
  try {
   if (ready && typeof duration === 'number' && Number.isFinite(duration) && duration > 0 &&
       typeof position === 'number' && Number.isFinite(position) && typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0) {
    session.setPositionState?.({duration, playbackRate, position: Math.max(0, Math.min(position, duration))});
   } else session.setPositionState?.();
  } catch { /* In-app controls remain available. */ }
 }, [key, title, artist, playing, ready, position, duration, playbackRate, canSeekBy, canPrevious, canNext]);
}
