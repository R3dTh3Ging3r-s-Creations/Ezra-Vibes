import type {Session} from '../api/auth/session';

type MetadataSession=Pick<Session,'role'|'administration'|'musicTitleEditorVersion'|'audiobookFieldEditorVersion'>;

/** Managed deployments need an advertised editor before offering its actions.
 * Owner/dev deployments retain their supported legacy metadata editor. */
export function canEditSharedMetadata({session,kind,managedDeployment}:{
 session:MetadataSession|null|undefined;
 kind:'music'|'audiobook';
 managedDeployment:boolean;
}):boolean{
 if(session?.role!=='admin')return false;
 const version=kind==='music'?session.musicTitleEditorVersion:session.audiobookFieldEditorVersion;
 return version===1||!(managedDeployment||session.administration==='managed-library-read-only');
}
