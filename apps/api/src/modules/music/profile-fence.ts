import type {FastifyReply,FastifyRequest} from 'fastify';

/** Optional contract prototype: compare only with the already authenticated
 * principal. Never use an expected-profile header as an identity source. */
export function requireExpectedMusicProfile(request:FastifyRequest,reply:FastifyReply,profileId:string):boolean {
 const expected=request.headers['x-expected-profile-id'];
 if(typeof expected!=='string'){void reply.code(409).send({error:'Ezra Audio was updated. Refresh this page, then try again.',code:'UPGRADE_REQUIRED'});return false;}
 if(expected.toLowerCase()!==profileId.toLowerCase()){void reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});return false;}
 return true;
}
