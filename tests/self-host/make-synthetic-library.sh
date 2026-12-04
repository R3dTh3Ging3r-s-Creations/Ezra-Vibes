#!/usr/bin/env bash
# Generated tones only. Does not read or import any library media.
set -euo pipefail
if [ "$#" -ne 1 ]; then echo "Usage: $0 NEW_FIXTURE_DIRECTORY" >&2; exit 2; fi
out=$1
umask 022
mkdir -- "$out" # refuse existing paths
mkdir -- "$out/music" "$out/audiobooks"
cat > "$out/book-metadata.txt" <<'META'
;FFMETADATA1
title=Vibes Test Book
album=Vibes Test Book
artist=Vibes Fixture Author
genre=Audiobook
[CHAPTER]
TIMEBASE=1/1000
START=0
END=12000
title=Test chapter one
[CHAPTER]
TIMEBASE=1/1000
START=12000
END=24000
title=Test chapter two
META
ffmpeg -nostdin -hide_banner -loglevel error -n -f lavfi -i 'sine=frequency=440:duration=6' \
  -c:a libmp3lame -metadata title='Vibes Fixture Track' -metadata artist='Vibes Fixture Artist' \
  -metadata album='Vibes Fixture Album' -metadata track=1 "$out/music/01 - Vibes Fixture Track.mp3"
ffmpeg -nostdin -hide_banner -loglevel error -n -f lavfi -i 'sine=frequency=523.25:duration=24' \
  -f ffmetadata -i "$out/book-metadata.txt" -map 0:a -map_metadata 1 -map_chapters 1 \
  -c:a aac -b:a 64k "$out/audiobooks/Vibes Fixture Book.m4b"
