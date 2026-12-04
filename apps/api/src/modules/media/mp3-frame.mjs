/** Check only the first complete Layer III frame of our LAME artifacts.
 * Keep the already opened descriptor; never validate by a second path open.
 * This is necessary, not a full-stream integrity proof. */
export async function hasCompleteMp3Frame(file, size) {
  if (!Number.isSafeInteger(size) || size < 10) return false;
  const initial=Buffer.alloc(10);
  if((await file.read(initial,0,initial.length,0)).bytesRead!==initial.length)return false;
  let offset=0;
  if(initial.toString('ascii',0,3)==='ID3'){
    if(initial[3]!==3&&initial[3]!==4||initial.subarray(6).some(byte=>byte>127))return false;
    offset=10+initial.subarray(6).reduce((length,value)=>128*length+value,0);
    if(initial[3]===4&&(initial[5]&0x10))offset+=10;
  }
  const frame=Buffer.alloc(4);
  if(offset+frame.length>size||(await file.read(frame,0,frame.length,offset)).bytesRead!==frame.length)return false;
  const bits=frame.readUInt32BE();
  const version=(bits>>>19)&3,rate=(bits>>>12)&15,sample=(bits>>>10)&3;
  if(bits>>>21!==2047||version===1||((bits>>>17)&3)!==1||rate===0||rate===15||sample===3)return false;
  const bitrate=(version===3?[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]:
    [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[rate];
  const sampleRate=[44100,48000,32000][sample]/(version===3?1:version===2?2:4);
  const bytes=Math.floor((version===3?144000:72000)*bitrate/sampleRate)+((bits>>>9)&1);
  return bytes>=frame.length&&offset+bytes<=size;
}
