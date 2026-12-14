#!/usr/bin/env python3
# extractArchiveMinutes.py — decompress one day-archive, split the embedded
# minutes map into per-minute digest files (<HHMM>.json) via
# json.JSONDecoder().raw_decode (exact object boundaries, no marker guessing).
# Memory-heavy (~4-5GB) — run sequentially, market closed.
# Usage: python3 extractArchiveMinutes.py <YYYY-MM-DD>
import sys, os, json, gzip

date = sys.argv[1]
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
gz = os.path.join(ROOT, 'server', 'data', 'archives', 'dhan', f'{date}.json.gz')
outdir = os.path.join(ROOT, 'server', 'data', 'dhan', date)

if not os.path.exists(gz):
    print(f'no archive for {date}')
    sys.exit(1)

os.makedirs(outdir, exist_ok=True)
print(f'decompressing {gz} ...')
raw = gzip.open(gz, 'rb').read()
print(f'decompressed {len(raw)/1048576:.0f} MB')
text = raw.decode('utf-8')
del raw

# locate the minutes map: `"minutesIndex":[...]` then the object map follows
mi_at = text.find('"minutesIndex":')
if mi_at < 0:
    print('no minutesIndex in archive')
    sys.exit(1)

# skip the index array to reach the minutes map keys
probe = json.JSONDecoder()
idx_val, idx_end = probe.raw_decode(text, mi_at + len('"minutesIndex":'))
print(f'minutesIndex entries: {len(idx_val)}')

# the minutes map starts right after the index array: `, "0906": {...}`
dec = json.JSONDecoder()
written = 0
cursor = idx_end
for entry in idx_val:
    hhmm, ts = entry[0], entry[1]
    key_at = text.find(f'"{hhmm}":{{', cursor)
    if key_at < 0:
        print(f'  {hhmm}: key not found after cursor {cursor}')
        continue
    brace = text.find('{', key_at)
    try:
        snap, end = dec.raw_decode(text, brace)
    except json.JSONDecodeError as e:
        print(f'  {hhmm}: raw_decode failed: {e}')
        continue
    cursor = end
    if snap.get('date') != date:
        continue
    with open(os.path.join(outdir, f'{hhmm}.json'), 'w') as f:
        json.dump(snap, f)
    written += 1

print(f'wrote {written} minute files to {outdir}')
