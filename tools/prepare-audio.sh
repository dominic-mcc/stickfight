#!/usr/bin/env bash
# Trims the source voice clips to the exact segments the game uses.
#
# Doing the cut here rather than with an offset at playback time matters:
# decodeAudioData expands the WHOLE file into float32 PCM in memory, so shipping
# the untrimmed 37.9s death clip would cost ~29MB of RAM to play 27s of it, plus
# 280KB of download for audio that is never heard.
#
# Fades are not cosmetic — cutting mid-waveform produces an audible click.
#
#   whengetkilled.mp3    37.9s  ->  from 11s to end   (player death)
#   whenkillmonster.mp3   4.1s  ->  first 3s          (monster kill)
set -euo pipefail
cd "$(dirname "$0")/.."

SRC=audio-src
OUT=public/audio
mkdir -p "$OUT"

# Player death: start at 11s, gentle fade in, long tail fade so it resolves
# under the game-over screen instead of stopping dead.
ffmpeg -v error -y -ss 11.0 -i "$SRC/whengetkilled.mp3" \
  -af "afade=t=in:st=0:d=0.04,afade=t=out:st=26.4:d=0.45" \
  -c:a libmp3lame -b:a 160k "$OUT/player_death.mp3"

# Monster kill: first 3s. The fade-out is essential — the clip continues past
# 3s, so a hard cut pops on every single kill.
ffmpeg -v error -y -t 3.0 -i "$SRC/whenkillmonster.mp3" \
  -af "afade=t=in:st=0:d=0.015,afade=t=out:st=2.82:d=0.18" \
  -c:a libmp3lame -b:a 160k "$OUT/monster_kill.mp3"

for f in "$OUT"/player_death.mp3 "$OUT"/monster_kill.mp3; do
  d=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f")
  printf '  %-34s %6.2fs  %6sKB\n' "$f" "$d" "$(( $(stat -f%z "$f") / 1024 ))"
done
