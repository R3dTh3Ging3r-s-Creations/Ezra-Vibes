import { useEffect, useRef, useState, type FormEvent } from 'react';

export function SaveStationMixDialog({ busy, onSave }: { busy: boolean; onSave: (name: string) => Promise<boolean> }) {
  const [name, setName] = useState(''), [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const generation = useRef(0), pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => () => { ++generation.current; }, []);
  function close() { ++generation.current; dialog.current?.close(); trigger.current?.focus(); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || pending.current || !name.trim()) return;
    const version = generation.current;
    pending.current = true; setSubmitting(true); setError('');
    try {
      const saved = await onSave(name.trim());
      if (version !== generation.current) return;
      if (saved) { close(); setName(''); }
      else setError('Could not save this station mix. Try again.');
    } catch {
      if (version === generation.current) setError('Could not save this station mix. Try again.');
    } finally { pending.current = false; setSubmitting(false); }
  }
  return <div>
    <button ref={trigger} onClick={() => { ++generation.current; setError(''); dialog.current?.showModal(); }}>Save station mix</button>
    <dialog ref={dialog} aria-label="Save station mix" onCancel={event => { event.preventDefault(); if (!busy) close(); }}><h2>Save station mix</h2><form className="admin-form" onSubmit={event => void submit(event)}>
      <label>Playlist name<input aria-label="Playlist name" maxLength={200} value={name} onChange={event => setName(event.target.value)} required /></label>
      <button disabled={busy || submitting || !name.trim()}>Save mix</button>
      {submitting && <p role="status">Saving station mix… Closing this dialog will not cancel the save.</p>}
      <button type="button" disabled={busy} onClick={close}>Cancel</button>
      {error && <p role="alert">{error}</p>}
    </form></dialog>
  </div>;
}
