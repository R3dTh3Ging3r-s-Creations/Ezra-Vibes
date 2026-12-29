"""Link an AcoustID account from a private operator terminal. No media access."""
import argparse
from datetime import datetime, timezone
from http.client import HTTPSConnection, HTTPException
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlencode

from identify import key


def api(action, application, user=None):
    headers = {'Acoustid-App-Key': application, 'User-Agent': 'Ezra-Vibes/0.9.0',
               'Content-Type': 'application/x-www-form-urlencoded'}
    fields = {'format': 'json'}
    if user:
        headers['Acoustid-User-Key'] = user
    else:
        fields['device'] = 'Ezra Vibes music identification'
    conn = HTTPSConnection('api.acoustid.org', timeout=15)
    try:
        conn.request('POST', '/v2/user/' + action, urlencode(fields), headers)
        res = conn.getresponse()
        raw = res.read(65537)
        if not 200 <= res.status < 300 or len(raw) > 65536:
            raise SystemExit(f'AcoustID linking unavailable (HTTP {res.status}).')
        result = json.loads(raw)
        if result.get('status') != 'ok':
            raise SystemExit('AcoustID refused the link operation.')
        return result
    finally:
        conn.close()


def deadline(value):
    when = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if when.tzinfo is None:
        raise ValueError('Missing expiry timezone')
    return when.timestamp()


def link(application, destination, *, check=False):
    if destination.parent.stat().st_uid != os.geteuid() or destination.parent.stat().st_mode & 0o077:
        raise ValueError('Private directory required')
    if check or destination.exists():
        user = key(destination)
    else:
        reply = api('request_link', application)['user']
        code = reply['link']['code']
        if not re.fullmatch(r'[A-Za-z0-9-]{5,32}', code):
            raise ValueError('Invalid approval code')
        expires = deadline(reply['link']['expires'])
        if expires <= time.time() or not re.fullmatch(r'[A-Za-z0-9_-]{8,128}', reply['apikey']):
            raise ValueError('Invalid link response')
        user = reply['apikey']
        # Never overwrite a previously linked account, even on concurrent starts.
        with os.fdopen(os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'w') as out:
            out.write(user)
            out.flush()
            os.fsync(out.fileno())
        print('Approve at https://acoustid.org/link?code=' + code, flush=True)
        print('Expires', datetime.fromtimestamp(expires, timezone.utc).isoformat(), flush=True)
        time.sleep(5)
    while True:
        status = api('link_status', application, user)['key']
        state = status['state']
        if state == 'approved':
            print('AcoustID account connection approved.')
            return True
        if state in ('expired','revoked','declined','unknown'):
            print('AcoustID connection is ' + state + '. Remove the inactive file before starting a new link.')
            return False
        if state != 'pending':
            raise ValueError('Unexpected link status')
        remaining = deadline(status['expires']) - time.time()
        if check or remaining < 5:
            print('AcoustID connection pending. Check the link status after approval.')
            return False
        time.sleep(5)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--application', type=Path, required=True)
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--check', action='store_true', help='Check once without requesting a new link')
    args = parser.parse_args()
    try:
        sys.exit(0 if link(key(args.application), args.destination, check=args.check) else 1)
    except (OSError, HTTPException, ValueError, TypeError, AttributeError, KeyError):
        sys.exit('Check the connection, private file permissions and provider availability. Keep any pending key and retry with --check.')
