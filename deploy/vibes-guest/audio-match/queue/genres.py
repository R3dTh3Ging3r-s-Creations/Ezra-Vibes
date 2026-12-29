"""Optional MusicBrainz genre pass. Sends only an accepted public recording UUID."""
from http.client import HTTPSConnection, HTTPException
import json
import os
from pathlib import Path
import re
import sqlite3
import time

PENDING = """SELECT j.hash,j.version,j.decision,j.candidates,c.genres,c.basis,coalesce(c.attempts,0) attempts
 FROM jobs j LEFT JOIN genre_cache c ON c.id=json_extract(j.decision,'$.id')
 WHERE j.active=1 AND j.state='automatic' AND json_array_length(j.decision,'$.genres')=0
 AND coalesce(c.due,0)<=unixepoch() AND (c.genres IS NULL OR c.genres!='[]')
 AND (SELECT paused FROM control)=0 AND (SELECT blocked_until FROM genre_worker)<=unixepoch()
 ORDER BY j.updated,j.rowid LIMIT 1"""


def votes(items):
    return {tag['name'].strip().lower():tag['count'] for tag in items
            if isinstance(tag.get('count'),int) and tag['count']>0 and isinstance(tag.get('name'),str)
            and re.fullmatch(r"[\w '&+.-]+",tag['name']) and len(tag['name'].encode())<=64
            and any(c.isalpha() for c in tag['name'])}


def evidence(data):
    styles=votes(data.get('genres',[]))
    credits=data.get('artist-credit',[])
    artist=votes(credits[0]['artist'].get('genres',[])) if len(credits)==1 else {}
    # A recording tag needs independent votes or agreement from its artist.
    direct={k:n for k,n in styles.items() if n>=2 or artist.get(k,0)>=2}
    if direct:
        return sorted(direct,key=lambda k:-direct[k])[:4],'recording'
    if not styles and artist:
        minimum=max(3,max(artist.values())*.6)
        winners=sorted((k for k,n in artist.items() if n>=minimum),key=lambda k:-artist[k])
        if winners:
            return winners[:3],'performer'
    return [],None


class Busy(Exception):
    def __init__(self, wait):
        self.wait = wait


def lookup(rid):
    if not re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',rid):
        return [],None
    conn=HTTPSConnection('musicbrainz.org',timeout=16)
    try:
        conn.request('GET','/ws/2/recording/'+rid+'?inc=genres+artists+artist-credits&fmt=json',
                     headers={'User-Agent':'Ezra-Vibes/0.9.0 (https://github.com/R3dTh3Ging3r-s-Creations/Ezra-Vibes)'})
        response=conn.getresponse()
        if response.status==404:
            return [],None
        if response.status in (429,503):
            header=response.getheader('Retry-After','')
            delay=int(header) if header.isdecimal() and len(header)<8 else 0
            raise Busy(max(delay,60 if response.status==429 else 0))
        raw=response.read(1048577)
        if response.status!=200 or len(raw)>1048576:
            raise ValueError()
        data=json.loads(raw)
        return evidence(data) if data['id']==rid else ([],None)
    finally:
        conn.close()


def process(db, failures=0):
    row=db.execute(PENDING).fetchone()
    if row is None:
        return 8
    choice=json.loads(row['decision'])
    rid=choice['id']
    if row['genres'] is None:
        try:
            tags,basis=lookup(rid)
        except (Busy,HTTPException,OSError,KeyError,ValueError,TypeError,AttributeError) as error:
            # Respect server-directed pauses. For a transient 503, back off
            # progressively across all IDs and defer the failed recording.
            interval=max(getattr(error,'wait',0),min(300,6*(2**min(failures,6))))
            delay=min(21600,180*(2**min(row['attempts'],7)))
            with db:
                db.execute("""INSERT INTO genre_cache(id,attempts,due) VALUES (?,1,unixepoch()+?)
                ON CONFLICT(id) DO UPDATE SET attempts=attempts+1,due=excluded.due""",(rid,delay))
                db.execute('UPDATE genre_worker SET blocked_until=unixepoch()+?',(interval,))
            return -min(interval,10)
        with db:
            db.execute("""INSERT OR REPLACE INTO genre_cache(id,genres,basis) VALUES (?,?,?)""",
                       (rid,json.dumps(tags),basis))
    else:
        tags,basis=json.loads(row['genres']),row['basis']
    if tags:
        choice.update(genres=tags,basis=basis)
        candidates=json.loads(row['candidates'])
        for hit in candidates:
            if hit['id']==rid:
                hit.update(genres=tags,basis=basis)
        data=json.dumps(choice)
        # A review, skip or catalog change during the request always wins.
        with db:
            wrote=db.execute("""UPDATE jobs SET decision=?,candidates=?,version=version+1
              WHERE hash=? AND version=? AND active=1 AND state='automatic' AND (SELECT paused FROM control)=0""",
              (data,json.dumps(candidates),row['hash'],row['version']))
            if wrote.rowcount:
                db.execute("""INSERT INTO history(hash,version,action,decision,actor)
                 VALUES(?,?,'genres',?,'system')""",(row['hash'],row['version']+1,data))
                db.execute('UPDATE control SET revision=revision+1')
    return 2


def run():
    os.umask(0o077)
    db=sqlite3.connect(os.environ.get('QUEUE_DB','/queue/state.db'),timeout=8)
    db.row_factory=sqlite3.Row
    db.executescript(Path(__file__).with_name('schema.sql').read_text())
    failures=0
    while True:
        with db:
            db.execute('UPDATE genre_worker SET heartbeat=unixepoch()')
        wait=process(db,failures)
        if wait<0:
            failures+=1
        elif wait==2:
            failures=0
        time.sleep(abs(wait))


if __name__=='__main__':
    run()
