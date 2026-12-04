import type {Session} from '../api/auth/session';
/** Dedicated Vibes builds stay safe if their API is rolled back. Owner/dev defaults stay legacy. */
export function managedAdminMode(session:Session|null|undefined){
 return import.meta.env.VITE_ADMIN_MODE==='managed-read-only'||session?.administration==='managed-library-read-only';
}
