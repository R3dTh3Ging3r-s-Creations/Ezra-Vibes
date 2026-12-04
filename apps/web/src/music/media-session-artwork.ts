const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxArtworkBytes = 2 * 1024 * 1024;
export type PrivateMediaArtwork = {kind:'track'|'book'; id:string; profileId:string};

function artworkPath({kind,id}:PrivateMediaArtwork) {
  if(!uuid.test(id))return null;
  return (kind==='track'?'/api/media/':'/api/audiobooks/')+encodeURIComponent(id)+'/artwork';
}

/** Never disclose an authenticated API URL to the system Media Session. Read a
 * single bounded local image and let the caller own its revocable Blob URL. */
export async function loadPrivateMediaArtwork(
  source:PrivateMediaArtwork,signal:AbortSignal,current:()=>boolean,request=fetch,
):Promise<Blob|null>{
  const path=artworkPath(source);
  if(!path || !source.profileId || signal.aborted || !current())return null;
  const response=await request(path,{credentials:'same-origin',cache:'no-store',redirect:'error',mode:'same-origin',signal,
    headers:{'X-Expected-Profile-Id':source.profileId}});
  if(!response.ok||response.redirected||signal.aborted||!current())return null;
  const type=response.headers.get('Content-Type')?.split(';')[0]?.toLowerCase();
  if(type!=='image/png'&&type!=='image/jpeg')return null;
  const advertised=response.headers.get('Content-Length');
  if(advertised!==null&&(!/^\d+$/.test(advertised)||Number(advertised)>maxArtworkBytes))return null;
  const reader=response.body?.getReader();
  if(!reader)return null;
  let size=0,complete=false;
  const chunks:Uint8Array<ArrayBuffer>[]=[];
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(signal.aborted||!current())return null;
      if(done){complete=true;break;}
      if(!value||size+value.byteLength>maxArtworkBytes)return null;
      size+=value.byteLength;chunks.push(new Uint8Array(value));
    }
    const blob=new Blob(chunks,{type});
    const head=new Uint8Array(await blob.slice(0,8).arrayBuffer());
    const valid=type==='image/png'?[137,80,78,71,13,10,26,10].every((byte,index)=>head[index]===byte)
      :head[0]===255&&head[1]===216&&head[2]===255;
    return valid&&!signal.aborted&&current()?blob:null;
  }finally{
    if(!complete)void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
