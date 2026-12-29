"""Exercise limit and resume after scan-recovery.py, in its disposable stack."""
import os
import subprocess
import time
import uuid

project = os.environ["COMPOSE_PROJECT_NAME"]
assert project.startswith("vibes-qa-")
def cmd(*args, limit=None):
    env = dict(os.environ)
    if limit is not None:
        env['VIBES_SCAN_MAX_ENTRIES'] = str(limit)
    return subprocess.check_output(["docker","compose","-p",project,*args],env=env,text=True).strip()
def sql(q):
    return cmd("exec","-T","db","psql","-XAtq","-v","ON_ERROR_STOP=1","-U","postgres","-d","vibes","-c",q)
def wait(job, expected):
    until=time.monotonic()+120
    while time.monotonic()<until:
        status=sql(f"select status from vibes_library_scans where id='{job}'")
        if status == expected:
            return
        if status in ("finished","stopped"):
            raise AssertionError(status)
        time.sleep(0.4)
    raise TimeoutError(job)
def state():
    return sql("select (select count(*) from source_files where present),(select media_item_id from playlist_items limit 1),(select position_ms from audiobook_progress limit 1)")
before = state()
assert before.endswith("|3210")
try:
    cmd("up","-d","scan-worker",limit=50000)
    request=uuid.uuid4()
    job=sql(f"select (vibes_submit_scan(profile_id,'{request}','music',array['music'],array['music']))[1] from vibes_auth.owner_binding")
    wait(job,"stopped")
    result=sql(f"select resumable,reason from vibes_library_scans where id='{job}'")
    assert result.startswith("t|") and "limit" in result.lower(),result
    assert before == state()
finally:
    cmd("up","-d","scan-worker",limit=250000)
assert sql(f"select vibes_resume_scan(profile_id,'{job}') from vibes_auth.owner_binding")=="t"
wait(job,"finished")
assert before==state()
print("PASS 50,000-entry cap stopped without catalog changes; same job resumed at 250,000")
