#!/usr/bin/env bash
# Linux / macOS 通用启动：先清掉占端口的旧进程，再启动
# 用法：./start.sh        正常启动
#      NO_OPEN=1 ./start.sh  不自动开浏览器
#      PORT=8788 ./start.sh  换端口
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-8787}"

kill_port() {
  local pids=""
  if command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -ti tcp:"$PORT" 2>/dev/null)"
  elif command -v fuser >/dev/null 2>&1; then
    pids="$(fuser -n tcp "$PORT" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$')"
  elif command -v ss >/dev/null 2>&1; then
    pids="$(ss -lptn "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2)"
  fi
  [ -z "$pids" ] && return 1
  echo "端口 $PORT 被占用，先结束：$pids"
  kill $pids 2>/dev/null
  for _ in 1 2 3 4 5 6; do
    sleep 0.5
    alive=""
    for p in $pids; do kill -0 "$p" 2>/dev/null && alive="$alive $p"; done
    [ -z "$alive" ] && return 0
  done
  echo "仍占用，强杀：$pids"
  kill -9 $pids 2>/dev/null
  sleep 0.5
  for p in $pids; do kill -0 "$p" 2>/dev/null && { echo "端口 $PORT 仍被占用（$p），请手动检查"; exit 1; }; done
  return 0
}

kill_port && echo "旧进程已退出" || echo "端口 $PORT 空闲"

# 选一个支持 node:sqlite 的 Node（≥ 22.5）。PATH 里是旧版也行，会自动挑新版
pick_node() {
  for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.nvm/versions/node"/*/bin/node; do
    [ -x "$c" ] || continue
    v="$("$c" -p 'process.versions.node' 2>/dev/null)" || continue
    major="${v%%.*}"; minor="$(echo "$v" | cut -d. -f2)"
    if [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 5 ]; }; then
      echo "$c"; return 0
    fi
  done
  return 1
}
if ! NODE_BIN="$(pick_node)"; then
  echo "找到的 Node 都太旧（需要 ≥ 22.5，因为预测台用 node:sqlite）："
  for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && echo "  $c → $("$c" -v 2>/dev/null)"
  done
  echo "装法：brew install node   或   curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24"
  echo "（排盘/八字/六爻/测字在旧版 Node 上也能跑，只是预测台会关掉）"
  exit 1
fi
NODE_V="$("$NODE_BIN" -v)"
echo "Node $NODE_V（$NODE_BIN）"

command -v zstd >/dev/null 2>&1 || echo "⚠ 没找到 zstd：能排盘但不能出 13 维原文解读（brew install zstd / apt install zstd）"

echo "启动服务：http://localhost:$PORT （Ctrl+C 停止）"
exec "$NODE_BIN" server.mjs
