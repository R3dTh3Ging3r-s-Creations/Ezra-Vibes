import { cp } from 'node:fs/promises';

// Resolve from this file so package-manager working directory does not matter.
await cp(new URL('../src/db/migrations/', import.meta.url), new URL('../dist/db/migrations/', import.meta.url), { recursive: true });
await cp(new URL('../src/modules/library/metadata-worker.mjs', import.meta.url), new URL('../dist/modules/library/metadata-worker.mjs', import.meta.url));
await cp(new URL('../src/modules/library/metadata-reuse-worker.mjs', import.meta.url), new URL('../dist/modules/library/metadata-reuse-worker.mjs', import.meta.url));
for(const name of ['audiobook-native-credits.mjs','audiobook-credits-metadata-worker.mjs'])
 await cp(new URL('../src/modules/library/'+name,import.meta.url),new URL('../dist/modules/library/'+name,import.meta.url));
await cp(new URL('../src/modules/media/music-artwork-worker.mjs', import.meta.url), new URL('../dist/modules/media/music-artwork-worker.mjs', import.meta.url));
await cp(new URL('../src/modules/artwork/candidate-image-worker.mjs', import.meta.url), new URL('../dist/modules/artwork/candidate-image-worker.mjs', import.meta.url));
await cp(new URL('../src/modules/media/mp3-frame.mjs', import.meta.url), new URL('../dist/modules/media/mp3-frame.mjs', import.meta.url));

// Explicit reviewed versioned parser assets; never copy discovered scratch.
for(const name of ['audiobook-native-credits.mjs','audiobook-credits-metadata-worker.mjs','audiobook-credits-metadata-reuse-worker.mjs'])
 await cp(new URL('../src/modules/library/metadata-profiles/recording-ids-v1/'+name,import.meta.url),new URL('../dist/modules/library/metadata-profiles/recording-ids-v1/'+name,import.meta.url));
