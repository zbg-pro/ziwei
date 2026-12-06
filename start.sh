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

if ! command -v node >/dev/null 2>&1; then
  echo "没找到 node。先装 Node.js 18+：https://nodejs.org  （或 brew install node / apt install nodejs）"
  exit 1
fi
NODE_V="$(node -v)"
echo "Node $NODE_V"
if ! node -e 'process.exit(process.versions.node.split(".")[0] >= 18 ? 0 : 1)' 2>/dev/null; then
  echo "Node 版本过低（需要 18+），当前 $NODE_V"
  exit 1
fi
command -v zstd >/dev/null 2>&1 || echo "⚠ 没找到 zstd：能排盘但不能出 13 维原文解读（brew install zstd / apt install zstd）"

echo "启动服务：http://localhost:$PORT （Ctrl+C 停止）"
exec node server.mjs
