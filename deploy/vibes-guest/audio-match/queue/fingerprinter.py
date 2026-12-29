"""Read-only, offline audio worker. Only process the exact bytes enrolled by the catalog."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import time

from identify import encode

ROOTS = (Path('/media/music'),)


def signature(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def sample(relative, digest):
    if not relative or Path(relative).is_absolute() or '..' in Path(relative).parts:
        return 'source_changed', None, None
    for root in ROOTS:
        path = root / relative
        try:
            if path.resolve(strict=True) != path or not stat.S_ISREG(path.stat().st_mode):
                continue
            # Pin the verified descriptor across decoding, even when a scan moves the file.
            with path.open('rb') as source:
                fd = source.fileno()
                before = signature(os.fstat(fd))
                if before[2] > 2147483648 or hashlib.file_digest(source, 'sha256').hexdigest() != digest:
                    continue
                proc = subprocess.run(['/usr/bin/fpcalc','-raw','-json','-length','120',f'/proc/self/fd/{fd}'],
                                      pass_fds=(fd,), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, timeout=45)
                if signature(path.stat()) != before:
                    return 'source_changed', None, None
                if proc.returncode not in (0,3):
                    return 'unreadable', None, None
                data = json.loads(proc.stdout)
                frames, duration = data['fingerprint'], data['duration']
                # Short clips can return candidates for human review. The decision
                # worker never automatically accepts recordings under 30 seconds.
                short = 10 <= duration < 30
                if not (10 <= duration <= 86400 and (60 if short else 150) <= len(frames) <= 1000
                        and len(set(frames)) >= 40):
                    return 'short_or_repetitive', None, None
                return None, encode(frames, short_clip=short), duration
        except FileNotFoundError:
            continue
        except (ValueError, TypeError, KeyError, OSError, RuntimeError, subprocess.SubprocessError):
            return 'unreadable', None, None
    return 'source_changed', None, None


def process(db):
    job = db.execute("""SELECT hash,path,version FROM jobs WHERE active=1 AND state='fingerprint'
                     AND (SELECT paused FROM control)=0 ORDER BY created,rowid LIMIT 1""").fetchone()
    if not job:
        return False
    digest, path, version = job
    reason, fp, seconds = sample(path, digest)
    state = 'queued' if fp else 'unmatched' if reason == 'short_or_repetitive' else 'error'
    with db:
        db.execute("""UPDATE jobs SET state=?,fingerprint=?,seconds=?,reason=?,due=0,updated=unixepoch(),
                   version=version+1 WHERE hash=? AND active=1 AND state='fingerprint' AND version=?""",
                   (state,fp,seconds,reason,digest,version))
    return True


def run():
    os.umask(0o077)
    db = sqlite3.connect(os.environ.get('QUEUE_DB','/queue/state.db'), timeout=10)
    db.executescript(Path(__file__).with_name('schema.sql').read_text())
    last = 0
    while True:
        if time.monotonic() - last >= 10 or not last:
            with db:
                db.execute('UPDATE offline_worker SET heartbeat=unixepoch()')
            last = time.monotonic()
        if not process(db):
            time.sleep(4)


if __name__ == '__main__':
    run()
