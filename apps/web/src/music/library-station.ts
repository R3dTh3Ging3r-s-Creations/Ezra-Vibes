import type { FilterStationSeed, StationFilter } from './music-api';

const labels: Record<string,string> = { rnb:'R&B', 'hip hop':'Hip-Hop', 'jpop':'J-Pop', edm:'EDM', 'synthpop':'Synthpop' };
export function genreLabel(key:string) {
  return Object.hasOwn(labels,key) ? labels[key]! : key.replace(/(^|\s)\p{L}/gu,c=>c.toUpperCase());
}

export function libraryStationName(filter:StationFilter) {
  const decade=filter.decades[0];
  const era=decade && decade>=1950 && decade<=1990 ? (decade-1900)+'s' : decade ? decade+'s' : '';
  return [era,filter.genres[0] && genreLabel(filter.genres[0])].filter(Boolean).join(' ');
}

export function librarySeed(genre:string,decade:number):FilterStationSeed {
  return {kind:'filter',version:1,preset:{id:'library-tags',version:1},
    filter:{genres:genre?[genre]:[],decades:decade?[decade]:[]}};
}
