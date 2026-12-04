import {readSparseArtistHostWindow} from './station-sparse-artist-host.js';

if(process.argv.length!==2)process.exitCode=2;
else process.stdout.write(JSON.stringify(await readSparseArtistHostWindow())+'\n');
