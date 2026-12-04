export interface Readiness {
  status: 'ready' | 'not_ready';
  dependencies: { database: boolean };
}

export async function getReadiness(signal?: AbortSignal): Promise<Readiness> {
  const response = await fetch('/health/ready', { signal, cache: 'no-store' });
  if (!response.ok && response.status !== 503) throw new Error('Health request failed');
  return response.json() as Promise<Readiness>;
}
