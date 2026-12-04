import {publicUrlReference} from './public-url-policy.js';
/** WHATWG normalizes host casing/default ports; fragments never identify a feed. */
export function canonicalFeedUrl(input:string):string {const url=publicUrlReference(input);url.hash='';return url.href;}
