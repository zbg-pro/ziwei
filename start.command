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

echo "启动服务：http://localhost:$PORT （Ctrl+C 停止）"
exec "$NODE_BIN" server.mjs
