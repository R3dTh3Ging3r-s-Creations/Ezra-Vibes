import type {Pool,PoolClient} from 'pg';

export async function inOversizedReviewTransaction<T>(database:Pool,mode:'preview'|'mutate',work:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await database.connect();
 const held:string[]=[];
 const keys=mode==='mutate'?['library-media-admission','library-reconciliation']:['library-reconciliation'];
 let tx=false,discard:Error|undefined;
 const onConnectionError=(error:Error)=>{discard??=error;};
 client.on('error',onConnectionError);
 try{
  // Legacy upload shares media-admission, while review apply shares
  // reconciliation. Take both for mutation, in scanner order, before the
  // snapshot can observe a stale head or upload reservation.
  for(const key of keys){
   const ok=(await client.query<{ok:boolean}>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok',[key])).rows[0]?.ok;
   if(ok!==true)throw new Error('Oversized review busy');
   held.push(key);
  }
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ'); tx=true;
  const result=await work(client);
  await client.query('COMMIT');tx=false;
  return result;
 }catch(error){
  if(tx&&!discard)try{await client.query('ROLLBACK');}catch(cause){discard=cause instanceof Error?cause:new Error('Rollback failed');}
  throw error;
 }finally{
  if(!discard)try{
   for(const key of held.reverse()){
    const ok=(await client.query<{ok:boolean}>('SELECT pg_advisory_unlock(hashtext($1)) AS ok',[key])).rows[0]?.ok;
    if(ok!==true)throw new Error('Oversized review unlock failed');
   }
  }catch(cause){discard=cause instanceof Error?cause:new Error('Unlock failed');}
  client.release(discard);
  client.off('error',onConnectionError);
 }
}
