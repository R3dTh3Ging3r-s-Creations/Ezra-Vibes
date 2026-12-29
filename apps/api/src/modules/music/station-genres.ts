import {normalizedGenres} from './moods.js';

// Add broader stations without dropping the original style or changing a saved seed.
// Only known style names participate. Splitting arbitrary words would turn e.g.
// "Kid Rock tribute" into Rock and "Country Roads" into Country.
const parents=new Map<string,Set<string>>();
function include(parent:string,styles:string){
  for(const style of styles.split('|')){
    if(!parents.has(style))parents.set(style,new Set());
    parents.get(style)!.add(parent);
  }
}
include('country','country rock|country pop|pop country|alternative country|alternative country rock|alt country|indie country|contemporary country|traditional country|classic country|outlaw country|country western|bluegrass');
include('rock','country rock|alternative country rock|alternative rock|alternative pop rock|alternativerock|alternrock|alt rock|hard rock|melodic hard rock|classic rock|prog rock|progressive rock|progressive hard rock|punk rock|rock punk|rock alternative|rock pop|pop rock|yacht rock|gothic rock|goth rock|indie rock|glam rock|folk rock|british folk rock|indie folk rock|alternative folk rock|stoner rock|psychedelic rock|grunge|post grunge|blues rock|rock roll|rock n roll|art rock|noise rock|garage rock|space rock|post rock|soft rock|softrock|latin rock|krautrock|kraut rock|experimental rock|southern rock|acid rock|arena rock|funk rock|jazz rock|symphonic rock|instrumental rock|rap rock|reggae rock|raga rock|general rock|british trad rock|progressive jazz rock');
include('alternative','alternative country|alt country|alternative country rock|alternative rock|alt rock|alternativerock|alternrock|alternative metal|alternativemetal|alt metal|alternative metall|alternative pop|alternative punk|alternative folk rock|alternative pop rock|alternative hip hop|alternatif et indé|grunge');
include('metal','heavy metal|progressive metal|thrash metal|trash metall|trash metal|nu metal|nu metall|alternative metal|alternative metall|alt metal|alternativemetal|industrial metal|industrialmetal|heavy metall|death metal|death metall|symphonic metal|funk metal|funk metall|glam metal|power metal|melodic power metal|instrumental metal|gothic metal|neoclassical metal|doom metal|groove metal|black metal|speed metal|metalcore');
include('pop','country pop|pop country|pop rock|rock pop|indie pop|alternative pop|alternative pop rock|brit pop|britpop|jpop|j pop|kpop|k pop|baroque pop|general pop|dream pop|traditional pop|art pop|international pop|synth pop|synthpop|arabic pop|electro synth pop|pop folk|dance pop|pop punk');
include('indie','indie country|indie pop|indie rock|indie folk|indie folk rock|alternatif et indé');
include('punk','pop punk|punk rock|rock punk|folk punk|hardcore punk|alternative punk|art punk|death punk');
include('folk','folk punk|folk rock|pop folk|indie folk|indie folk rock|british folk|british folk rock|alternative folk rock|contemporary folk');
include('blues','blues rock|electric blues|acoustic blues|delta blues');
include('jazz','jazz rock|jazz+funk|jazz funk|acid jazz|contemporary jazz|smooth jazz|progressive jazz rock');
include('funk','jazz+funk|jazz funk|funk rock|funk metal|funk metall');
include('classical','classique');
include('latin','latin rock|amérique latine|latin pop');
include('electronic','électronique|electro|electronica|electro synth pop|acid house|drum and bass|drum n bass|drum bass|house|techno|trance|breakbeat|dubstep|edm|synth pop|synthpop|downtempo|trip hop|hip hop electronic');
include('soul','neo soul|soul and rnb');
include('rnb','r n b|soul and rnb|rhythm and blues|contemporary rnb');
include('hip hop','rap|rap hip hop|rap & hip hop|gangsta rap|hardcore rap|old school rap|east coast hip hop|west coast hip hop|urban hip hop|alternative hip hop|hip hop electronic|rap rock');
include('rap','rap hip hop|rap & hip hop|gangsta rap|hardcore rap|old school rap|rap rock');

const placeholders=new Set(['other','unknown','<unknown>','unknown genre','none','unclassified','n a','music','musik']);
export function genreKeys(raw:string):Set<string>{
  const tags=raw.normalize('NFKC').split(/[,;/]+/u).map(tag=>tag.replace(/\br\s*&\s*b\b/gi,'rnb'));
  const keys=normalizedGenres({genres:tags});
  if(keys.has('country') && keys.has('western'))keys.delete('western');
  for(const key of keys){
    if(key==='hiphop'){ keys.delete(key);keys.add('hip hop'); }
    if(key==='r b'){ keys.delete(key);keys.add('rnb'); }
    if(placeholders.has(key)||/\p{Cc}/u.test(key)||!/[\p{L}]/u.test(key)||Buffer.byteLength(key)>64)keys.delete(key);
    for(const parent of parents.get(key)??[])keys.add(parent);
  }
  return keys;
}

export type GenreTrack={
  id:string; hash:string|null; artist:string|null; album:string|null; title:string;
  genre:unknown; duration:number|null;
};
// Private offline evidence, keyed by immutable content, with no paths, user
// data, fingerprints, or provider credentials in the serving process.
export type GenreHints={
  matches?:Record<string,string[]>;
  artists?:Record<string,string>;
  titles?:Record<string,string>;
  reviewed?:Record<string,string[]>;
};
export type Reason='audio'|'same song'|'album'|'artist'|'reviewed';
export type Addition={reason:Reason; genres:string[]};
const normalize=(s:string|null|undefined)=>(s??'').normalize('NFKC').trim().toLowerCase()
  .replace(/[‘’]/gu,"'").replace(/\s+/gu,' ');
