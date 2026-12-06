#!/usr/bin/env bash
# 补下新年份数据（数据集每年更新一次，2027 年后按需跑）
# 用法： ./tools/update-data.sh --all      # 首次安装：下 1950 .. 今年全部
#        ./tools/update-data.sh            # 补齐 2027 .. 当前年份
#        ./tools/update-data.sh 2027 2028
set -euo pipefail
FORCE=0
ALL=0
args=()
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --all) ALL=1 ;;
    *) args+=("$a") ;;
  esac
done
set -- "${args[@]:-}"
cd "$(dirname "$0")/.."
TAG="${TAG:-v4.0-13d}"   # 可用 TAG=v4.1 ./tools/update-data.sh 覆盖
BASE="https://github.com/Renhuai123/ziwei-doushu/releases/download/${TAG}"
mkdir -p data
if [ $# -gt 0 ]; then years=("$@"); elif [ "$ALL" = 1 ]; then
  years=(); for ((y=1950; y<=$(date +%Y); y++)); do years+=("$y"); done
else
  last=$(ls data/year-*.jsonl.zst 2>/dev/null | sed 's/.*year-//;s/\.jsonl\.zst//' | sort -n | tail -1)
  last=${last:-2026}
  years=(); for ((y=last+1; y<=$(date +%Y); y++)); do years+=("$y"); done
fi
for y in "${years[@]}"; do
  f="data/year-${y}.jsonl.zst"
  if [ "$FORCE" -eq 0 ] && [ -s "$f" ] && zstd -tq "$f" 2>/dev/null; then echo "$y 已存在且校验通过"; continue; fi
  echo "↓ $y"
  [ "$FORCE" -eq 1 ] && rm -f "$f"
  if curl -sSL --retry 3 -C - -o "$f" "${BASE}/year-${y}.jsonl.zst"; then
    exp=$(python3 - "$y" "$f" <<'EOF'
import json,sys,hashlib
y,f=sys.argv[1],sys.argv[2]
m=json.load(open('data/MANIFEST.json'))
it=next((x for x in m['files'] if x['year']==int(y)),None)
if not it: print('no-manifest'); raise SystemExit
h=hashlib.sha256(open(f,'rb').read()).hexdigest()
print('sha-ok' if h==it['sha256'] else 'sha-bad:'+h[:8])
EOF
)
      if zstd -tq "$f" 2>/dev/null; then echo "$y ok $(wc -c <"$f") [$exp]"; else echo "$y 校验失败，删除重下"; rm -f "$f"; fi
  else echo "$y 下载失败（该年份可能尚未发布）"; rm -f "$f"; fi
done
