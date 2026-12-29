import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The standalone guest frontend uses GuestMusicRoutes. Exclude the separate
// Members console from its public entry graph, including side-effect styles.
export default defineConfig(({mode}) => ({
  publicDir: mode === 'guest' ? 'vibes-public' : 'public',
  plugins: [react(), {
    name: 'vibes-standalone-routes',
    enforce: 'pre',
    resolveId(source, importer) {
      if (mode === 'guest' && source === './AppRoutes' && importer?.endsWith('/src/app/App.tsx'))
        return '\0vibes-standalone-routes';
    },
    load(id) {
      if (id === '\0vibes-standalone-routes') return 'export const AppRoutes = () => null;';
    },
  }],
  build: mode === 'guest' ? {
    manifest: true,
    license: { fileName: 'THIRD-PARTY-NOTICES.md' },
    rolldownOptions: {output: {
      chunkFileNames: chunk => chunk.name === 'VibesAdminShell' ? 'assets/vibes-admin/[name]-[hash].js' : 'assets/[name]-[hash].js',
    }},
  } : undefined,
  server: {host:'127.0.0.1', proxy:{'/health':'http://127.0.0.1:3001','/api':'http://127.0.0.1:3001'}},
}));
