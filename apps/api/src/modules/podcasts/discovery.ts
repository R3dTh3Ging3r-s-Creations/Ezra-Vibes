export interface RankedShow {id:string;title:string;followed:boolean;categories?:string[]}
export function rankShows<T extends RankedShow>(shows:T[],recentCategories:string[]){
 const recent=new Set(recentCategories.map(c=>c.toLowerCase()));
 return shows.map(show=>({...show,rank:(show.followed?4:0)+Math.min(4,[...new Set((show.categories??[]).map(c=>c.toLowerCase()))].filter(c=>recent.has(c)).length)})).sort((a,b)=>b.rank-a.rank||a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
}
