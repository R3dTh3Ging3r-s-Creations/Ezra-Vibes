const sections=[
 {path:'/admin',title:'Upload review',availability:'Upload review is not configured on this server.',detail:'Reviewing and publishing uploaded files is unavailable here.'},
 {path:'/admin/resumable-uploads',title:'Resumable uploads',availability:'Resumable uploads are not configured on this server.',detail:'This section cannot accept, review or manage resumable uploads.'},
 {path:'/admin/service-status',title:'Service status',availability:'Service status is not configured on this server.',detail:'Service diagnostics and operator controls are unavailable here. Library status shows saved scan progress.'},
 {path:'/admin/accounts',title:'Account access',availability:'Account administration is not configured in this app deployment.',detail:"Access is managed by the server's Members service. This section cannot change roles or app access."},
 {path:'/admin/audiobook-reviews',title:'Audiobook grouping review',availability:'Audiobook grouping review is not configured on this server.',detail:'Proposed audiobook groupings cannot be reviewed or applied here.'},
 {path:'/admin/suggestions',title:'Outside suggestions',availability:'Outside suggestion administration is not configured on this server.',detail:'Suggestion review and catalog administration are unavailable here.'},
 {path:'/admin/metadata',title:'Music metadata review',availability:'Music metadata review is not configured on this server.',detail:'Metadata changes cannot be reviewed or applied here.'},
 {path:'/admin/artwork',title:'Artwork review',availability:'Artwork review is not configured on this server.',detail:'Artwork cannot be reviewed or published here.'},
 {path:'/admin/podcasts',title:'Podcast sources',availability:'Podcast source administration is not configured on this server.',detail:'Podcast sources cannot be reviewed or managed here.'},
];
/** Preserve the selected Admin section without mounting an unavailable backend client. */
export function ManagedAdminAvailability({pathname}:{pathname:string}){
 const path=pathname.toLowerCase().replace(/\/+$/,''),section=sections.find(section=>section.path===path);
 return <section aria-labelledby="managed-admin-section-title">
  <h2 id="managed-admin-section-title">{section?.title??'Administration'}</h2>
  <p role="status">{section?.availability??'This administration section is not configured on this server.'}</p>
  {section&&<p>{section.detail}</p>}
 </section>;
}
