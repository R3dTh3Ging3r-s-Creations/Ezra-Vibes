// Build-time only. No URL, storage value, or sign-in state can turn it on.
export const memberUploadsEnabled=import.meta.env.VITE_RESUMABLE_UPLOADS_ENABLED==='true';
