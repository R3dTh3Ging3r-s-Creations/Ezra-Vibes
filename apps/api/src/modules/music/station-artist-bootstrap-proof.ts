import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {QualifiedArtistForwardBootstrap} from './station-artist-runtime.js';

type Target={
 readonly databaseName:string;
 readonly runtimeRole:string;
 readonly helperOwner:string;
 readonly schemaOwner:string;
 readonly serverVersion:number;
 readonly bodySha256:string;
 readonly stockTempKiB:number;
 readonly stockWorkMemKiB:number;
 readonly stockStatementMs:number;
};
type CatalogProof={
 database:string;acting:string;login:string;version:number;
 temp:number;mem:number;timeout:number;body:string;owner:string;schema_owner:string;
 exact_shape:boolean;restricted_owner:boolean;effective_access:boolean;exact_acl:boolean;
};
const capability='artist-forward-budget-v1' as const;
const helperSignature='ezra_station_budget.narrow_artist_temp()';
const identitySql=`SELECT current_database() AS database,current_user AS acting,session_user AS login,
 current_setting('server_version_num')::int AS version,
 (SELECT setting::int FROM pg_settings WHERE name='temp_file_limit') AS temp,
 (SELECT setting::int FROM pg_settings WHERE name='work_mem') AS mem,
 (SELECT setting::int FROM pg_settings WHERE name='statement_timeout') AS timeout,
 p.prosrc AS body,r.rolname AS owner,pg_get_userbyid(n.nspowner) AS schema_owner,
 (p.prosecdef AND p.pronargs=0 AND p.prokind='f' AND p.prorettype='void'::regtype
  AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp'] AND l.lanname='plpgsql') AS exact_shape,
 (NOT r.rolcanlogin AND NOT r.rolinherit AND NOT r.rolsuper AND NOT r.rolcreaterole
  AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls
  AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)) AS restricted_owner,
 (has_function_privilege(current_user,p.oid,'EXECUTE') AND has_schema_privilege(current_user,n.oid,'USAGE')
  AND NOT has_schema_privilege(current_user,n.oid,'CREATE')
  AND NOT has_parameter_privilege(current_user,'temp_file_limit','SET')
  AND NOT has_parameter_privilege(current_user,'temp_file_limit','ALTER SYSTEM')
  AND has_parameter_privilege(r.oid,'temp_file_limit','SET')
  AND NOT has_parameter_privilege(r.oid,'temp_file_limit','ALTER SYSTEM')) AS effective_access,
 (p.proacl IS NOT NULL AND n.nspacl IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
    WHERE a.grantee NOT IN (r.oid, current_user::regrole) OR a.privilege_type<>'EXECUTE' OR a.is_grantable)
  AND NOT EXISTS (SELECT 1 FROM aclexplode(n.nspacl) a
    WHERE a.grantee<>n.nspowner AND
      (a.grantee<>current_user::regrole OR a.privilege_type<>'USAGE' OR a.is_grantable))
  AND (SELECT count(*) FROM pg_proc f WHERE f.pronamespace=n.oid)=1) AS exact_acl
 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_namespace n ON n.oid=p.pronamespace
 JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=to_regprocedure($1)`;
const settingsSql=`SELECT name,setting::int AS value FROM pg_settings
 WHERE name IN ('temp_file_limit','work_mem','statement_timeout')`;

/** Dormant. A controlled caller must select the intended authenticated pool and pin;
 * this verifies one actual lease and never creates a role, helper, pool or route. */
export async function attestArtistForwardBootstrap(database:Pool,target:Target):Promise<QualifiedArtistForwardBootstrap|undefined>{
 if(!/^[a-f0-9]{64}$/.test(target.bodySha256)||!Number.isSafeInteger(target.serverVersion)||
    !Number.isSafeInteger(target.stockTempKiB)||target.stockTempKiB< -1||
    !Number.isSafeInteger(target.stockWorkMemKiB)||target.stockWorkMemKiB<64||target.stockWorkMemKiB>4096||
    !Number.isSafeInteger(target.stockStatementMs)||target.stockStatementMs<1||
    !target.databaseName||!target.runtimeRole||!target.helperOwner||!target.schemaOwner)return undefined;
 try{
  const client=await database.connect();
  try{
   await client.query('BEGIN READ ONLY');
   const {rows:[proof]}=await client.query<CatalogProof>(identitySql,[helperSignature]);
   if(!proof||proof.database!==target.databaseName||proof.acting!==target.runtimeRole||proof.login!==target.runtimeRole||
      proof.version!==target.serverVersion||proof.owner!==target.helperOwner||proof.schema_owner!==target.schemaOwner||
      proof.temp!==target.stockTempKiB||proof.mem!==target.stockWorkMemKiB||proof.timeout!==target.stockStatementMs||
      !proof.exact_shape||!proof.restricted_owner||!proof.effective_access||!proof.exact_acl||
      createHash('sha256').update(proof.body).digest('hex')!==target.bodySha256)return undefined;
   await client.query('SAVEPOINT artist_bootstrap_budget_probe');
   await client.query('SELECT ezra_station_budget.narrow_artist_temp()');
   const settings=async()=>new Map((await client.query<{name:string;value:number}>(settingsSql)).rows.map(row=>[row.name,row.value]));
   const scoped=await settings();
   if(scoped.get('temp_file_limit')!==(proof.temp===-1?256:Math.min(proof.temp,256))||scoped.get('work_mem')!==proof.mem||
      scoped.get('statement_timeout')!==proof.timeout)return undefined;
   await client.query('ROLLBACK TO SAVEPOINT artist_bootstrap_budget_probe');
   const restored=await settings();
   if(restored.get('temp_file_limit')!==proof.temp||restored.get('work_mem')!==proof.mem||
      restored.get('statement_timeout')!==proof.timeout)return undefined;
   return {database,capability};
  }finally{
   try{await client.query('ROLLBACK');}
   finally{client.release(true);}
  }
 }catch{return undefined;}
}
