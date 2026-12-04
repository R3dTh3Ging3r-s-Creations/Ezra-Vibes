import {useState} from 'react';
export function PodcastArtwork({path,title}:{path?:string;title:string}){
 const [failed,setFailed]=useState(false);
 const safe=path&&/^\/api\/podcasts\/(shows|episodes)\/[^/]+\/artwork$/.test(path);
 return safe&&!failed?<img className="podcast-artwork" src={path} alt="" loading="lazy" onError={()=>setFailed(true)}/>:<span className="podcast-monogram" aria-hidden="true">{title.slice(0,1)}</span>;
}
