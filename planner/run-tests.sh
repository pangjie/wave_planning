#!/usr/bin/env bash
# 全量前端回归入口：产物一致性 + 全部 Node 测试，缺一即失败。
# 测试使用仓库内 fixture、随机回环端口和临时 Chrome profile，不读取 ~/Downloads。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$HERE"

python3 build.py --check

for test_file in test-*.js; do
  case "$test_file" in
    test-helpers.js) continue ;;
  esac
  echo "== $test_file =="
  node "$test_file"
done

echo "前端全量回归通过"
