#!/usr/bin/env bash
# Install this repo's pi config into ~/.pi/agent (symlinks) and set up packages + OCR venv.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BEACON_DATA="$HOME/.local/share/beacon"
OCR_DIR="$BEACON_DATA/tools/ocr"

echo "==> config dir: $AGENT_DIR"
mkdir -p "$AGENT_DIR"

link() { # link <src> <dst>
  local src="$1" dst="$2"
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    mv "$dst" "$dst.bak-$(date +%s)"
  fi
  ln -sfn "$src" "$dst"
}

link "$REPO/AGENTS.md"       "$AGENT_DIR/AGENTS.md"
link "$REPO/models.json"     "$AGENT_DIR/models.json"
link "$REPO/settings.json"   "$AGENT_DIR/settings.json"
link "$REPO/web-search.json" "$AGENT_DIR/web-search.json"
link "$REPO/agents"          "$AGENT_DIR/agents"
link "$REPO/prompts"         "$AGENT_DIR/prompts"

mkdir -p "$AGENT_DIR/extensions"
link "$REPO/extensions/model-router.ts"      "$AGENT_DIR/extensions/model-router.ts"
link "$REPO/extensions/compaction-router.ts" "$AGENT_DIR/extensions/compaction-router.ts"
for dir in local-rerank local-draft subagent ocr-tool; do
  link "$REPO/extensions/$dir" "$AGENT_DIR/extensions/$dir"
done
mkdir -p "$AGENT_DIR/extensions/pi-rtk-optimizer"
cp -f "$REPO/extensions/pi-rtk-optimizer/config.json" "$AGENT_DIR/extensions/pi-rtk-optimizer/config.json"

echo "==> pi packages"
if command -v pi >/dev/null 2>&1; then
  for pkg in "npm:pi-web-access" "npm:pi-rtk-optimizer" "npm:@dietrichgebert/ponytail" "git:github.com/huggingface/oppi@v0.1.0"; do
    pi install "$pkg" >/dev/null 2>&1 || pi update "$pkg" || echo "  ! could not install $pkg"
  done
else
  echo "  ! pi CLI not found — install pi first (npm i -g @earendil-works/pi-coding-agent)"
fi

echo "==> OCR venv"
mkdir -p "$OCR_DIR"
cp -f "$REPO/ocr.py" "$OCR_DIR/ocr.py"
if [ ! -x "$OCR_DIR/.venv/bin/python" ]; then
  python3 -m venv "$OCR_DIR/.venv"
  "$OCR_DIR/.venv/bin/python" -m pip install -q --upgrade pip
  "$OCR_DIR/.venv/bin/python" -m pip install -q -r "$REPO/requirements/ocr.txt"
fi

echo "==> done. Remaining manual steps:"
cat <<'EOF'
  - DeepSeek key:   export DEEPSEEK_API_KEY=...   (or: pi auth login deepseek)
  - Jina key:       export JINA_API_KEY=...       (optional)
  - rtk binary:     curl -sL -o /tmp/rtk.tar.gz https://github.com/rtk-ai/rtk/releases/download/v1.4.0/rtk-x86_64-unknown-linux-musl.tar.gz
                    tar xzf /tmp/rtk.tar.gz -C /tmp rtk && install -m 755 /tmp/rtk ~/.local/bin/rtk
  - local stack:    basalt on http://127.0.0.1:8080/v1, SearXNG on http://127.0.0.1:8888
EOF
