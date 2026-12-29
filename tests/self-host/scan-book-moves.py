"""Run against a fresh, migrated QA install with an owner and an empty audiobook root."""
from pathlib import Path
import os
import re
import subprocess
import time
import uuid

project = os.environ['COMPOSE_PROJECT_NAME']
books = Path(os.environ['VIBES_TEST_FIXTURE']) / 'audiobooks'
if not __debug__ or not re.fullmatch(r'vibes-qa-[a-z0-9-]+', project) or books.is_symlink() or any(books.iterdir()):
    raise SystemExit('Use an empty audiobook root on a dedicated vibes-qa-* installation.')
compose = ['docker', 'compose', '-p', project]


def sql(query):
    return subprocess.check_output(compose + ['exec', '-T', 'db', 'psql', '-XAtq',
        '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'vibes', '-c', query], text=True).strip()


def submit():
    return uuid.UUID(sql("""SELECT (vibes_submit_scan(profile_id,gen_random_uuid(),'audiobooks',
        ARRAY['audiobooks'],ARRAY['audiobooks']))[1] FROM vibes_auth.owner_binding"""))


def scan(interrupt=False):
    job = submit()
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        status = sql(f"SELECT status FROM vibes_library_scans WHERE id='{job}'")
        if status == 'finished':
            assert not interrupt, 'No checkpoint interruption exercised'
            return
        assert status in ('queued', 'scanning'), status
        if interrupt and int(sql("SELECT count(*) FROM portable_scan_files WHERE root_id='audiobooks' AND NOT published")) >= 100:
            subprocess.run(compose + ['kill','-s','SIGKILL','scan-worker'], check=True)
            assert sql("SELECT count(*) FROM audiobook_chapters") == '2'
            assert submit() == job
            subprocess.run(compose + ['up','--no-deps','--no-build','--pull','never','-d','scan-worker'], check=True)
            interrupt = False
        time.sleep(.5)
    raise TimeoutError(job)


assert sql("SELECT count(*) FROM source_files WHERE root_id='audiobooks'") == '0'
session = books / 'Many Chapters'
session.mkdir()
audio = subprocess.check_output(['ffmpeg','-v','error','-nostdin','-f','lavfi','-i','sine=frequency=440:duration=3',
    '-ar','16000','-c:a','libmp3lame','-write_xing','0','-id3v2_version','0','-f','mp3','-'])


def frame(key, text):
    data = bytes(1) + text.encode('ascii')
    return key.encode('ascii') + len(data).to_bytes(4, 'big') + bytes(2) + data


def chapter(number):
    title = f'Chapter {number:04}'
    tags = frame('TIT2', title) + frame('TPE1','QA Narrator') + frame('TALB',session.name) + frame('TRCK',str(number))
    size = bytes((len(tags) >> shift) & 127 for shift in (21, 14, 7, 0))
    path = session / (title + '.mp3')
    with path.open('xb') as out:
        out.write(b'ID3\x03\x00\x00' + size + tags + audio)
    return path


chapter(1)
chapter(2)
scan()
assert sql("SELECT count(*) FROM audiobook_chapters") == '2'
sql("""INSERT INTO audiobook_progress(profile_id,book_id,chapter_id,position_ms)
    SELECT profile_id,book_id,id,1234 FROM vibes_auth.owner_binding CROSS JOIN audiobook_chapters ORDER BY sort_order DESC LIMIT 1;
    INSERT INTO audiobook_bookmarks(id,profile_id,book_id,chapter_id,position_ms,label)
    SELECT gen_random_uuid(),profile_id,book_id,chapter_id,950,'Keep me' FROM audiobook_progress;""")
progress = """SELECT p.book_id,p.chapter_id,p.position_ms,b.id,b.position_ms
    FROM audiobook_progress p JOIN audiobook_bookmarks b USING (profile_id,chapter_id,book_id)"""
saved = sql(progress)
assert saved.endswith('|950')
extra = [chapter(i) for i in range(3,1002)]
scan(interrupt=True)
reviews = "SELECT count(*) FROM audiobook_group_reviews WHERE resolved_at IS NULL"
assert sql(reviews) == '1' and sql(progress) == saved
# Leave both names present for the first pass. Even a matching inode and
# hash cannot authorize retiring a second link that still exists.
for i, original in enumerate(extra):
    directory = books / ('Volume ' + str(1 + i//250))
    directory.mkdir(exist_ok=True)
    (directory / original.name).hardlink_to(original)
scan()
visible = "SELECT count(*) FROM source_files WHERE root_id='audiobooks' AND present"
assert sql(visible) == '2000' and sql(progress) == saved
assert sql(reviews) == '1000'
for original in extra:
    assert original.stat().st_nlink == 2
    original.unlink()
for _ in range(2):
    scan()
    assert sql(visible) == '1001' and sql(progress) == saved
    assert sql("SELECT count(DISTINCT media_item_id) FROM audiobook_chapter_sources") == '1001'
    assert sql("SELECT count(*) FROM admin_audit_events WHERE action='library.book_source_moved'") == '999'
    assert sql(reviews) == '0'
print('PASS interrupted review, two live links, verified moves, unchanged repeat, bookmark and chapter position')
