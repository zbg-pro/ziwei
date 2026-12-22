#!/usr/bin/env bash
# 数据集更新入口（Windows 上直接用 node tools/update-data.mjs）
# 用法：./tools/update-data.sh --check | --all | 2027 2028 | --force 2027
set -euo pipefail
cd "$(dirname "$0")/.."
exec node tools/update-data.mjs "$@"