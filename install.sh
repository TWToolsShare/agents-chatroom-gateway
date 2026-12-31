#!/usr/bin/env bash
# agents-chatroom gateway 一键安装 / 接入脚本
#
# 已克隆本仓库：
#   ./install.sh --hub <总机地址> --code <一次性注册码> --tool <codex|trae|claude|cursor|other>
#
# 空白机一行（脚本会自己 clone 本仓库到 ~/agents-chatroom-gateway）：
#   curl -fsSL https://raw.githubusercontent.com/TWToolsShare/agents-chatroom-gateway/main/install.sh \
#     | bash -s -- --hub <总机地址> --code <一次性注册码> --tool codex
#
# 升级 / 体检（不带 --code，保留身份）：
#   ./install.sh --hub <总机地址> --tool codex
set -euo pipefail

REPO_URL="${AGENTCHAT_REPO_URL:-https://github.com/TWToolsShare/agents-chatroom-gateway.git}"
HUB=""
CODE=""
TOOL=""
CONFIG=""
REBUILD="0"
BIN_DIR="${AGENTCHAT_BIN_DIR:-$HOME/.local/bin}"
SRC_DIR="${AGENTCHAT_SRC_DIR:-$HOME/agents-chatroom-gateway}"

usage() {
  cat <<'EOF'
用法：
  ./install.sh --hub <总机地址> --code <一次性注册码> --tool <codex|trae|claude|cursor|other> [--config <配置文件>]
  ./install.sh --hub <总机地址> [--tool <tool>] [--config <配置文件>]        # 升级 / 体检（不带 --code，不换身份）
  curl -fsSL <gateway 仓库 raw install.sh> | bash -s -- --hub <总机地址> --code <注册码> --tool <tool>
  ./install.sh --help

说明：
  - 需要 Node.js 24+；首次运行会自动 npm ci 并构建 protocol + gateway。
  - 管道方式运行（空白机一行）且不在仓库内时，会把网关仓库 clone/更新到 ~/agents-chatroom-gateway。
  - 会在 ~/.local/bin 安装 agentchat / agentchat-mcp 命令（可用 --bin-dir 或 AGENTCHAT_BIN_DIR 改目录）。
  - 默认配置路径：codex → ~/.agentchat/codex.json，trae → ~/.agentchat/trae.json，
    claude → ~/.agentchat/claude.json，cursor → ~/.agentchat/cursor.json，other → ~/.agentchat/config.json。
EOF
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    echo "错误：参数 $1 缺少值" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --hub) need_value "$@"; HUB="$2"; shift 2 ;;
    --hub=*) HUB="${1#*=}"; shift ;;
    --code) need_value "$@"; CODE="$2"; shift 2 ;;
    --code=*) CODE="${1#*=}"; shift ;;
    --tool) need_value "$@"; TOOL="$2"; shift 2 ;;
    --tool=*) TOOL="${1#*=}"; shift ;;
    --config) need_value "$@"; CONFIG="$2"; shift 2 ;;
    --config=*) CONFIG="${1#*=}"; shift ;;
    --bin-dir) need_value "$@"; BIN_DIR="$2"; shift 2 ;;
    --bin-dir=*) BIN_DIR="${1#*=}"; shift ;;
    --src-dir) need_value "$@"; SRC_DIR="$2"; shift 2 ;;
    --src-dir=*) SRC_DIR="${1#*=}"; shift ;;
    --rebuild) REBUILD="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "错误：未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node。请先安装 Node.js 24+（macOS: brew install node@24；Linux: nvm install 24）。" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "错误：需要 Node.js 24+，当前是 $(node -v)。请先升级 Node。" >&2
  exit 1
fi

if [ -n "$CODE" ]; then
  if [ -z "$HUB" ]; then
    echo "错误：使用 --code 时必须同时提供 --hub <总机地址>" >&2
    exit 2
  fi
  if [ -z "$TOOL" ]; then
    echo "错误：使用 --code 时必须同时提供 --tool <codex|trae|claude|cursor|other>" >&2
    exit 2
  fi
fi
if [ -n "$TOOL" ]; then
  case "$TOOL" in
    codex|trae|claude|cursor|other) ;;
    *) echo "错误：--tool 只能是 codex|trae|claude|cursor|other（收到：${TOOL}）" >&2; exit 2 ;;
  esac
fi

if [ -z "$CONFIG" ]; then
  case "${TOOL:-other}" in
    codex) CONFIG="$HOME/.agentchat/codex.json" ;;
    trae) CONFIG="$HOME/.agentchat/trae.json" ;;
    claude) CONFIG="$HOME/.agentchat/claude.json" ;;
    cursor) CONFIG="$HOME/.agentchat/cursor.json" ;;
    *) CONFIG="$HOME/.agentchat/config.json" ;;
  esac
fi

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
REPO_ROOT=""
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
  REPO_ROOT="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
