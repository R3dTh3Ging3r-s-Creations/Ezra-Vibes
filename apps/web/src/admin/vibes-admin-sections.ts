import type { Principal } from '../app/local-account-api';

export const sections = [
  { id:'accounts', group:'People', title:'Accounts' },
  { id:'account-activity', group:'People', title:'Account activity' },
  { id:'upload-review', group:'Library', title:'Upload review' },
  { id:'resumable-uploads', group:'Library', title:'Resumable uploads' },
  { id:'library', group:'Library', title:'Library status' },
  { id:'identification', group:'Library', title:'Song identification' },
  { id:'book-review', group:'Library', title:'Audiobook review' },
  { id:'audiobook-reviews', group:'Library', title:'Audiobook grouping review' },
  { id:'podcasts', group:'Catalog', title:'Podcast sources' },
  { id:'suggestions', group:'Catalog', title:'Outside suggestions' },
  { id:'metadata', group:'Catalog', title:'Music metadata review' },
  { id:'artwork', group:'Catalog', title:'Artwork review' },
  { id:'service-status', group:'System', title:'Service status' },
] as const;
export const sectionPath = (id: string) => '/admin/' + id;
export function availableSections(user: Principal) {
  if (user.principalKind !== 'account' || !user.canManageAccounts) return [];
  const enabled = user.adminSections === undefined ? ['accounts', 'account-activity'] : user.adminSections;
  return sections.filter(section => enabled.includes(section.id)).map(section =>
    section.id === 'library' && user.adminOperations?.includes('library.scan')
      ? {...section, title: 'Library scans'} : section);
}
