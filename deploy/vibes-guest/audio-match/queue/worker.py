"""Persistent, rate-limited AcoustID lookup. No audio mounts or catalog credentials."""
from concurrent.futures import ThreadPoolExecutor
from email.utils import parsedate_to_datetime
import gzip
from http.client import HTTPSConnection, HTTPException
import json
import logging
import math
import os
from pathlib import Path
import random
import re
import sqlite3
import time
from urllib.parse import urlencode
from uuid import uuid4
from identify import key

DB = os.environ.get('QUEUE_DB', '/queue/state.db')
HOST = 'api.acoustid.org'
INTERVAL = .45
MAX_ATTEMPTS = 5
LOG = logging.getLogger('identification')


def connect():
    db = sqlite3.connect(DB, timeout=5)
    db.row_factory = sqlite3.Row
    return db


class Backoff(Exception):
    def __init__(self, reason, delay, pause=False):
        self.reason, self.delay, self.pause = reason, delay, pause


def retry_delay(response, minimum):
    value = (response.getheader('Retry-After') or '').strip()
    try:
        if value.isascii() and value.isdecimal():
            seconds = int(value)
        else:
            deadline = parsedate_to_datetime(value)
            if deadline.tzinfo is None:
                return minimum
            seconds = math.ceil(deadline.timestamp() - time.time())
    except (ValueError, TypeError, OverflowError, OSError):
        return minimum
    # A malformed header must never overflow the persisted SQLite timestamp.
    return max(minimum, seconds) if seconds <= 253402300799 else minimum


def candidates(data):
    found = {}
    if not isinstance(data.get('results'),list):
        raise ValueError('Missing lookup results')
    truncated = len(data['results']) > 12
    for hit in data['results'][:12]:
        score = hit.get('score')
        if type(score) not in (float, int) or not 0 <= score <= 1:
            continue
        recordings = hit.get('recordings', [])
        if not isinstance(recordings,list):
            raise ValueError('Invalid lookup recordings')
        truncated |= len(recordings) > 80
        for recording in recordings[:80]:
            rid = recording.get('id')
            title = recording.get('title')
            artists = recording.get('artists', [])
            if not (isinstance(rid,str) and re.fullmatch('[a-f0-9-]{36}',rid) and isinstance(title,str)
                    and title.strip() and isinstance(artists,list)):
                continue
            artist = ', '.join(a['name'] for a in artists[:6] if isinstance(a,dict) and isinstance(a.get('name'),str))
            duration = recording.get('duration')
            if not isinstance(duration,(float,int)) or not 0 < duration <= 86400:
                duration = None
            if not artist.strip() or (rid in found and found[rid]['score'] >= score):
                continue
            found[rid] = dict(id=rid,title=title.strip()[:240],artist=artist.strip()[:240],
                              duration=duration,score=round(score,5))
    ranked = sorted(found.values(),key=lambda item:-item['score'])[:32]
    if truncated and ranked:
        ranked[0]['truncated'] = True
    return ranked


def identify(headers, seconds, fingerprint):
    body = urlencode(dict(meta='recordings',format='json',duration=round(seconds),fingerprint=fingerprint))
    conn = HTTPSConnection(HOST, timeout=16)
    try:
        conn.request('POST','/v2/lookup',gzip.compress(body.encode('ascii')),headers)
        response = conn.getresponse()
        payload = response.read(1048577)
        if response.status == 429:
            raise Backoff('rate_limit',retry_delay(response,60))
        if response.status in (401,402,403):
            raise Backoff('credentials',0,True)
        if response.status >= 500:
            raise Backoff('provider_busy',retry_delay(response,30))
        if len(payload)>1048576:
            raise ValueError()
        data = json.loads(payload)
        if response.status!=200 or data.get('status')!='ok':
            code=data.get('error',{}).get('code')
            if code in (4,21):
                raise Backoff('credentials',0,True)
            if code==14:
                raise Backoff('rate_limit',retry_delay(response,60))
            raise ValueError()
        return candidates(data)
    finally:
        conn.close()