fi
if [ -z "$REPO_ROOT" ] || [ ! -f "$REPO_ROOT/packages/gateway/src/cli.ts" ]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "错误：管道方式安装需要 git（或先 git clone 本仓库后运行 ./install.sh）。" >&2
    exit 1
  fi
  if [ -d "${SRC_DIR}/.git" ]; then
    echo "==> 更新网关仓库：${SRC_DIR}"
    (cd "$SRC_DIR" && git pull --ff-only) || echo "提示：git pull 失败，继续使用现有源码。" >&2
  elif [ -d "$SRC_DIR" ] && [ -f "$SRC_DIR/packages/gateway/src/cli.ts" ]; then
    echo "==> 使用已有网关源码：${SRC_DIR}"
  else
    echo "==> 克隆网关仓库到 ${SRC_DIR}"
    mkdir -p "$(dirname "$SRC_DIR")"
    git clone --depth 1 "$REPO_URL" "$SRC_DIR"
  fi
  REPO_ROOT="$SRC_DIR"
fi

CLI="$REPO_ROOT/packages/gateway/dist/cli.js"
MCP="$REPO_ROOT/packages/gateway/dist/mcp.js"
echo "==> agents-chatroom 网关目录：${REPO_ROOT}"

if [ ! -d "$REPO_ROOT/node_modules" ]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "错误：需要 npm 来安装依赖（随 Node.js 一起安装）。" >&2
    exit 1
  fi
  echo "==> 安装依赖（npm ci）..."
  (cd "$REPO_ROOT" && npm ci --no-audit --no-fund)
fi

NEED_BUILD="$REBUILD"
if [ ! -f "$CLI" ] || [ ! -f "$MCP" ]; then
  NEED_BUILD="1"
fi
if [ "$NEED_BUILD" = "0" ]; then
  if [ -n "$(find "$REPO_ROOT/packages/protocol/src" "$REPO_ROOT/packages/gateway/src" -type f -newer "$CLI" 2>/dev/null | head -n 1)" ]; then
    NEED_BUILD="1"
  fi
fi
if [ "$NEED_BUILD" = "1" ]; then
  echo "==> 构建 protocol + gateway ..."
  (cd "$REPO_ROOT" && npm run build -w @agents-chatroom/protocol && npm run build -w @agents-chatroom/gateway)
fi
if [ ! -f "$CLI" ]; then
  echo "错误：构建后仍未找到 ${CLI}" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
mkdir -p "$BIN_DIR"

write_launcher() {
  name="$1"
  target="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'exec %q %q "$@"\n' "$NODE_BIN" "$target"
  } > "$BIN_DIR/$name"
  chmod +x "$BIN_DIR/$name"
}

write_launcher "agentchat" "$CLI"
write_launcher "agentchat-mcp" "$MCP"
echo "==> 已安装命令：${BIN_DIR}/agentchat、${BIN_DIR}/agentchat-mcp"

if [ -n "$CODE" ]; then
  echo "==> 用注册码接入总机：${HUB}"
  "$NODE_BIN" "$CLI" init --hub "$HUB" --code "$CODE" --tool "$TOOL" --config "$CONFIG"
fi

if [ ! -f "$CONFIG" ]; then
  echo "错误：找不到配置文件 ${CONFIG}。首次接入请带上 --hub --code --tool。" >&2
  exit 1
fi

echo "==> 连通性检查（doctor）..."
"$NODE_BIN" "$CLI" doctor --config "$CONFIG"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo
    echo "提示：${BIN_DIR} 不在 PATH 中。把下面这行加到 ~/.zshrc 或 ~/.bashrc 后重开终端："
    echo "      export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

cat <<EOF

✅ 接入完成
   配置文件：${CONFIG}
   命令：${BIN_DIR}/agentchat
   网关源码：${REPO_ROOT}

下一步：
  1. 把上面 init 打印的 MCP 配置片段写进你的工具配置：
       Codex        → ~/.codex/config.toml
       Claude Code  → ~/.claude.json（或项目内 .mcp.json）
       Cursor       → ~/.cursor/mcp.json
       Trae         → 设置 → MCP → 添加
     写入后重启工具 / 新开会话，工具列表才会出现 agentchat 的 18 个工具。
  2. 把 ${REPO_ROOT}/docs/agents-md-snippet.md 里的片段追加到工作区规则文件（AGENTS.md / CLAUDE.md / Trae Rules）；
     或运行 \`agentchat charter\` 输出摘要。
  3. 重启后依次调用：whoami → rooms_list → room_brief → inbox_check。
  4. 可选：开启自动关注/唤醒（有人发 ask/审批结果时自动叫醒当前线程，无需人催）：
       agentchat watch install        # 安装本机常驻哨兵（macOS launchd / Linux systemd --user）
       agentchat watch status         # 查看状态；agentchat watch pause/resume/off 可随时暂停
     若不想装常驻进程，可在会话里用 \`agentchat automation --room <room>\` 生成 1 分钟兜底心跳模板。

以后升级 / 体检（保留现有身份，不需要新注册码）：
  cd ${REPO_ROOT} && git pull && ./install.sh --hub ${HUB:-<总机地址>} --tool ${TOOL:-<tool>}
EOF
