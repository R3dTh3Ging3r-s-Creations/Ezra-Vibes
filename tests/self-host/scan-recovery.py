"""Exercise a fresh, migrated QA Compose project with the generated media and no active worker."""
import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path

project = os.environ["COMPOSE_PROJECT_NAME"]
assert project.startswith("vibes-qa-")
compose = ["docker", "compose", "-p", project]
def run(*args):
    subprocess.run([*compose, *args], check=True)
def sql(statement):
    return subprocess.check_output([*compose, "exec", "-T", "db", "psql", "-XAtq",
        "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "vibes", "-c", statement], text=True).strip()
def wait_for(description, query, timeout=300):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if sql(query) == "t":
            return
        time.sleep(0.2)
    raise RuntimeError(description + ": " + sql("select root_id||' '||status||' '||coalesce(reason,'') from vibes_library_scans order by created_at desc limit 4"))
def submit(kind, request=None):
    roots = ["music","audiobooks"] if kind == "both" else [kind]
    arr = "ARRAY[" + ",".join("'" + r + "'" for r in roots) + "]"
    return sql(f"select vibes_submit_scan((select profile_id from vibes_auth.owner_binding),'{request or uuid.uuid4()}','{kind}',{arr},{arr})")
def finish(ids, status="finished"):
    wait_for(status, f"select bool_and(status='{status}') from vibes_library_scans where id=any('{ids}'::uuid[])")
    print(sql(f"select root_id,status,checked,added,updated,skipped,reason from vibes_library_scans where id=any('{ids}'::uuid[])"),flush=True)
def count(root):
    return sql(f"select count(*) from source_files where root_id='{root}' and present")
def counts(ids):
    return sql(f"select added||','||updated||','||skipped from vibes_library_scans where id=any('{ids}'::uuid[])")
music = Path(os.environ["VIBES_TEST_FIXTURE"]).resolve() / "music"
track = music / "01 - Vibes Fixture Track.mp3"
assert count("music") == "0"
for n in range(75):
    folder = music / f"aux-{n}"
    if not folder.exists():
        folder.mkdir()
        for i in range(1000):
            (folder / f"{i}.txt").touch(exist_ok=False)
album = music / "000-fixture"
album.mkdir(exist_ok=True)
if track.is_file():
    track.rename(album / track.name)
assert (album / track.name).is_file()
for n in range(64):
    shutil.copyfile(album / track.name, album / f"fixture-{n:02d}.mp3")
# Partial save must be visible before the crash, whereas the catalog stays empty.
key = uuid.uuid4()
first = submit("music", key)
assert submit("music", key) == submit("music") == first
run("up","-d","scan-worker")
wait_for("checkpoint", "select exists(select from portable_scan_files where root_id='music' and not published)")
run("kill","-s","SIGKILL","scan-worker")
assert count("music") == "0"
run("up","-d","scan-worker")
finish(first)
assert count("music") == "65" and counts(first) == "65,0,0"
assert submit("music",key) == first
books = submit("audiobooks")
finish(books)
assert count("audiobooks") == "1"
sql("""with p as (insert into playlists(id,owner_profile_id,name) select gen_random_uuid(),profile_id,'Scan QA' from vibes_auth.owner_binding returning id)
insert into playlist_items(id,playlist_id,media_item_id,position) select gen_random_uuid(),p.id,s.media_item_id,0 from p,source_files s where s.relative_path like '%fixture-00.mp3';
insert into audiobook_progress(profile_id,book_id,chapter_id,position_ms)
select profile_id,book_id,id,3210 from vibes_auth.owner_binding,audiobook_chapters order by id limit 1""")
statequery = """select media_item_id,book_id,chapter_id,position_ms from playlist_items cross join audiobook_progress
where exists (select 1 from source_files where source_files.media_item_id=playlist_items.media_item_id and present)"""
links = sql(statequery)
assert links.endswith("|3210")
both = submit("both")
finish(both)
assert sorted(counts(both).splitlines()) == ["0,0,1","0,0,65"]
# A new valid path, plus an existing file with changed tag bytes.
shutil.copyfile(album / track.name, album / "additional.mp3")
with open(album / track.name,"ab") as out:
    out.write(b"TAG" + b"Updated fixture".ljust(125,b"\0"))
changes=submit("music")
finish(changes)
assert counts(changes) == "1,1,64" and count("music") == "66"
offline=music.parent/"temporarily-detached"
album.rename(offline)
try:
    stopped=submit("music")
    finish(stopped,"stopped")
    assert count("music") == "66" and sql(statequery) == links
    assert sql(f"select resumable from vibes_library_scans where id=any('{stopped}'::uuid[])") == "t"
finally:
    offline.rename(album)
assert sql(f"select vibes_resume_scan((select profile_id from vibes_auth.owner_binding),(('{stopped}'::uuid[])[1]))") == "t"
finish(stopped)
assert count("music") == "66" and sql(statequery) == links
print("PASS checkpoint recovery, duplicate submission, unchanged, changed, new, unavailable directory, resume, playlist and audiobook offset",flush=True)
