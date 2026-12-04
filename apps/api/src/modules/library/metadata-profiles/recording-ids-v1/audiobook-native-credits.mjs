const fields=Object.freeze({AUTHOR:'author',NARRATOR:'narrator',PUBLISHER:'publisher',SERIES:'series',SERIESPOSITION:'seriesPosition'});
const recordingFields=Object.freeze({ISBN:'isbn13',ISBN10:'isbn13',ISBN13:'isbn13',ASIN:'asin'});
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
function collectNativeFields(native,container,fieldMap,normalize){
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
   if(typeof key!=='string'||!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key))continue;
   const name=key.toUpperCase();if(!Object.hasOwn(fieldMap,name))continue;
   const field=fieldMap[name],value=normalize(field,tag.value,name);
   if(!value||found.has(field)&&found.get(field)!==value)found.set(field,null);
   else if(!found.has(field))found.set(field,value);
  }
 }
 const out={};
 for(const field of Object.values(fieldMap)){
  const value=found.get(field);
  if(value&&(field!=='seriesPosition'||out.series))out[field]=value;
 }
 return Object.keys(out).length?out:undefined;
}

function isbn13Check(body){
 let sum=0;
 for(let i=0;i<body.length;i++)sum+=Number(body[i])*(i%2===0?1:3);
 return String((10-(sum%10))%10);
}
function normalizeRecordingId(field,raw,key){
 if(typeof raw!=='string'||raw.length>64||/[\p{Cc}\p{Cf}]/u.test(raw))return;
 const input=raw.trim();
 if(field==='asin'){
  if(!/^[a-zA-Z0-9]{10}$/.test(input)||input==='0000000000')return;
  return input.toUpperCase();
 }
 // Only recognized explicit identifiers: separators and the ISBN-10 check
 // letter are accepted. No label, Unicode digits, or arbitrary prefix.
 if(!/^[0-9Xx](?:[0-9Xx -]{0,30}[0-9Xx])?$/.test(input))return;
 const value=input.replace(/[ -]/g,'').toUpperCase();
 if(key!=='ISBN13'&&/^[0-9]{9}[0-9X]$/.test(value)&&!/^([0-9])\1{9}$/.test(value)){
  let sum=0;
  for(let i=0;i<10;i++)sum+=(value[i]==='X'?10:Number(value[i]))*(10-i);
  if(sum%11!==0)return;
  const body='978'+value.slice(0,9);
  return body+isbn13Check(body);
 }
 if(key!=='ISBN10'&&/^97[89][0-9]{10}$/.test(value)&&isbn13Check(value.slice(0,12))===value[12])return value;
}
export function audiobookNativeCredits(native,container){
 return collectNativeFields(native,container,fields,normalized);
}
/** Identifier syntax is not proof of an audio edition. Consumers must still
 * match a verified edition; this never reads common UPC, label or work IDs. */
export function audiobookNativeRecordingIds(native,container){
 return collectNativeFields(native,container,recordingFields,normalizeRecordingId);
}
