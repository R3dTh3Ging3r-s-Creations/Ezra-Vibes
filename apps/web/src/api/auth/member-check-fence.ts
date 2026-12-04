/** A verification result is current only for the route and generation that
 * initiated it; navigation may render before the next effect increments it. */
export function mayApplyMemberCheck(expected:{generation:number;path:string},current:{generation:number;path:string},aborted:boolean):boolean {
 return !aborted&&expected.generation===current.generation&&expected.path===current.path;
}
