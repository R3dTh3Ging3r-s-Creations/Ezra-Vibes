export function displayLibrary(rootId: string): string {
 if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(rootId)) return 'Unknown library';
 if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rootId)) return rootId;
 return rootId.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}
