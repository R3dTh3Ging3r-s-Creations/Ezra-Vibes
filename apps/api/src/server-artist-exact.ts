import {startRuntimeServer} from './runtime-server.js';

// An operator selects this distinct executable and supplies the protected target
// path/hash. No request or environment setting can select the Artist bootstrap.
try{
 if(process.argv.length!==4||typeof process.argv[2]!=='string'||typeof process.argv[3]!=='string'||
    !/^[a-f0-9]{64}$/.test(process.argv[3]))throw Error('Artist startup arguments unavailable');
 await startRuntimeServer({kind:'artist-exact',dependency:{targetPath:process.argv[2],expectedSha256:process.argv[3]}});
}catch{
 process.stderr.write('API failed to start\n');process.exitCode=1;
}
