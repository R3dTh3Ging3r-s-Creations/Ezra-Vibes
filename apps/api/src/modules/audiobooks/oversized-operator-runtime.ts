import pg,{type Pool} from 'pg';
import {readGroupingPublisherDatabase} from '../library/grouping-publisher-manifest.js';
import {authenticationFromEnvironment} from '../../plugins/authentication-config.js';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {libraryRootsFromEnvironment} from '../library/library-config.js';
import {readVerifiedConversionSecret} from '../media/verified-conversion-secrets.js';
import type {OversizedReviewOperatorOptions} from './oversized-review-draft-routes.js';

export function oversizedOperatorConfigured(environment:NodeJS.ProcessEnv):boolean {
 return environment.MEDIA_OVERSIZED_GROUPING_OPERATOR_ROOT!==undefined||
  environment.MEDIA_OVERSIZED_GROUPING_TICKET_FILE!==undefined||
  environment.MEDIA_OVERSIZED_GROUPING_DATABASE_FILE!==undefined||
  environment.MEDIA_OVERSIZED_GROUPING_DATABASE_ROLE!==undefined;
}

/** Optional operator-only entry for an already sealed, approved audiobook root.
 * The publisher and schema migration are intentionally not selected here. */
export async function openOversizedOperatorRuntime(mainDatabase:Pool,environment:NodeJS.ProcessEnv):Promise<{options:OversizedReviewOperatorOptions;close:()=>Promise<void>}|undefined>{
 if(!oversizedOperatorConfigured(environment))return undefined;
 const root=environment.MEDIA_OVERSIZED_GROUPING_OPERATOR_ROOT;
 const ticketFile=environment.MEDIA_OVERSIZED_GROUPING_TICKET_FILE;
 const authentication=authenticationFromEnvironment(mainDatabase,environment);
 const credential=environment.MEDIA_OVERSIZED_GROUPING_DATABASE_FILE;
 const role=environment.MEDIA_OVERSIZED_GROUPING_DATABASE_ROLE;
 if(!root||!ticketFile||!credential||!role||!/^[a-z][a-z0-9_]{0,62}$/.test(role)||!environment.DATABASE_URL||environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!authentication||
    !libraryRootsFromEnvironment(environment)?.some(item=>item.id===root&&item.kind==='audiobook'))
  throw Error('Invalid oversized grouping operator configuration');
 const secretUrl=await readGroupingPublisherDatabase(credential,role).catch(()=>{throw Error('Invalid oversized grouping database secret');});
 const target=new URL(secretUrl),main=new URL(environment.DATABASE_URL);
 if(!['postgres:','postgresql:'].includes(main.protocol)||target.hostname!==main.hostname||
    target.port!==(main.port||'5432')||target.pathname!==main.pathname||decodeURIComponent(main.username)===role)
  throw Error('Invalid oversized grouping database target');
 const database=new pg.Pool({connectionString:secretUrl,max:2,connectionTimeoutMillis:2000,query_timeout:2000,statement_timeout:2000,idleTimeoutMillis:30000});
 database.on('error',()=>{});
 try{
 const principal=await database.query<{restricted:boolean}>(`SELECT current_user=$1 AND session_user=$1
  AND EXISTS (SELECT FROM pg_roles WHERE rolname=current_user AND rolcanlogin AND NOT
   (rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user) OR roleid=(SELECT oid FROM pg_roles WHERE rolname=current_user))
  AND NOT has_schema_privilege(current_user,'audiobook_seal','CREATE')
  AND audiobook_seal.actor_matches($1,$2,'operator') AND audiobook_seal.current_actor_root()=$2
  AND NOT has_any_column_privilege(current_user,'audiobook_seal.actor_root_scope','SELECT,INSERT,UPDATE,REFERENCES') AS restricted`,[role,root]);
 if(principal.rows[0]?.restricted!==true)throw Error('Oversized grouping database identity unavailable');
 // Stock migration pre-start verifies the exact immutable ledger. This
 // preflight is limited to the runtime's new-schema privileges, not ledger access.
 const checks=await database.query<{readable:boolean;writable:boolean;bounded:boolean}>(`
  SELECT has_schema_privilege(current_user,'audiobook_seal','USAGE') AND
         bool_and(has_table_privilege(current_user,rel,'SELECT')) AS readable,
         bool_and(has_table_privilege(current_user,rel,'INSERT'))
          FILTER (WHERE rel IN ('audiobook_seal.confirmation','audiobook_seal.confirmed_source')) AS writable,
         NOT bool_or(has_table_privilege(current_user,rel,'UPDATE, DELETE, TRUNCATE, TRIGGER') OR
           (rel NOT IN ('audiobook_seal.confirmation','audiobook_seal.confirmed_source')
            AND has_table_privilege(current_user,rel,'INSERT'))) AS bounded
  FROM unnest(ARRAY['audiobook_seal.root_head','audiobook_seal.manifest','audiobook_seal.member',
                    'audiobook_seal.child','audiobook_seal.child_member','audiobook_seal.confirmation',
                    'audiobook_seal.confirmed_source','audiobook_seal.continuation']) AS rel`).catch(()=>{throw Error('Oversized grouping operator schema unavailable');});
 const closure=await database.query<{ok:boolean}>(`SELECT has_column_privilege(current_user,'audiobook_group_reviews','resolved_at','UPDATE')
  AND has_column_privilege(current_user,'audiobook_review_resolutions','review_id','INSERT')
  AND has_column_privilege(current_user,'audiobook_review_resolutions','scope_hash','INSERT') AS ok`);
 if(closure.rows[0]?.ok!==true)throw Error('Oversized grouping operator closure unavailable');
 if(checks.rows[0]?.readable!==true||checks.rows[0]?.writable!==true||checks.rows[0]?.bounded!==true)
  throw Error('Oversized grouping operator scope unavailable');
 const ticketSecret=await readVerifiedConversionSecret(ticketFile).catch(()=>{throw Error('Invalid oversized grouping signer');});
 return {close:async()=>{ticketSecret.fill(0);await database.end();}, options:{database,roots:new Set([root]),ticketSecret,async requireFreshGrant(request,principal){
  const verified=await authentication.identityVerifier.verify(request).catch(()=>new AuthError());
  if(verified instanceof AuthError||verified.issuer!==principal.issuer||verified.subject!==principal.subject||
     !await authentication.repository.hasCurrentGrant(verified))throw new AppGrantDenied();
 }}};
 }catch{await database.end().catch(()=>{});throw Error('Oversized grouping operator admission failed');}
}
