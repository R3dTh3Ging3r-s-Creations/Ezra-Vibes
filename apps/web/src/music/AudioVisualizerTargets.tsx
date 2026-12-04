import {createContext,useCallback,useContext,useMemo,useState,type ReactNode} from 'react';

type QueueTarget = {element:HTMLDivElement;stationId:string};
type Targets = {queue:QueueTarget|null;setQueue:(value:QueueTarget|null)=>void};
const Context = createContext<Targets|null>(null);

export function AudioVisualizerTargets({children}:{children:ReactNode}) {
 const [queue,setQueue]=useState<QueueTarget|null>(null);
 const targets=useMemo(()=>({queue,setQueue}),[queue]);
 return <Context.Provider value={targets}>{children}</Context.Provider>;
}

export function useQueueVisualizerTarget() {
 return useContext(Context)?.queue??null;
}

export function QueueVisualizerSlot({stationId}:{stationId:string}) {
 const register=useContext(Context)?.setQueue;
 const ref=useCallback((element:HTMLDivElement|null)=>register?.(element?{element,stationId}:null),[register,stationId]);
 return <div ref={ref} />;
}