def claim(db, now):
    with db:
        db.execute("BEGIN IMMEDIATE")
        ctrl=db.execute('SELECT * FROM control').fetchone()
        if ctrl['paused'] or ctrl['blocked_until']>now:
            return None
        row=db.execute("""SELECT hash,seconds,fingerprint,attempts FROM jobs
            WHERE active=1 AND state IN ('queued','running') AND due<=?
            ORDER BY due,created,rowid LIMIT 1""",(now,)).fetchone()
        if not row:
            return None
        token=uuid4().hex
        db.execute("""UPDATE jobs SET state='running',due=?,lease=?,attempts=attempts+1,
            updated=?,version=version+1 WHERE hash=?""",(now+180,token,now,row['hash']))
        return dict(row,lease=token)


def finish(db, job, now, hits=None, failure=None):
    reason=None
    due=0
    # Credentials and throttling apply to the whole queue, not this recording.
    deferred=bool(failure and (failure.pause or failure.reason=='rate_limit'))
    if failure:
        reason=failure.reason
        state='queued' if deferred or job['attempts']+1<MAX_ATTEMPTS else 'error'
        if not failure.pause:
            delay=max(failure.delay,30*(2**min(job['attempts'],MAX_ATTEMPTS)))
            due=now+delay+random.randrange(15)
    else:
        state='review' if hits else 'unmatched'
        reason=None if hits else 'no_match'
    with db:
        changed=db.execute("""UPDATE jobs SET state=?,due=?,reason=?,candidates=?,updated=?,
          lease=NULL,attempts=attempts-?,version=version+1 WHERE hash=? AND lease=? AND state='running'""",
          (state,due,reason,json.dumps(hits or []),now,int(deferred),job['hash'],job['lease']))
        if changed.rowcount and failure and (failure.delay or failure.pause):
            db.execute("""UPDATE control SET paused=max(paused,?),
                reason=CASE WHEN paused=1 AND ?=0 THEN reason ELSE ? END,
                blocked_until=max(blocked_until,?)""",(int(failure.pause),int(failure.pause),reason,due))


def run():
    os.umask(0o077)
    db=connect()
    db.executescript(Path(__file__).with_name('schema.sql').read_text())
    headers={'Content-Type':'application/x-www-form-urlencoded','Content-Encoding':'gzip',
             'User-Agent':'Ezra-Vibes/0.9.0','Acoustid-App-Key':key('/run/acoustid-app')}
    if Path('/run/acoustid-user').exists():
        headers['Acoustid-User-Key']=key('/run/acoustid-user')
    with ThreadPoolExecutor(max_workers=4) as pool:
        pending={}
        last_ping=0
        last_sent=0
        consecutive=0
        while True:
            now=int(time.time())
            for task in list(pending):
                if not task.done():
                    continue
                job=pending.pop(task)
                try:
                    hits=task.result()
                except Backoff as e:
                    finish(db,job,now,failure=e)
                except (OSError,HTTPException,ValueError,AttributeError,KeyError,TypeError):
                    consecutive+=1
                    finish(db,job,now,failure=Backoff('lookup_failed',60 if consecutive>=4 else 0))
                else:
                    consecutive=0
                    finish(db,job,now,hits=hits)
            if now-last_ping>=10:
                with db:
                    db.execute("""UPDATE control SET heartbeat=?,
                      reason=CASE WHEN paused=0 AND blocked_until<=? THEN NULL ELSE reason END""",(now,now))
                last_ping=now
            if len(pending)>=4 or time.monotonic()-last_sent<INTERVAL:
                time.sleep(.04)
                continue
            job=claim(db,now)
            if job is None:
                time.sleep(.3 if pending else 3)
                continue
            pending[pool.submit(identify,headers,job['seconds'],job['fingerprint'])]=job
            last_sent=time.monotonic()


if __name__=='__main__':
    run()
