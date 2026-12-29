import './sleeve.css';

const palettes = [
  ['#143d46','#23726f','#f47751','#ffe0a3'],
  ['#312944','#74547d','#e97d79','#fbdba2'],
  ['#173b52','#296891','#f2a642','#fff1be'],
  ['#34361e','#7c882f','#f8944d','#ffefa0'],
  ['#642838','#b04044','#ff9562','#fcdcb8'],
  ['#122d3e','#12637b','#32b3ad','#e9f6cb'],
  ['#24234e','#374b94','#bda1f5','#ffb8a5'],
  ['#26392e','#368069','#f3bf6a','#ffebc4'],
] as const;

// Local print designs for missing art. Stable per release, with no substitute
// photos, guessed artist identities or text baked into the graphic.
export function Sleeve({seed,label,variant}:{seed:string;label?:string;variant?:number}) {
  let hash=2166136261;
  for (const char of seed) hash=Math.imul(hash^char.charCodeAt(0),16777619)>>>0;
  const [ink,mid,hot,light]=palettes[(variant??hash)%palettes.length]!;
  const motif=variant===undefined ? (hash>>>8)%4 : variant%4;
  const x=35+hash%30;
  return <svg className="record-print" viewBox="0 0 100 100" focusable="false" aria-hidden={label?undefined:true}
    role={label?'img':undefined} aria-label={label}>
    <rect width="100" height="100" fill={ink}/>
    {motif===0 && <>
      <circle cx={x} cy="39" r="29" fill={hot}/>
      <circle cx={x} cy="39" r="23" fill={light}/>
      <path d="M0 61 24 30 45 59 77 23 100 49V100H0" fill={mid}/>
      <path d="m0 45 19 14 14-9 20 19 31-21 16 9v43H0" fill={ink}/>
      {[0,1,2,3,4].map(n=><path key={n} d={`M${x-22+n*3} ${72+n*4}h${42-n*6}`} stroke={n>2?hot:light} strokeWidth="2"/>)}
    </>}
    {motif===1 && <>
      <path d="M-6 20 108 81" stroke={mid} strokeWidth="52"/>
      {Array.from({length:8},(_,i)=><circle key={i} cx={x} cy="50" r={55-i*5}
        stroke={i<3?hot:light} strokeWidth={i%2?1:3} fill="none"/>)}
      <circle cx={x} cy="50" r="15" fill={hot}/><circle cx={x} cy="50" r="4" fill={ink}/>
    </>}
    {motif===2 && <>
      <circle cx={x} cy="58" r="39" fill={mid}/>
      <circle cx={x+9} cy="27" r="14" fill={light}/>
      {Array.from({length:11},(_,i)=><path key={i} transform={`translate(0 ${i*5})`}
        d="M-10 36Q15 11 45 41T112 28V90H-10Z" fill={ink} stroke={i<6?hot:light} strokeWidth="2"/>)}
    </>}
    {motif===3 && <>
      <path d="M0 0H70L43 100H0Z" fill={mid}/>
      {Array.from({length:8},(_,i)=><rect key={i} x={5+i*12} y={12+(i*23+hash)%34} width="7"
        height={48-(i*7)%21} rx="3.5" fill={i%3===0?light:hot}/>)}
      <path d="M0 87H100M0 92H100" stroke={light} strokeWidth="1.5"/>
    </>}
  </svg>;
}
