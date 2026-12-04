/** An absolute deadline lets every stage share one cumulative refresh budget. */
export interface RefreshOptions { deadline?: number; signal?: AbortSignal }
export function checkRefresh(options: RefreshOptions): void {
  if(options.deadline!==undefined && !Number.isFinite(options.deadline)) throw new Error('Invalid feed deadline');
  if(options.signal?.aborted) throw new Error('Feed refresh cancelled');
  if(options.deadline!==undefined && Date.now()>=options.deadline) throw new Error('Feed deadline exceeded');
}
export async function withinRefresh<T>(options:RefreshOptions,operation:(signal:AbortSignal)=>Promise<T>):Promise<T>{
  checkRefresh(options);
  const controller=new AbortController();const end=Math.min(options.deadline??Infinity,Date.now()+10_000);
  let timer:ReturnType<typeof setTimeout>|undefined;
  let cancel:()=>void=()=>{};
  const interrupted=new Promise<never>((_,reject)=>{
    cancel=()=>{controller.abort();reject(new Error('Feed refresh cancelled'));};
    options.signal?.addEventListener('abort',cancel,{once:true});
    timer=setTimeout(()=>{controller.abort();reject(new Error('Feed deadline exceeded'));},Math.max(0,end-Date.now()));
  });
  try{return await Promise.race([operation(controller.signal),interrupted]);}
  finally{if(timer)clearTimeout(timer);options.signal?.removeEventListener('abort',cancel);controller.abort();}
}
