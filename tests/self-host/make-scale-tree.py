"""Create a synthetic million-entry subtree in a new empty destination."""
import argparse
from pathlib import Path
import struct
import wave

p = argparse.ArgumentParser(description=__doc__)
p.add_argument("destination", type=Path)
p.add_argument("--folders", type=int, default=1000)
p.add_argument("--entries", type=int, default=1000, help="files per folder, including one generated WAV")
args = p.parse_args()
if not 0 < args.folders <= 4000 or not 0 < args.entries <= 4000:
    p.error("Choose 1–4000 folders and 1–4000 entries per folder")
args.destination.mkdir()
for i in range(args.folders):
    directory = args.destination / f"album-{i:05}"
    directory.mkdir()
    with wave.open(str(directory / "fixture.wav"), "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", ""))
        wav.writeframes(struct.pack("<h", i + 1) * 800)
    for j in range(1, args.entries):
        (directory / f"marker-{j:05}.txt").touch(exist_ok=False)
print(f"{args.folders} WAVs, {args.folders * (args.entries - 1)} marker files, {args.folders} subdirectories")
