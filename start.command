#!/usr/bin/env bash
# 双击即可启动：先清掉占着 8787 的旧进程，再启动，自动开浏览器
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-8787}"

PIDS="$(lsof -ti tcp:"$PORT" 2>/dev/null)"
if [ -n "$PIDS" ]; then
  echo "端口 $PORT 已被占用，先结束：$PIDS"
  kill $PIDS 2>/dev/null
  for _ in 1 2 3 4 5 6; do
    sleep 0.6
    PIDS="$(lsof -ti tcp:"$PORT" 2>/dev/null)"
    [ -z "$PIDS" ] && break
  done
  if [ -n "$PIDS" ]; then
    echo "仍占用，强杀：$PIDS"
    kill -9 $PIDS 2>/dev/null
    sleep 0.5
    PIDS="$(lsof -ti tcp:"$PORT" 2>/dev/null)"
    [ -n "$PIDS" ] && { echo "端口 $PORT 仍被占用（$PIDS），请手动检查"; exit 1; }
  fi
  echo "旧进程已退出"
else
  echo "端口 $PORT 空闲"
fi

echo "启动服务：http://localhost:$PORT （Ctrl+C 停止）"
exec node server.mjs
