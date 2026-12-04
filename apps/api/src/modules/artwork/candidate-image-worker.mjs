import {parentPort,workerData} from 'node:worker_threads';
import sharp from 'sharp';

const {bytes,width,height,maxBytes,maxEdge}=workerData;
const input=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
const png=Buffer.from([137,80,78,71,13,10,26,10]);
const jpeg=Buffer.from([255,216,255]);
const webp=input.subarray(0,4).equals(Buffer.from('RIFF'))&&input.subarray(8,12).equals(Buffer.from('WEBP'));
const expected=input.subarray(0,8).equals(png)?'png':input.subarray(0,3).equals(jpeg)?'jpeg':webp?'webp':null;
try{
 if(!expected)throw Error('Not a supported raster image');
 const decoder=sharp(input,{limitInputPixels:maxEdge*maxEdge,failOn:'warning',animated:false});
 const info=await decoder.metadata();
 if(info.format!==expected||info.width!==width||info.height!==height||(info.pages??1)!==1)throw Error('Image does not match candidate');
 // Re-encoding drops embedded metadata; only the bounded normalized bytes
 // may eventually be stored and served, not the original file submitted.
 const result=await decoder.autoOrient().png().toBuffer({resolveWithObject:true});
 if(result.data.length<1||result.data.length>maxBytes)throw Error('Normalized image is out of bounds');
 parentPort.postMessage({bytes:result.data,width:result.info.width,height:result.info.height});
}catch{parentPort.postMessage(null);}