const anonymous=/^(?:unknown(?: artist| album)?|various(?: artists)?|va|v a|v\/a|soundtrack|untitled(?: audio)?|track[ ._-]*\d+|<unknown>|n\/a|compilation|multiple artists|artist|album|intro|outro|interlude)$/u;
function identity(value:string|null|undefined){
  const key=normalize(value);
  return key && !anonymous.test(key)?key:'';
}
export function fileGenres(genre:unknown){
  const all=new Set<string>();
  if(Array.isArray(genre))for(const raw of genre){
    if(typeof raw==='string'&&raw.length<=256)for(const tag of genreKeys(raw))all.add(tag);
  }
  return all;
}

type Evidence={id:string;duration:number|null;tags:Set<string>};
type Votes=Map<string,Set<string>>;
function vote(groups:Map<string,Votes>,group:string,title:string,tags:Set<string>){
  let songs=groups.get(group);
  if(!songs)groups.set(group,songs=new Map());
  let votes=songs.get(title);
  if(!votes)songs.set(title,votes=new Set());
  for(const tag of tags)votes.add(tag);
}
function consensus(groups:Map<string,Votes>,minimum:number,threshold:number){
  const result=new Map<string,string[]>();
  for(const [group,songs] of groups){
    if(songs.size<minimum)continue;
    const counts=new Map<string,number>();
    for(const votes of songs.values())for(const tag of votes)counts.set(tag,(counts.get(tag)??0)+1);
    const winners=[...counts].filter(([,count])=>count>=minimum && count>=threshold*songs.size)
      .sort(([a,x],[b,y])=>y-x||a.localeCompare(b)).slice(0,6).map(([tag])=>tag);
    if(winners.length)result.set(group,winners);
  }
  return result;
}
const ignoreForInference=new Set(['kids','bootleg','soundtrack','christmas','holiday','remixes','explicit','live','instrumental','vocal','karaoke','misc','miscellaneous','general','international','games','films','oldies','retro','spoken word','comedy']);
const combine=(a:string,b:string)=>a+'\0'+b;
export function inferGenreTags(rows:GenreTrack[],hints:GenreHints={}){
  const artists=new Map<string,Votes>(),albums=new Map<string,Votes>();
  const songs=new Map<string,Evidence[]>(),files=new Map<string,Evidence>();
  const tagged=new Map<string,Set<string>>();
  const releases=new Map<string,Set<string>>();
  // Only first-hand evidence can cast a vote. Reissues count as one title.
  for(const row of rows){
    const artist=identity(row.artist),album=identity(row.album),title=identity(row.title);
    const tags=fileGenres(row.genre);
    if(tags.size)tagged.set(row.id,tags);
    const useful=new Set([...tags].filter(t=>!ignoreForInference.has(t)));
    if(!useful.size)continue;
    const evidence={id:row.id,duration:row.duration,tags:useful};
    if(row.hash)files.set(row.hash,evidence);
    if(!artist||!title)continue;
    if(!releases.has(artist))releases.set(artist,new Set());
    if(album)releases.get(artist)!.add(album);
    const key=combine(artist,title);
    const copies=songs.get(key)??[];
    copies.push(evidence);
    songs.set(key,copies);
    vote(artists,artist,title,useful);
    if(album)vote(albums,combine(artist,album),title,useful);
  }
  const byAlbum=consensus(albums,3,0.75),byArtist=consensus(artists,5,0.7);
  // For small catalogs require unanimity across independent releases.
  // For large catalogs require a clear majority across at least 50 titles.
  for(const [key,value] of consensus(artists,3,1)){
    if(!byArtist.has(key)&&releases.get(key)!.size>=2)byArtist.set(key,value);
  }
  for(const [key,value] of consensus(artists,50,0.60)){
    if(!byArtist.has(key)&&releases.get(key)!.size>=3)byArtist.set(key,value);
  }
  const additions=new Map<string,Addition[]>();
  for(const row of rows){
    const existing=tagged.get(row.id)??new Set<string>();
    const assigned=new Set(existing);
    const reasons:Addition[]=[];
    const add=(reason:Reason,tags:Iterable<string>)=>{
      const genres=[];
      for(const tag of tags)if(!assigned.has(tag)&&genres.length<12){assigned.add(tag);genres.push(tag);}
      if(genres.length)reasons.push({reason,genres});
    };
    const hint=row.hash && identity(hints.artists?.[row.hash]);
    const artist=identity(row.artist)||(hint&&releases.has(hint)?hint:'');
    const title=identity(row.title),album=identity(row.album);
    if(row.hash){
      add('reviewed',fileGenres(hints.reviewed?.[row.hash]));
      const matches=(hints.matches?.[row.hash]??[]).flatMap(hash=>[...(files.get(hash)?.tags??[])]);
      add('audio',matches);
    }
    if(artist&&title&&row.duration!=null&&row.duration>=30){
      const copies=songs.get(combine(artist,title))??[];
      add('same song',copies.filter(copy=>copy.id!==row.id&&copy.duration!==null&&
        Math.abs(copy.duration-row.duration!)<=3).flatMap(copy=>[...copy.tags]));
    }
    // A consistent album or artist can fill a gap. Never spread an artist's
    // usual style onto a track that already has specific musical evidence.
    if(artist&&!assigned.size){
      if(album)add('album',byAlbum.get(combine(artist,album))??[]);
      if(!assigned.size)add('artist',byArtist.get(artist)??[]);
    }
    if(reasons.length)additions.set(row.id,reasons);
  }
  return additions;
}
