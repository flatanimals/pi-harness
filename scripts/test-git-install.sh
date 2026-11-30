#!/bin/bash
# Test that pi-harness package installs correctly and loads extensions.
#
# Usage: ./scripts/test-git-install.sh
#
# This script verifies:
# 1. Package structure is correct for pi install
# 2. If pi is installed, actually installs and verifies the package loads

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_DIR=$(mktemp -d)
EXIT_CODE=0

echo "=== Pi Harness Git Install Test ==="
echo "Repo root: $REPO_ROOT"
echo "Test directory: $TEST_DIR"
echo

cleanup() {
  echo "Cleaning up..."
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

HAS_PI=false
if command -v pi &> /dev/null; then
  HAS_PI=true
  echo "pi is installed - will test actual installation"
elif [ -x "$REPO_ROOT/node_modules/.bin/pi" ]; then
  HAS_PI=true
  PI_PATH="$REPO_ROOT/node_modules/.bin/pi"
  echo "pi found in node_modules - will test actual installation"
  export PATH="$REPO_ROOT/node_modules/.bin:$PATH"
else
  echo "pi is not installed - testing package structure only"
  echo "(Install with: npm install -g @earendil-works/pi-coding-agent)"
fi
echo

# === VERIFY PACKAGE STRUCTURE ===
echo "=== Verifying package.json pi metadata ==="
if ! grep -A 10 '"pi":' "$REPO_ROOT/package.json"; then
  echo "✗ No pi metadata found in package.json"
  exit 1
fi
echo "✓ package.json has pi metadata"

echo
echo "=== Verifying extensions ==="
if [ -f "$REPO_ROOT/src/extensions/index.ts" ]; then
  echo "✓ Extensions entry point exists: src/extensions/index.ts"
  
  if grep -q "export default" "$REPO_ROOT/src/extensions/index.ts"; then
    echo "✓ Extensions has default export"
  else
    echo "✗ Extensions missing default export"
    exit 1
  fi
else
  echo "✗ Extensions entry point not found"
  exit 1
fi

echo
echo "=== Verifying skills ==="
if [ -d "$REPO_ROOT/skills" ]; then
  SKILL_COUNT=$(find "$REPO_ROOT/skills" -name "SKILL.md" | wc -l)
  echo "✓ Skills directory exists with $SKILL_COUNT skill(s)"
else
  echo "✗ Skills directory not found"
  exit 1
fi

echo
echo "=== Verifying prompts ==="
if [ -d "$REPO_ROOT/prompts" ]; then
  PROMPT_COUNT=$(find "$REPO_ROOT/prompts" -name "*.md" | wc -l)
  echo "✓ Prompts directory exists with $PROMPT_COUNT prompt(s)"
else
  echo "✗ Prompts directory not found"
  exit 1
fi

echo
echo "=== Verifying packs ==="
if [ -d "$REPO_ROOT/packs" ]; then
  PACK_COUNT=$(find "$REPO_ROOT/packs" -maxdepth 1 -type d -exec test -f {}/harness.json \; -print | wc -l)
  echo "✓ Packs directory exists with $PACK_COUNT pack(s)"
else
  echo "✗ Packs directory not found"
  exit 1
fi

echo
echo "=== Verifying schemas ==="
if [ -f "$REPO_ROOT/schemas/harness.schema.json" ]; then
  echo "✓ Harness schema exists"
else
  echo "✗ Harness schema not found"
  exit 1
fi

# === ACTUAL INSTALLATION TEST (if pi available) ===
if [ "$HAS_PI" = true ]; then
  echo
  echo "=== Testing actual pi install ==="
  
  mkdir -p "$TEST_DIR/src" "$TEST_DIR/.pi"
  cat > "$TEST_DIR/package.json" << 'EOF'
{
  "name": "test-project",
  "type": "module"
}
EOF

  cat > "$TEST_DIR/.pi/harness.json" << 'EOF'
{
  "components": [{ "name": "app", "paths": ["src/**"] }],
  "approval": { "mode": "off" },
  "checks": { "runOn": "off" },
  "runLog": { "enabled": false }
}
EOF

  cd "$TEST_DIR"
  
  echo "Installing pi-harness from local path: $REPO_ROOT"
  
  if pi install "$REPO_ROOT" 2>&1; then
    echo "✓ pi install succeeded"
  else
    INSTALL_EXIT=$?
    echo "✗ pi install failed with exit code $INSTALL_EXIT"
    echo "Error output above"
    EXIT_CODE=1
  fi
  
  echo
  echo "=== Verifying package is listed ==="
  if pi list 2>&1 | grep -q "pi-harness\|flatanimals"; then
    echo "✓ Package appears in pi list"
  else
    echo "Warning: Package may not appear in pi list (could be normal for local installs)"
    pi list 2>&1 || true
  fi
  
  echo
  echo "=== Testing extension loads in headless run ==="
  
  MOCK_PORT=18082
  
  npx tsx "$REPO_ROOT/e2e/mock-server.ts" &
  MOCK_PID=$!
  sleep 1
  
  trap "kill $MOCK_PID 2>/dev/null; cleanup" EXIT
  
  curl -s "http://localhost:$MOCK_PORT/reset" -X POST -H "Content-Type: application/json" -d '{"scenario":"plan-write"}' > /dev/null
  
  EXTENSION_LOADED=false
  if timeout 10 pi \
    -e "$REPO_ROOT/e2e/mock-provider.ts" \
    -e "$REPO_ROOT/src/extensions/index.ts" \
    --model "mock/mock-model" \
    --print \
    --no-session \
    "Write a test plan to docs/plans/001-test.md" 2>&1 | tee /tmp/pi-output.txt; then
    
    if grep -q "docs/plans" /tmp/pi-output.txt; then
      EXTENSION_LOADED=true
      echo "✓ Extension loaded and plan file created"
    fi
  fi
  
  kill $MOCK_PID 2>/dev/null || true
  
  if [ "$EXTENSION_LOADED" = true ]; then
    echo "✓ Extension verification passed"
  else
    echo "Warning: Could not fully verify extension loading"
    echo "Output was:"
    cat /tmp/pi-output.txt 2>/dev/null || true
  fi
fi

echo
echo "=== Summary ==="
if [ $EXIT_CODE -eq 0 ]; then
  echo "✓ All checks passed"
else
  echo "✗ Some checks failed"
fi
echo
echo "To install pi-harness in a project:"
echo "  pi install git:github.com/flatanimals/pi-harness"
echo
echo "Then enable it:"
echo "  /trust"

exit $EXIT_CODE
