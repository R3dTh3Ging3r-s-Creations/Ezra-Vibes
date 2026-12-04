import { useEffect, useRef, useState } from 'react';
import type { BrowseOptions, Page } from './music-api';

export function useDebouncedSearch(value: string) {
  const [search, setSearch] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setSearch(value), 300); return () => clearTimeout(timer); }, [value]);
  return search;
}
export function useCatalogPage<T extends { id: string }>(fetchPage: (options: BrowseOptions) => Promise<Page<T>>, options: BrowseOptions, enabled = true, catalogRevision = 0) {
  const [items, setItems] = useState<T[]>([]), [nextCursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false), [error, setError] = useState(''), [revision, setRevision] = useState(0);
  const generation = useRef(0), controller = useRef<AbortController | null>(null);
  const identity = JSON.stringify([options.search, options.artistId, options.albumId, options.profileId, options.albumGridCovers, enabled, revision]);
  const lastIdentity = useRef<string | undefined>(undefined);
  type RequestIntent = { cursor?: string; reset: boolean; preserveCount?: number };
  const failedRequest = useRef<RequestIntent | null>(null);
  async function request(intent: RequestIntent) {
    const {cursor, reset, preserveCount = 0} = intent;
    const version = ++generation.current;
    controller.current?.abort(); const abort = new AbortController(); controller.current = abort;
    failedRequest.current = null; setLoading(true); setError('');
    try {
      let page = await fetchPage({ ...options, cursor, signal: abort.signal });
      const refreshed=new Map(page.items.map(item=>[item.id,item]));
      // Replay a small expanded view against the new catalog instead of reusing
      // invalid cursors or leaving a deleted row in an already loaded page.
      const visited=new Set<string>();
      for(let count=1;count<3&&refreshed.size<preserveCount&&page.nextCursor;count++){
        const next=page.nextCursor;
        if(version!==generation.current)return;
        if(visited.has(next))break;
        visited.add(next);
        page=await fetchPage({...options,cursor:next,signal:abort.signal});
        for(const item of page.items)refreshed.set(item.id,item);
      }
      if (version !== generation.current) return;
      setItems(current => reset ? [...refreshed.values()] : [...new Map([...current,...page.items].map(item => [item.id, item])).values()]);
      setCursor(page.nextCursor);
    } catch (cause) { if (version === generation.current && !abort.signal.aborted) { failedRequest.current = intent; setError((cause as Error).message); } }
    finally { if (version === generation.current) setLoading(false); }
  }
  useEffect(() => {
    // A committed scan can invalidate page cursors. Keep the visible rows
    // until a replacement first page arrives; a new filter still clears them.
    const sameView=lastIdentity.current===identity;
    if(!sameView)setItems([]);
    lastIdentity.current=identity;failedRequest.current=null;setCursor(null);setError('');
    if (enabled) void request({reset:true,preserveCount:sameView?items.length:0}); else setLoading(false);
    return () => { ++generation.current; controller.current?.abort(); };
    // identity includes every server-side filter; fetch functions are module constants.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity,catalogRevision]);
  return { items, nextCursor, loading, error, more: () => { if (!loading && nextCursor) void request({cursor:nextCursor,reset:false}); }, retry: () => { if (failedRequest.current) void request(failedRequest.current); }, refresh: () => setRevision(value => value + 1) };
}
