// Deliberately opt-in at build time while the podcast backend is deferred.
export const podcastsEnabled = import.meta.env.VITE_ENABLE_PODCASTS === 'true';
