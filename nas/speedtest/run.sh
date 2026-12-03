#!/bin/sh
# 速度テスト：BBC Global News Podcast の最新回を取得し、
# 最初の5分を2つのモデル（base.en / small.en）で文字にして、時間とメモリを測る。
# 結果は /out/result.txt（NAS の podstudy/speedtest/ フォルダ）に書く。
set -eu
OUT=/out
MODELS="${MODELS:-base.en small.en}"
SECONDS_TO_TEST="${SECONDS_TO_TEST:-300}"
THREADS="${THREADS:-4}"
mkdir -p "$OUT/models"
log() { echo "$*" | tee -a "$OUT/result.txt"; }
: > "$OUT/result.txt"
log "=== podstudy 文字起こし速度テスト $(date '+%Y-%m-%d %H:%M') ==="
log "CPU: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2)"
log "AVX あり?: $(grep -qw avx /proc/cpuinfo && echo はい || echo いいえ)"
log "空きメモリ: $(awk '/MemAvailable/{printf "%d MB", $2/1024}' /proc/meminfo)"

# 1) Apple の公開情報から最新回の mp3 を見つける（Global News Podcast）
URL=$(curl -fsS 'https://itunes.apple.com/lookup?id=135067274&entity=podcastEpisode&limit=1' | python3 -c '
import json,sys
r=[x for x in json.load(sys.stdin)["results"] if x.get("kind")=="podcast-episode"][0]
print(r["episodeUrl"]); print(r["trackName"], file=sys.stderr)' 2>"$OUT/title.txt")
log "回: $(cat "$OUT/title.txt")"
curl -fsSL -o "$OUT/episode.mp3" "$URL"
ffmpeg -hide_banner -loglevel error -y -i "$OUT/episode.mp3" -t "$SECONDS_TO_TEST" -ar 16000 -ac 1 -c:a pcm_s16le "$OUT/sample.wav"
log "テストの長さ: ${SECONDS_TO_TEST} 秒"

# 2) モデルごとに文字にして、時間と最大メモリを測る
for m in $MODELS; do
  f="$OUT/models/ggml-$m.bin"
  [ -s "$f" ] || curl -fsSL -o "$f" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$m.bin"
  start=$(date +%s)
  /usr/bin/time -f '%M' -o "$OUT/mem.txt" \
    whisper-cli -m "$f" -f "$OUT/sample.wav" -t "$THREADS" -l en -otxt -of "$OUT/sample-$m" >/dev/null 2>"$OUT/whisper-$m.log"
  sec=$(( $(date +%s) - start ))
  mem=$(( $(tail -1 "$OUT/mem.txt") / 1024 ))
  log ""
  log "[$m] かかった時間: ${sec} 秒 / 最大メモリ: ${mem} MB"
  log "  → 30分の回なら約 $(( sec * 1800 / SECONDS_TO_TEST / 60 )) 分の見込み"
  log "  書き出し（最初の3行）:"
  head -3 "$OUT/sample-$m.txt" | sed 's/^/    /' | tee -a "$OUT/result.txt"
done
rm -f "$OUT/episode.mp3" "$OUT/mem.txt" "$OUT/sample.wav"
log ""
log "=== 終わり ==="
