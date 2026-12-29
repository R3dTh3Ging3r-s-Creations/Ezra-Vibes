import {readFileSync} from 'node:fs';
const declarations=JSON.parse(readFileSync(new URL('./ordinary-routes.json',import.meta.url),'utf8'));
const compiled=declarations.map(route=>({...route,pattern:new RegExp('^'+route.path.split('/').map(part=>part.startsWith(':')?'[^/]+':part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('/')+'$')}));
export const ordinaryRoutes=Object.freeze(declarations.map(Object.freeze));
const limits=Object.freeze({path:4096,smallBody:4096,bookmarkBody:8192,bookmarkOrder:524288,playlistOrder:1048576});
export class VibesRequestError extends Error{constructor(status,message='Request unavailable'){super(message);this.statusCode=status;}}
const filters = [
 { method: 'GET', path: '/api/music/station-filters' },
 { method: 'POST', path: '/api/music/station-filters/preview' },
];
export function ordinaryRoute(method,target,hostedFilters=false){
 if(typeof target!=='string'||target.length>limits.path||!target.startsWith('/')||target.startsWith('//')||/[\\\x00-\x20\x7f#]/.test(target))return null;
 const path=target.split('?')[0];if(/%(?:2f|5c|25|0[0-9a-f]|1[0-9a-f]|7f)/i.test(path))return null;
 let decoded;try{decoded=decodeURIComponent(path);}catch{return null;}
 if(decoded.split('/').some(part=>part==='.'||part==='..')||/[\\\x00-\x1f\x7f]/.test(decoded))return null;
 const wanted=method==='HEAD'?'GET':method,route=compiled.find(row=>row.method===wanted&&row.pattern.test(path))
  ?? (hostedFilters ? filters.find(row=>row.method===wanted&&row.path===path) : undefined);
 if(!route)return null;
 const mutation=!['GET','HEAD'].includes(method),stream=route.path==='/api/media/:id';let maxBody=limits.smallBody;
 if(route.path==='/api/music/playlists/:id/items/order')maxBody=limits.playlistOrder;
 else if(route.path==='/api/audiobooks/:bookId/bookmarks/order')maxBody=limits.bookmarkOrder;
 else if(route.path==='/api/audiobooks/:bookId/bookmarks'&&method==='POST')maxBody=limits.bookmarkBody;
 return {...route,mutation,stream,maxBody};
}
export function requestHeaders(request){
 const counts=new Map();for(let i=0;i<request.rawHeaders.length;i+=2){const name=request.rawHeaders[i].toLowerCase();counts.set(name,(counts.get(name)??0)+1);}
 for(const name of ['host','x-expected-profile-id','x-ezra-station-contract','content-length','content-type','origin','sec-fetch-site','transfer-encoding','prefer'])if((counts.get(name)??0)>1)throw new VibesRequestError(400);
 if(request.headers['transfer-encoding']!==undefined||request.headers.expect!==undefined||request.headers.upgrade!==undefined||request.headers['content-encoding']!==undefined)throw new VibesRequestError(400);
 const length=request.headers['content-length'];if(length!==undefined&&(typeof length!=='string'||!/^\d{1,7}$/.test(length)))throw new VibesRequestError(400);
 return Number(length??0);
}
export function admitProtocol(request,target){
 const route=ordinaryRoute(request.method,request.url,target.hostedFilters===true);if(!route)throw new VibesRequestError(404);
 const length=requestHeaders(request);if(!route.mutation&&length!==0)throw new VibesRequestError(400);
 if(route.mutation){
  if(request.headers.origin!==target.origin||request.headers['sec-fetch-site']!=='same-origin')throw new VibesRequestError(403);
  if(length>route.maxBody)throw new VibesRequestError(413);
  if(length>0&&request.headers['content-type']!=='application/json')throw new VibesRequestError(415);
 }
 const prefer=request.headers.prefer;if(prefer!==undefined&&(prefer!=='return=minimal'||route.path!=='/api/music/stations/:id/save'||request.method!=='POST'))throw new VibesRequestError(400);
 const expected=request.headers['x-expected-profile-id'];
 if(expected!==undefined&&(typeof expected!=='string'||!/^[a-f0-9-]{36}$/i.test(expected)))throw new VibesRequestError(400);
 const contract=request.headers['x-ezra-station-contract'];if(contract!==undefined&&!['2','3'].includes(contract)&&
   !(target.hostedFilters===true&&contract==='4'&&/^\/api\/music\/(?:station-filters|stations|saved-stations)(?:\/|$)/.test(route.path)))throw new VibesRequestError(400);
 return {...route,length};
}
