#!/usr/bin/env bash
# Certd 仓库内离线备份校验 CLI 入口（非独立发行版）：
# - 依赖本仓库 certd-server 源码或 dist 构建产物，以及其 Node 依赖（未构建时回退 ts-node/esm）。
# - 不需要启动 Certd 服务、不需要连接数据库，但不能脱离本仓库单独分发。
# - 独立发行版 CLI 与公开 CDBK 格式规范为后续工作，详见 PR 说明。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
SERVER_DIR="$REPO_ROOT/packages/ui/certd-server"
CLI_JS="$SERVER_DIR/dist/modules/db/backup/backup-cli.js"
CLI_TS="$SERVER_DIR/src/modules/db/backup/backup-cli.ts"

if [[ -f "$CLI_JS" ]]; then
  exec node "$CLI_JS" "$@"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未找到 node，无法运行备份校验工具" >&2
  exit 1
fi

if [[ ! -f "$CLI_TS" ]]; then
  echo "错误: 未找到备份校验工具源码: $CLI_TS" >&2
  exit 1
fi

cd "$SERVER_DIR"
exec node --no-warnings --loader ts-node/esm "$CLI_TS" "$@"
