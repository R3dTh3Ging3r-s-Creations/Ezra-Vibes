"""Verify grouping of two generated files and persistence of an existing chapter offset."""
import os
import subprocess
import uuid
import time
from pathlib import Path
project = os.environ["COMPOSE_PROJECT_NAME"]
assert project.startswith("vibes-qa-")
def sql(q):
    return subprocess.check_output(["docker","compose","-p",project,"exec","-T","db","psql","-XAtq",
        "-v","ON_ERROR_STOP=1","-U","postgres","-d","vibes","-c",q],text=True).strip()
def scan():
    job = sql("select (vibes_submit_scan(profile_id,gen_random_uuid(),'audiobooks',array['audiobooks'],array['audiobooks']))[1] from vibes_auth.owner_binding")
    until=time.monotonic()+120
    while time.monotonic()<until:
        status=sql(f"select status||'|'||coalesce(reason,'') from vibes_library_scans where id='{job}'")
        if status=='finished|':
            return sql(f"select added,updated,skipped from vibes_library_scans where id='{job}'")
        assert not status.startswith('stopped'),status
        time.sleep(0.3)
    raise TimeoutError(job)
books = Path(os.environ["VIBES_TEST_FIXTURE"])/"audiobooks"
assert (books/"Vibes Fixture Book.m4b").is_file()
saved = "select book_id,chapter_id,position_ms from audiobook_progress order by book_id,chapter_id"
original=sql(saved)
assert original.endswith("|3210")
name="Multipart fixture "+uuid.uuid4().hex[:8]
folder=books/name
folder.mkdir()
for part in (1,2):
    subprocess.run(["ffmpeg","-nostdin","-loglevel","error","-n","-f","lavfi","-i",f"sine=frequency={600+part}:duration=2",
        "-c:a","libmp3lame","-metadata",f"album={name}","-metadata","artist=QA Narrator","-metadata",f"track={part}",
        "-metadata",f"title=Chapter {part}",str(folder/f"{part:02d}.mp3")],check=True)
print("multipart added, updated, skipped",scan(),flush=True)
assert sql(f"select count(distinct a.id),count(c.id) from audiobooks a join audiobook_chapters c on c.book_id=a.id where a.title='{name}'")=="1|2"
assert scan()=="0|0|3" and sql(saved)==original
print("PASS two separate files grouped as one book with two chapters and original offset survived")
