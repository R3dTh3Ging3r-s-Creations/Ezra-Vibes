const fields=Object.freeze({AUTHOR:'author',NARRATOR:'narrator',PUBLISHER:'publisher',SERIES:'series',SERIESPOSITION:'seriesPosition'});
const allowedFamilies=/^(MPEG|ADTS|FLAC|Ogg|M4A|isom|mp4|QuickTime)/i;
const textLimit=256;
const nativeLimit=8192;

function sourceKey(namespace,id){
 if(namespace==='vorbis')return id;
 if(namespace==='ID3v2.3'||namespace==='ID3v2.4'){
  if(id==='TPUB')return 'PUBLISHER';
  return id.startsWith('TXXX:')?id.slice(5):undefined;
 }
 const apple='----:com.apple.iTunes:';
 if(namespace==='iTunes'&&id.startsWith(apple))return id.slice(apple.length);
}
function normalized(field,raw){
 if(typeof raw!=='string'||raw.length>2*textLimit||/[\p{Cc}\p{Cf}]/u.test(raw))return;
 const value=raw.trim().normalize('NFC');
 if(!value||Array.from(value).length>textLimit)return;
 if(field!=='seriesPosition')return value;
 // Keep decimal values exact without floating point, but allow ordinary
 // zero-padded tags from media tooling. Never treat TRACKNUMBER as position.
 if(value.length>32||!/^\d+(?:\.\d+)?$/.test(value))return;
 const [whole,part='']=value.split('.');
 const integral=whole.replace(/^0+(?=\d)/,'');
 const fraction=part.replace(/0+$/,'');
 if(integral.length>4||fraction.length>3||(integral==='0'&&!fraction))return;
 return integral+(fraction?'.'+fraction:'');
}

/** Only called for a trusted audiobook catalog input; container detection is
 * from the file parser, never its extension. No common.artist/label or
 * filename-derived fields are considered. Native provenance stays private. */
export function audiobookNativeCredits(native,container){
 if(!native||typeof container!=='string'||!allowedFamilies.test(container))return;
 const accepted=[];
 if(/^(MPEG|ADTS)/i.test(container))accepted.push('ID3v2.3','ID3v2.4');
 if(/^(FLAC|Ogg)/i.test(container))accepted.push('vorbis');
 if(/^(M4A|isom|mp4|QuickTime)/i.test(container))accepted.push('iTunes');
 const found=new Map();
 let inspected=0;
 for(const namespace of accepted){
  const entries=native[namespace];if(!Array.isArray(entries))continue;
  inspected+=entries.length;if(inspected>nativeLimit)return;
  for(const tag of entries){
   if(!tag||typeof tag.id!=='string'||tag.id.length>64)continue;
   const key=sourceKey(namespace,tag.id);
   if(typeof key!=='string'||!/^[a-zA-Z]+$/.test(key))continue;
   const name=key.toUpperCase();if(!Object.hasOwn(fields,name))continue;
   const field=fields[name],value=normalized(field,tag.value);
   if(!value||found.has(field)&&found.get(field)!==value)found.set(field,null);
   else if(!found.has(field))found.set(field,value);
  }
 }
 const out={};
 for(const field of Object.values(fields)){
  const value=found.get(field);
  if(value&&(field!=='seriesPosition'||out.series))out[field]=value;
 }
 return Object.keys(out).length?out:undefined;
}
