-- Run with psql -X -v ON_ERROR_STOP=1 against a disposable migrated database.
-- This measures catalog cardinality and index-backed lookup, not filesystem or parser speed.
\timing on
BEGIN;
SET LOCAL work_mem = '16MB';
CREATE TEMP TABLE scale_sources (LIKE source_files INCLUDING ALL) ON COMMIT DROP;
INSERT INTO scale_sources(id,media_item_id,root_id,relative_path,content_hash)
SELECT gen_random_uuid(),gen_random_uuid(),'music',
       format('Artist %s/Album %s/%s.mp3', n/100, n/10, n),encode(sha256(n::text::bytea),'hex')
FROM generate_series(1,1000000) n;
INSERT INTO scale_sources(id,media_item_id,root_id,relative_path,content_hash)
SELECT gen_random_uuid(),gen_random_uuid(),'audiobooks',
       format('Author %s/Book %s/%s.m4b', n/100, n, part),encode(sha256(format('%s/%s',n,part)::bytea),'hex')
FROM generate_series(1,1000000) n CROSS JOIN generate_series(1,2) part;
ANALYZE scale_sources;
SELECT root_id,count(*) AS files FROM scale_sources GROUP BY root_id ORDER BY root_id;
SELECT pg_total_relation_size('scale_sources') AS bytes_including_indexes;
EXPLAIN (ANALYZE, BUFFERS) SELECT media_item_id FROM scale_sources
 WHERE root_id='audiobooks' AND relative_path='Author 7500/Book 750000/2.m4b';
ROLLBACK;
