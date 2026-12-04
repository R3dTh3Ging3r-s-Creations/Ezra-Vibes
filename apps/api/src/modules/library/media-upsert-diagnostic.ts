export type MediaUpsertFailure = Readonly<{
  event: 'durable_scan_media_upsert_wait';
  classification: 'driver-read-timeout'|'postgres-query-canceled';
  elapsedMs: number;
}>;

/** Never transport a database error or source context past this boundary. */
export function reportMediaUpsertWait(report: (notice:MediaUpsertFailure)=>void, error:unknown, elapsedMs:number):void {
  try {
    if (!(error instanceof Error)||!Number.isFinite(elapsedMs)||elapsedMs<0) return;
    const code = (error as Error & {code?:unknown}).code;
    const classification = code==='57014'?'postgres-query-canceled':
      code===undefined&&error.message==='Query read timeout'?'driver-read-timeout':null;
    if (classification) report({event:'durable_scan_media_upsert_wait',classification,
      elapsedMs:Math.min(60_000,Math.round(elapsedMs))});
  } catch { /* An observer or unusual error object must not replace the original failure. */ }
}
