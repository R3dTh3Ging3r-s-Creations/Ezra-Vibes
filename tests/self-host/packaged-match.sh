#!/usr/bin/env bash
# Exercise the packaged Python queue and Node classifier together. Only the
# provider transport and clock are simulated. Both containers are offline.
set -euo pipefail
: "${MATCH_IMAGE:?Set the packaged lookup image}"
: "${RUNTIME_IMAGE:?Set the packaged runtime image}"
isolated=(--rm -i --pull never --network none --read-only --cap-drop ALL
  --security-opt no-new-privileges --tmpfs /tmp:size=32m,mode=1777 --user 10001:10001)
queue() {
  docker run "${isolated[@]}" -e QUEUE_DB=/tmp/fixture.db --entrypoint python3 "$MATCH_IMAGE" -B - <<'PY'
import gzip, json, sys
from pathlib import Path
from unittest.mock import patch, Mock
import worker

assert __debug__ and Path(worker.__file__).resolve() == Path('/app/worker.py')
db = worker.connect()
db.executescript(Path('/app/schema.sql').read_text())
titles = ['Daylight', 'Daylight (Live)', 'Daylight (Remix)', 'Daylight', 'Daylight']
with db:
    for i, title in enumerate(titles):
        db.execute("""INSERT INTO jobs(hash,media_id,path,title,artist,state,seconds,fingerprint)
          VALUES (?,?,?,?,?,'queued',220,'fixture')""",
          (str(i)*64, str(i), 'test.wav', title, 'Other Band' if i == 3 else 'Test Band'))

def lookup(now, status, hits=()):
    job = worker.claim(db, now)
    assert job
    response = Mock(status=status)
    response.read.return_value = json.dumps({'status':'ok','results':hits}).encode()
    response.getheader.return_value = '120'
    with patch.object(worker, 'HTTPSConnection') as connection:
        connection.return_value.getresponse.return_value = response
        try:
            found = worker.identify({}, job['seconds'], job['fingerprint'])
        except worker.Backoff as error:
            worker.finish(db, job, now, failure=error)
        else:
            worker.finish(db, job, now, hits=found)
        args = connection.return_value.request.call_args.args
        assert args[:2] == ('POST','/v2/lookup') and b'fingerprint=fixture' in gzip.decompress(args[2])

now = 100
for status, reason, attempts in [(503,'provider_busy',1),(429,'rate_limit',1),(401,'credentials',1)]:
    lookup(now, status)
    db.close()
    db = worker.connect()
    ctrl = db.execute('SELECT * FROM control').fetchone()
    assert ctrl['reason'] == reason
    assert db.execute('SELECT sum(attempts) FROM jobs').fetchone()[0] == attempts
    assert not worker.claim(db, now+119)
    if status == 401:
        assert ctrl['paused'] and not worker.claim(db, now+86400)
        with db:
            db.execute('UPDATE control SET paused=0,reason=NULL')
    else:
        assert ctrl['blocked_until'] >= now+120
        now = ctrl['blocked_until']

def result(number, title, score):
    return dict(score=score, recordings=[dict(id=str(number)*36, title=title,
                duration=220, artists=[dict(name='Test Band')])])

abandoned = worker.claim(db, now)
assert abandoned
db.close()
db = worker.connect()
now += 181
for _ in titles:
    job = db.execute('SELECT media_id FROM jobs WHERE state IN ("running","queued") ORDER BY due,created,rowid LIMIT 1').fetchone()
    hits = [result(1, 'Daylight', .99)]
    if job[0] == '4':
        hits.append(result(2, 'Daylight (Studio)', .97))
    lookup(now, 200, hits)
worker.finish(db, abandoned, now, hits=[])
assert db.execute("SELECT count(*) FROM jobs WHERE state='review' AND lease IS NULL").fetchone()[0] == len(titles)
db.close()
sys.stdout.buffer.write(Path(worker.DB).read_bytes())
PY
}
queue | docker run "${isolated[@]}" --entrypoint node "$RUNTIME_IMAGE" --input-type=module -e '
  import assert from "node:assert/strict";
  import {readFileSync,writeFileSync} from "node:fs";
  import {DatabaseSync} from "node:sqlite";
  import {classify} from "/opt/ezra-vibes/guest/admin/identify-evidence.mjs";
  writeFileSync("/tmp/check.db",readFileSync(0));
  const db=new DatabaseSync("/tmp/check.db");
  for(let i=0;i<2;i++) classify(db,()=>({genres:[],basis:null}));
  const jobs=db.prepare("SELECT state,reason,decision FROM jobs ORDER BY media_id").all();
  assert.deepEqual(jobs.map(j=>j.reason??j.state),["automatic","metadata","metadata","metadata","ambiguous"]);
  assert.equal(JSON.parse(jobs[0].decision).id,"1".repeat(36));
  assert.ok(jobs.slice(1).every(j=>j.state==="review" && !j.decision));
  assert.equal(db.prepare("SELECT count(*) AS total FROM history").get().total,1);
  db.close();
  console.log("PASS packaged match, version conflicts, simulated service errors, reconnect and expired lease");
'
