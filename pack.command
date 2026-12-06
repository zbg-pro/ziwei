#!/usr/bin/env bash
# 打包成可以整个拷到另一台电脑的压缩包
# 用法：./pack.command          → ~/IdeaProjects/dist/ziwei-workbench-<日期>.tar.gz
#      ./pack.command --zip    → 同时出 .zip（给 Windows 用）
cd "$(dirname "$0")" || exit 1
ROOT="$(cd .. && pwd)"
STAMP="$(date +%Y%m%d)"
OUT="$ROOT/dist"
NAME="ziwei-workbench-$STAMP"
TMP="$OUT/$NAME"
mkdir -p "$TMP"

echo "收集程序…"
rsync -a --delete-excluded \
  --exclude 'data/.cache' --exclude '.DS_Store' --exclude '*.log' \
  "$ROOT/ziwei-local/" "$TMP/ziwei-local/"

echo "收集数据与工具…"
mkdir -p "$TMP/ziwei-doushu"
rsync -a --exclude '.cache' --exclude '.DS_Store' \
  "$ROOT/ziwei-doushu/data" "$ROOT/ziwei-doushu/tools" "$TMP/ziwei-doushu/" 2>/dev/null
for f in MANIFEST.json README.md; do
  [ -f "$ROOT/ziwei-doushu/$f" ] && cp "$ROOT/ziwei-doushu/$f" "$TMP/ziwei-doushu/"
done

cat > "$TMP/安装说明.txt" <<'TXT'
紫微斗数本地台 · 离线工作台
================================
一、另一台电脑要装什么（只需两样）
1) Node.js 18 或更高：https://nodejs.org/  （选 LTS 版，装完 node -v 能看到版本号即可）
2) zstd（解压数据用，不装只是出不了 13 维原文解读）
   macOS：  brew install zstd
   Ubuntu/Debian： sudo apt install zstd
   Windows：把 zstd.exe（单文件，https://github.com/facebook/zstd/releases 下 zstd-v1.5.x-win64.zip）
            放到 ziwei-local 目录里，start.bat 会自动用；或放进 PATH。
   不想装 zstd 也行：首次启动后跑一次 ziwei-doushu/tools/update-data.sh 会提示需要它，
   也可以只用「排盘 / 八字 / 六爻 / 测字 / 合盘」这些不需要数据的功能。

二、启动
macOS：   双击 ziwei-local/start.command（首次可能要在「系统设置-隐私与安全」里允许）
Linux：   cd ziwei-local && ./start.sh
Windows： 双击 ziwei-local/start.bat
浏览器会自动打开 http://localhost:8787 ，没开就手动敲这个地址。

三、目录说明
ziwei-local/        程序（已含 node_modules，不用再 npm install）
ziwei-doushu/data/  13 维解读数据集，77 个 year-*.jsonl.zst 共约 166MB
ziwei-doushu/tools/ 数据更新与命令行查询工具

四、注意
- 数据压缩包共约 166MB，解压后是 56GB 的原始文本，但程序是「流式读取」的，
  磁盘上永远只占这 166MB，不会解压到硬盘。
- 只在这台电脑本地跑，监听 127.0.0.1，不对外网开放，不需要联网。
- 不需要联网即可排盘出解读；不联网也能用 AI 解读（如果你本机装了 Ollama）。
TXT

echo "打包 tar.gz…"
tar -C "$OUT" -czf "$OUT/$NAME.tar.gz" "$NAME"
SIZE_TAR="$(du -h "$OUT/$NAME.tar.gz" | cut -f1)"

if [ "$1" = "--zip" ]; then
  echo "打包 zip（Windows 用）…"
  (cd "$OUT" && zip -qr "$NAME.zip" "$NAME")
  SIZE_ZIP="$(du -h "$OUT/$NAME.zip" | cut -f1)"
fi

rm -rf "$TMP"
echo
echo "完成："
echo "  $OUT/$NAME.tar.gz  ($SIZE_TAR)"
[ -n "$SIZE_ZIP" ] && echo "  $OUT/$NAME.zip     ($SIZE_ZIP)"
echo
echo "拷到另一台电脑后：解压 → 按里面的「安装说明.txt」装 Node/zstd → 双击对应启动脚本。"
