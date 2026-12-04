import { useState } from 'react';

/** References in catalog metadata are not deliverable images. Only an explicit URL is tried. */
export function Artwork({ title, artist, src, className = '' }: { title: string; artist?: string | null; src?: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const label = `Artwork unavailable for ${title}${artist ? ` by ${artist}` : ''}`;
  const tone = Array.from(title).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 4;
  return <span className={`artwork artwork-tone-${tone} ${className}`}>
    {src && failed !== src ? <img src={src} alt={`Cover for ${title}`} loading="lazy" decoding="async" onError={() => setFailed(src)} /> : <svg viewBox="0 0 80 80" role="img" aria-label={label}><circle cx="40" cy="40" r="27" /><circle cx="40" cy="40" r="19" /><circle cx="40" cy="40" r="4" /><path d="M45 14a27 27 0 0 1 21 21M14 45a27 27 0 0 0 21 21" /></svg>}
  </span>;
}
