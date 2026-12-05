#!/bin/bash
# NAS に置く docker-compose.yml を作る（メールアドレスとパスワードはここで入力。画面にもログにも残さない）
# 使い方：ターミナルで  bash nas/worker/make-compose.sh
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p deploy
if [ "${GUI:-}" = 1 ]; then
  # Mac の入力画面で聞く（パスワードは ● で隠れる）
  ask() { osascript -e "text returned of (display dialog \"$1\" default answer \"\" $2 with title \"podstudy NAS 設定\" buttons {\"キャンセル\", \"OK\"} default button \"OK\" cancel button \"キャンセル\")"; }
  EMAIL=$(ask "podstudy（tangocho）にログインするメールアドレス" "")
  PASS=$(ask "podstudy（tangocho）のパスワード" "with hidden answer")
else
  read -r -p "podstudy のメールアドレス: " EMAIL
  read -r -s -p "podstudy のパスワード（入力しても表示されません）: " PASS; echo
fi
[ -n "$EMAIL" ] && [ -n "$PASS" ] || { echo "メールアドレスかパスワードが空です"; exit 1; }
# YAML の文字列として安全に書く（' は ''、Docker が変数と誤解する $ は $$ にする）
q() { printf "'%s'" "$(printf '%s' "$1" | sed -e "s/'/''/g" -e 's/\$/$$/g')"; }
umask 077
cat > deploy/docker-compose.yml <<YAML
# podstudy NAS 文字起こし係（Container Manager の「プロジェクト」で使う）
# このファイルにはパスワードが入っています。GitHub などに置かないこと。
services:
  worker:
    image: podstudy-nas:1
    container_name: podstudy-nas
    restart: unless-stopped        # NAS が朝に起動したら自動で動き出す
    mem_limit: 700m                # photo-app のメモリを取りすぎない
    volumes:
      - ./data:/data               # mp3・本文・ログ・途中経過
    environment:
      TZ: JST-9
      INTERVAL_MINUTES: '30'
      WHISPER_MODEL: base.en
      SUPABASE_URL: https://disfgytjjflnlowywess.supabase.co
      SUPABASE_ANON_KEY: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRpc2ZneXRqamZsbmxvd3l3ZXNzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODIwMzIwNTUsImV4cCI6MjA5NzYwODA1NX0.E87A1J1BtMK9FHzYTjTZhy2QgjXW8WzzTMp1yNP0g1w
      PODSTUDY_EMAIL: $(q "$EMAIL")
      PODSTUDY_PASSWORD: $(q "$PASS")
YAML
echo "作りました: $(pwd)/deploy/docker-compose.yml"
