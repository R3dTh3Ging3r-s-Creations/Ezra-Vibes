export function transportInterrupted(error: unknown) {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
}

/** Retry only operations whose callers explicitly allow re-reading the same state. */
export async function retryTransport<T>(read: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (attempt === 2 || signal?.aborted || !transportInterrupted(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 200 : 600));
    }
  }
}
