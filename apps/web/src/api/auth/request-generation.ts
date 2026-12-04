// Monotonic for the lifetime of this browser module, including provider remounts.
let generation=0;
export function advanceMemberRequestGeneration():number{return ++generation;}
export function captureMemberRequestGeneration():number{return generation;}
