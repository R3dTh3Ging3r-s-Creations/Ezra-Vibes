export function Icon({ name }: { name: 'home' | 'search' | 'library' | 'station' | 'play' | 'plus' | 'wave' | 'edit' | 'book' | 'back' | 'appearance' }) {
  const paths = {
    book: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1Zm0 0v14',
    back: 'm10 6-6 6 6 6M4 12h16',
    appearance: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 3v18M15 5v14M18 7v10',
    home: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z', search: 'M21 21l-6-6M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0', library: 'M4 3v18M9 3v18M14 4l4-1 4 17-4 1Z', station: 'M8 8a6 6 0 0 0 0 8M4 4a12 12 0 0 0 0 16M16 8a6 6 0 0 1 0 8M20 4a12 12 0 0 1 0 16M12 11v2', play: 'm8 4 12 8-12 8Z', plus: 'M12 4v16M4 12h16', wave: 'M3 9v6M8 4v16M13 1v22M18 6v12M23 10v4',edit:'M4 20l4-.8L20 7.2 16.8 4 4.8 16 4 20Zm10.9-14.1 3.2 3.2' };
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
