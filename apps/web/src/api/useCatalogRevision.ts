import {useEffect,useState} from 'react';

type Catalog='music'|'audiobooks';
const normalDelay=30_000, unavailableDelay=300_000;
const path='/api/library/catalog-revisions';

/** This optional signal is scoped to one signed-in catalog view, not player state. */
export function useCatalogRevision(profileId:string|undefined,catalog:Catalog,enabled=true){
 const [change,setChange]=useState<{profileId:string;catalog:Catalog;revision:number}>();
 useEffect(()=>{
  if(!profileId||!enabled)return;
  const activeProfileId=profileId;
  let stopped=false, revision:string|null|undefined;
  let current:AbortController|undefined, timer:ReturnType<typeof setTimeout>|undefined;
  let retryNotBefore=0;
  function visible(){return document.visibilityState!=='hidden';}
  function clear(){if(timer!==undefined){clearTimeout(timer);timer=undefined;}}
  function schedule(delay:number){clear();timer=setTimeout(()=>void poll(),delay);}
  async function poll(){
   if(stopped||current||!visible()||!navigator.onLine)return;
   const remaining=retryNotBefore-Date.now();
   if(remaining>0){schedule(remaining);return;}
   clear();
   const controller=new AbortController();current=controller;
   const deadline=setTimeout(()=>controller.abort(),10_000);
   try{
    const response=await fetch(path,{credentials:'same-origin',cache:'no-store',signal:controller.signal,headers:{'X-Expected-Profile-Id':activeProfileId}});
    if(stopped||controller.signal.aborted)return;
    if(!response.ok){
     if([401,403,404,409].includes(response.status))retryNotBefore=Date.now()+unavailableDelay;
     return;
    }
    const value:unknown=await response.json();
    if(stopped||controller.signal.aborted||!value||typeof value!=='object'||!(catalog in value))return;
    const token=(value as Record<Catalog,unknown>)[catalog];
    if(token!==null&&(typeof token!=='string'||!token||token.length>200))return;
    // Only a committed revision refreshes data. Re-read for the first non-null
    // token too: a scan can commit between initial rows and the first poll.
    if(token!==null&&token!==revision){
     setChange(previous=>({profileId:activeProfileId,catalog,revision:(previous?.revision??0)+1}));
    }
    revision=token;
   }catch{/* This is advisory; the normal catalog requests own user-visible errors. */}
   finally{
    clearTimeout(deadline);
    current=undefined;
    if(!stopped&&visible()&&navigator.onLine)schedule(Math.max(normalDelay,retryNotBefore-Date.now()));
   }
  }
  function visibility(){
   if(!visible()){clear();return;}
   void poll();
  }
  function offline(){clear();current?.abort();}
  function online(){void poll();}
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('online',online);
  window.addEventListener('offline',offline);
  void poll();
  return()=>{
   stopped=true;clear();current?.abort();
   document.removeEventListener('visibilitychange',visibility);
   window.removeEventListener('online',online);
   window.removeEventListener('offline',offline);
  };
 },[profileId,catalog,enabled]);
 return change?.profileId===profileId&&change?.catalog===catalog?change.revision:0;
}
