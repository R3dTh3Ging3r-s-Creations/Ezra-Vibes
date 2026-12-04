import {PodcastRepository} from './podcast-repository.js';
/** Caller must require administrator authorization before invoking this mutation. */
export const setPodcastSource=(repository:PodcastRepository,actor:string,id:string,enabled:boolean)=>repository.setSource(actor,id,enabled);
