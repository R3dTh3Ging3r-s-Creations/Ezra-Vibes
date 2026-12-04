/** Canonical bookland ISBN-13, including decimal check digit. Source must
 * separately attest audiobook scope; a valid checksum cannot establish it. */
export function isCanonicalIsbn13(value:string):boolean{
  if(value.length!==13||!/^97[89][0-9]{10}$/.test(value))return false;
  let total=0;
  for(let i=0;i<13;i++)total+=Number(value[i])*(i%2?3:1);
  return total%10===0;
}
