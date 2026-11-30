#!/bin/sh
# Writes the harness's optional test clips into ./clips (git-ignored):
#   sine.wav   20 s of 1 kHz sine (hear any gap or click at a join)
#   clicks.wav 20 s of a 10 Hz click track (hear a skipped or doubled click)
#   tone.mp4   20 s of a counting test pattern with a 1 kHz tone (check the video swap)
# Then open the harness, pick "file" and enter ./clips/<name>.
set -eu
cd "$(dirname "$0")"
mkdir -p clips
ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=1000:sample_rate=48000:duration=20" -ac 2 clips/sine.wav
ffmpeg -loglevel error -y -f lavfi -i "aevalsrc='if(lt(mod(t,0.1),0.002),0.8,0)':s=48000:d=20" -ac 2 clips/clicks.wav
ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=640x360:rate=30:duration=20" \
  -f lavfi -i "sine=frequency=1000:sample_rate=48000:duration=20" \
  -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac -b:a 128k -shortest -movflags +faststart clips/tone.mp4
echo "clips written to $(pwd)/clips"
