#!/bin/bash
# podstudy → Obsidian 書き出し係を、この Mac に登録する（10分おきに自動で動く）
#   bash mac/obsidian-export/install.sh            … 登録（2回目以降は設定の作り直し）
#   bash mac/obsidian-export/install.sh uninstall  … 自動実行をやめる（設定とパスワードも消す）
# メールアドレスとパスワードは Mac の入力画面で聞く。パスワードはキーチェーンに保存し、ファイルには書かない。
set -euo pipefail
LABEL=com.podstudy.obsidian-export
SERVICE=podstudy-obsidian
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Library/Application Support/podstudy-obsidian"
CONFIG="$APP_DIR/config.json"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
GUI="gui/$(id -u)"

ask() { # ask "質問" "初期値" [hidden]
  local hidden=""; [ "${3:-}" = hidden ] && hidden="with hidden answer"
  osascript -e "text returned of (display dialog \"$1\" default answer \"$2\" $hidden with title \"podstudy → Obsidian\")" 2>/dev/null
}

if [ "${1:-}" = uninstall ]; then
  launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  if [ -f "$CONFIG" ]; then
    EMAIL=$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("email",""))' "$CONFIG")
    [ -n "$EMAIL" ] && security delete-generic-password -s "$SERVICE" -a "$EMAIL" >/dev/null 2>&1 || true
  fi
  rm -rf "$APP_DIR"
  echo "自動実行をやめました。Obsidian に書き出したファイルはそのまま残っています。"
  exit 0
fi

mkdir -p "$APP_DIR"
OLD_EMAIL=""
[ -f "$CONFIG" ] && OLD_EMAIL=$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("email",""))' "$CONFIG")
EMAIL=$(ask "podstudy のメールアドレス（アプリのログインと同じもの）" "$OLD_EMAIL") || { echo "やめました"; exit 1; }
[ -n "$EMAIL" ] || { echo "メールアドレスが空です"; exit 1; }
PW=$(ask "podstudy のパスワード（Mac のキーチェーンに保存します）" "" hidden) || { echo "やめました"; exit 1; }
[ -n "$PW" ] || { echo "パスワードが空です"; exit 1; }
security add-generic-password -U -s "$SERVICE" -a "$EMAIL" -l "podstudy → Obsidian" -w "$PW"
unset PW

# 設定ファイル（書き出し先はここで変えられる。既にあれば書き出し先はそのまま）
/usr/bin/python3 - "$CONFIG" "$EMAIL" <<'PY'
import json, os, sys
p, email = sys.argv[1], sys.argv[2]
vault = os.path.expanduser('~/Documents/Obsidian Vault/04_ポッドキャスト')
cfg = {'transcripts_dir': os.path.join(vault, '文字起こし'), 'materials_dir': os.path.join(vault, '教材')}
try:
    cfg.update(json.load(open(p, encoding='utf-8')))
except (OSError, ValueError):
    pass
cfg['email'] = email
json.dump(cfg, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
PY

# 小さな Mac アプリに包む（macOS は、裏で動くプログラムが「書類」フォルダに触るのを止めるため。
# このアプリとして初回に「書類フォルダへのアクセス」を聞かれるので、「許可」を押す）
APP="$APP_DIR/podstudy-obsidian.app"
rm -rf "$APP"
osacompile -o "$APP" -e "do shell script \"/usr/bin/python3 \" & quoted form of \"$HERE/export.py\" & \" >/dev/null 2>&1 || true\""
/usr/libexec/PlistBuddy -c 'Add :LSUIElement bool true' "$APP/Contents/Info.plist"   # Dock に出さない
codesign --force -s - "$APP" 2>/dev/null

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/open</string><string>-g</string><string>-j</string><string>$APP</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/podstudy-obsidian.err.log</string>
</dict>
</plist>
PL
launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
launchctl bootstrap "$GUI" "$PLIST"
echo "登録しました。10分おきに書き出します（初回は「書類フォルダへのアクセス」を聞かれるので許可してください）。記録：~/Library/Logs/podstudy-obsidian.log"
echo "書き出し先を変えるとき：$CONFIG の transcripts_dir / materials_dir を書き換える"
