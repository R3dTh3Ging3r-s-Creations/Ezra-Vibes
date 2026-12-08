// Persist only fixed descriptions. PostgreSQL messages, filesystem paths, URLs
// and parser output can contain private library or connection details.
const reasons = {
  entry_limit: 'The filesystem entry limit was reached. Review VIBES_SCAN_MAX_ENTRIES before resuming.',
  inventory_limit: 'The scan staging size limit was reached. Review VIBES_SCAN_MAX_INVENTORY_MIB before resuming.',
  source_unavailable: 'A previously accessible library folder or file was unavailable. Restore access and resume.',
  source_changed: 'The source changed while it was being scanned. Wait for file changes to finish, then resume.',
  source_collision: 'The native library branches contain an ambiguous or unsafe path. Resolve the conflict and resume.',
  mount_identity: 'The library mount could not be verified. Check its read-only bind, UUID attestation and mount helper, then resume.',
  depth_limit: 'A library path exceeds the directory depth limit. Reduce the nesting, then resume.',
  media_time_limit: 'A media read or parser reached its time limit. Check source readability and storage performance, then resume.',
  pending_upload: 'An upload is awaiting publication in this library. Finish or resolve that publication, then resume.',
  database_grants: 'The scan database role lacks a required permission. Apply the scanner grants to the catalog and resume.',
  database_schema: 'The scan database is missing a required schema object. Check the applied migrations and resume.',
  database_timeout: 'The database canceled the scan or a lock timed out. Check competing work and database timeouts, then resume.',
  database_connection: 'The worker lost its database connection. Restore the connection and resume.',
  storage_full: 'The database or staging storage ran out of space. Free space before resuming.',
  scan_interrupted: 'The worker was interrupted. Resume to recover the scan.',
  scan_failed: 'The scan stopped unexpectedly. Use its job ID to find the worker diagnostic before resuming.',
  invalid_scan_settings: 'The scanner configuration is invalid. Check the configured library roots and limits.',
  book_group_limit: 'An audiobook exceeded the grouping limit. Review its files and grouping before resuming.'
};
function category(error) {
  switch (error?.code) {
    case '42501': return 'database_grants';
    case '42P01': case '42703': case '42883': case '3F000': return 'database_schema';
    case '57014': case '55P03': case '40P01': return 'database_timeout';
    case '53100': case 'ENOSPC': return 'storage_full';
    case '57P01': case '57P02': case '57P03': case 'ECONNRESET': case 'ECONNREFUSED': case 'EPIPE': return 'database_connection';
    case 'ENOENT': case 'ENOTDIR': case 'EACCES': case 'ESTALE': return 'source_unavailable';
  }
  const message = error?.message || '';
  if (/^08[A-Z0-9]{3}$/.test(error?.code)) return 'database_connection';
  if (message === 'Scan depth limit reached') return 'depth_limit';
  if (message === 'Media processing time limit reached' || message === 'Metadata cache timed out') return 'media_time_limit';
  if (message === 'Upload session unavailable' && error?.code === 'unavailable') {
    const stack=String(error.stack ?? '');
    if (/\n\s+at [^\n]*\/publication-reservations\.(?:ts|js):/.test(stack)) return 'pending_upload';
    if (/\n\s+at [^\n]*\/mount-generation\.(?:ts|js):/.test(stack)) return 'mount_identity';
  }
  if (/^(Mount identity|Native union source identity|Unapproved nested mount|Unexpected nested filesystem|Mount generation)/i.test(message)) return 'mount_identity';
  if (message === 'Native union path collision' || message === 'Unsafe native union entry' || message === 'Native union source is absent or ambiguous') return 'source_collision';
  if (/^(Library directory|Media) changed during scan$/.test(message)) return 'source_changed';
  return Object.hasOwn(reasons,error?.code) ? error.code : undefined;
}
export function scanDiagnostic(error, interrupted=false) {
  let code=interrupted ? 'scan_interrupted' : undefined;
  let dbCode, location;
  const chain=[];
  for(let e=error; e && chain.length<6 && !chain.includes(e); e=e.cause) chain.push(e);
  for(const e of chain.reverse()){
    const value=category(e);
    if (value && value!=='scan_failed') code ??= value;
    if (/^[A-Z0-9]{5}$/.test(e.code) && /[0-9]/.test(e.code)) dbCode ??= e.code;
    // Read only code coordinates from stack frames in known source modules.
    const frames=String(e.stack ?? '').split('\n').filter(line=>/^\s+at\s/.test(line));
    for(const frame of frames){
      const match=frame.match(/\/(portable-scan|portable-book-groups|scanner|media-repository|book-repository|media-admission|native-union-source|scan-worker)\.(?:m?js|ts):(\d{1,6}):(\d{1,6})\)?$/);
      if(match){location ??= match.slice(1).join(':');break;}
    }
  }
  code ??= 'scan_failed';
  return {code,reason:reasons[code],...(dbCode&&{dbCode}),...(location&&{location})};
}
