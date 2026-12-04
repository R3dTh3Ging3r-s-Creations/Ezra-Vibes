import { useState } from 'react';
export function AddFeedDialog({onValidate,busy}:{onValidate:(url:string)=>void;busy:boolean}){
 const [url,setUrl]=useState('');return <form onSubmit={e=>{e.preventDefault();onValidate(url);}}><label>Public feed URL<input type="url" required maxLength={4096} value={url} onChange={e=>setUrl(e.target.value)} /></label><button disabled={busy}>Validate URL</button></form>;
}
