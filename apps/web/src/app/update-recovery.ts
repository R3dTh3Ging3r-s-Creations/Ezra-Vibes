/** Announce a newer app without ever stopping the listener's media. */
export function installUpdateRecovery() {
  let baseline: string | null = null;
  let checking = false;
  let notice: HTMLElement | null = null;
  let reload: HTMLButtonElement | null = null;
  let detail: HTMLElement | null = null;

  function mediaPlaying() {
    return Array.from(document.querySelectorAll<HTMLMediaElement>('audio, video')).some(media => !media.paused && !media.ended);
  }
  function updateControls() {
    if (!reload || !detail) return;
    const playing = mediaPlaying();
    reload.disabled = playing;
    detail.textContent = playing ? 'Pause playback when you are ready to reload.' : 'Reload when you are ready.';
  }
  function showUpdate(reason: 'confirmed' | 'preload') {
    if (notice) return;
    notice = document.createElement('aside');
    notice.className = 'app-update-notice';
    notice.setAttribute('aria-label', 'App update');
    const announcement = document.createElement('p');
    announcement.setAttribute('role', 'status');
    announcement.textContent = reason === 'confirmed' ? 'An Ezra Vibes update is ready.' : 'This page needs to reload.';
    detail = document.createElement('p');
    reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = reason === 'confirmed' ? 'Reload update' : 'Reload page';
    reload.addEventListener('click', () => { if (!mediaPlaying()) window.location.reload(); });
    notice.append(announcement, detail, reload);
    document.body.append(notice);
    updateControls();
  }
  async function check() {
    if (checking || notice || document.visibilityState === 'hidden') return;
    checking = true;
    try {
      const response = await fetch('/index.html', { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', redirect: 'manual' });
      if (!response.ok || response.redirected || response.headers.get('x-ezra-app-shell') !== '1' || !response.headers.get('content-type')?.toLowerCase().startsWith('text/html')) return;
      const etag = response.headers.get('etag');
      if (!etag) return;
      if (baseline && baseline !== etag) showUpdate('confirmed');
      else baseline = etag;
    } catch { /* Offline or an expired access session is not proof of an update. */ }
    finally { checking = false; }
  }
  window.addEventListener('vite:preloadError', event => { event.preventDefault(); showUpdate('preload'); });
  // Resetting the source with load() can end playback without a pause event.
  for (const event of ['play', 'pause', 'ended', 'error', 'emptied']) document.addEventListener(event, updateControls, true);
  window.addEventListener('focus', () => { void check(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void check(); });
  window.setInterval(() => { void check(); }, 5 * 60 * 1000);
  void check();
}
