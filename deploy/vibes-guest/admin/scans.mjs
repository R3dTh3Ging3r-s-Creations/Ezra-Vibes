const base = '/api/admin/library/scans';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (statusCode,message) => Object.assign(new Error(message), {statusCode});
const columns = `s.id,s.root_id AS "rootId",s.kind,s.status,s.created_at AS "createdAt",
  s.checked::integer,s.added::integer,s.updated::integer,s.skipped::integer,s.reason,
  (s.resumable AND NOT EXISTS(SELECT FROM vibes_library_scans newer WHERE newer.root_id=s.root_id
      AND newer.id<>s.id AND newer.created_at>=s.created_at)) AS resumable`;

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail(415,'Expected JSON.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1024) throw fail(413,'Scan request too large.');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Report a stable validation message. */ }
  throw fail(400,'Invalid scan request.');
}

export function scanSection(pool, roots) {
  async function handle(req,res,user) {
    let ids;
    if (req.method === 'POST') {
      const input = await body(req);
      if (req.url === base) {
        const {selection,requestId} = input;
        if (!uuid.test(requestId) || !['music','audiobooks','both'].includes(selection)) throw fail(400,'Choose a library.');
        const selected = roots.filter(r => selection === 'both' || (r.kind === 'track' ? 'music' : 'audiobooks') === selection);
        if (!selected.length) throw fail(422,'This library has no configured roots.');
        try {
          const result = await pool.query('SELECT vibes_submit_scan($1,$2,$3,$4,$5) AS ids', [
            user.profile_id,requestId,selection,selected.map(r=>r.id),selected.map(r=>r.kind==='track'?'music':'audiobooks')
          ]);
          ids = result.rows[0].ids;
        } catch (e) {
          if (e.code === '22023') throw fail(409,'A different selection already used this request.');
          throw e;
        }
      } else {
        const id=req.url.slice(base.length+1,-'/resume'.length);
        if (!uuid.test(id) || Object.keys(input).length) throw fail(400,'Invalid resume request.');
        const result=await pool.query('SELECT vibes_resume_scan($1,$2) AS accepted',[user.profile_id,id]);
        if (!result.rows[0].accepted) throw fail(409,'This scan cannot resume. Refresh the list or start a new scan.');
        ids=[id];
      }
    }
    const result = await pool.query(`SELECT ${columns} FROM vibes_library_scans s WHERE actor_id=$1
      ${ids ? 'AND id=ANY($2::uuid[])' : ''} ORDER BY (status IN ('queued','scanning')) DESC,created_at DESC,id LIMIT 64`, ids ? [user.profile_id,ids] : [user.profile_id]);
    res.writeHead(ids ? 202 : 200, {'Content-Type':'application/json','Cache-Control':'private, no-store'});
    res.end(JSON.stringify({jobs:result.rows}));
  }
  return {id:'library',routes:[
    {method:'GET',pattern:/^\/api\/admin\/library\/scans$/,operation:'library.scan',handle},
    {method:'POST',pattern:/^\/api\/admin\/library\/scans$/,operation:'library.scan',handle},
    {method:'POST',pattern:/^\/api\/admin\/library\/scans\/[a-fA-F0-9-]{36}\/resume$/,operation:'library.scan',handle},
  ]};
}
