export const audioFileAccept='.mp3,.m4a,.m4b,.aac,.flac,.wav,.ogg,.oga,.opus';
const maxFile=2*1024**3;

export function selectionError(file:File):string|null{
 if(!file.size)return 'This file is empty.';
 if(file.size>maxFile)return 'This file is larger than 2 GiB.';
 const dot=file.name.lastIndexOf('.');
 if(dot<0||!audioFileAccept.split(',').includes(file.name.slice(dot).toLowerCase()))return 'Choose a supported audio file.';
 if(file.name.length>255)return 'Shorten this filename to 255 characters or less.';
 return null;
}

export function formatUploadBytes(bytes:number){
 if(bytes<1024)return bytes+' B';
 if(bytes<1024**2)return (bytes/1024).toFixed(1)+' KiB';
 if(bytes<1024**3)return (bytes/1024**2).toFixed(1)+' MiB';
 return (bytes/1024**3).toFixed(2)+' GiB';
}
