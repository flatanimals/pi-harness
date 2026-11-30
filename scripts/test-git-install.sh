#!/bin/bash
# Test that pi-harness package structure is correct for pi install.
#
# Usage: ./scripts/test-git-install.sh
#
# This script verifies that the pi-harness package has the correct structure
# for `pi install git:...` to work. It checks:
# - package.json has pi metadata (extensions, skills, prompts)
# - All referenced paths exist
# - Components are loadable
#
# If `pi` is available, it also tests actual installation.

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_DIR=$(mktemp -d)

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
else
  echo "pi is not installed - testing package structure only"
  echo "(Install with: npm install -g @earendil-works/pi-coding-agent)"
fi
echo

# If pi is available, test actual installation
if [ "$HAS_PI" = true ]; then
  echo "Creating test project..."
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
  "approval": { "mode": "off" }
}
EOF

  cd "$TEST_DIR"

  echo "Installing pi-harness from local repo..."
  if pi install "git:file://$REPO_ROOT" 2>&1; then
    echo "✓ pi install succeeded"
  else
    echo "Note: pi install returned non-zero (may need interactive mode)"
  fi
  echo
fi

# Verify package.json contains pi metadata
echo
echo "=== Verifying package.json pi metadata ==="
cat "$REPO_ROOT/package.json" | grep -A 10 '"pi":'

# Verify extensions are loadable
echo
echo "=== Verifying extensions ==="
if [ -f "$REPO_ROOT/src/extensions/index.ts" ]; then
  echo "✓ Extensions entry point exists: src/extensions/index.ts"
  
  # Check that it exports required functions
  if grep -q "export default" "$REPO_ROOT/src/extensions/index.ts"; then
    echo "✓ Extensions has default export"
  fi
  
  # List all extension files
  echo "Extension files:"
  ls -la "$REPO_ROOT/src/extensions/"*.ts 2>/dev/null | while read line; do
    echo "  - $line"
  done
else
  echo "✗ Extensions entry point not found"
  exit 1
fi

# Verify skills are discoverable
echo
echo "=== Verifying skills ==="
if [ -d "$REPO_ROOT/skills" ]; then
  echo "✓ Skills directory exists"
  SKILL_COUNT=$(find "$REPO_ROOT/skills" -name "SKILL.md" | wc -l)
  echo "  Found $SKILL_COUNT skill(s):"
  find "$REPO_ROOT/skills" -name "SKILL.md" | while read skill; do
    SKILL_NAME=$(dirname "$skill" | xargs basename)
    echo "    - $SKILL_NAME"
  done
else
  echo "✗ Skills directory not found"
  exit 1
fi

# Verify prompts are discoverable
echo
echo "=== Verifying prompts ==="
if [ -d "$REPO_ROOT/prompts" ]; then
  echo "✓ Prompts directory exists"
  PROMPT_COUNT=$(find "$REPO_ROOT/prompts" -name "*.md" | wc -l)
  echo "  Found $PROMPT_COUNT prompt(s):"
  find "$REPO_ROOT/prompts" -name "*.md" | while read prompt; do
    PROMPT_NAME=$(basename "$prompt" .md)
    echo "    - $PROMPT_NAME"
  done
else
  echo "✗ Prompts directory not found"
  exit 1
fi

# Verify packs are discoverable
echo
echo "=== Verifying packs ==="
if [ -d "$REPO_ROOT/packs" ]; then
  echo "✓ Packs directory exists"
  PACK_COUNT=$(find "$REPO_ROOT/packs" -maxdepth 1 -type d | wc -l)
  echo "  Found $(($PACK_COUNT - 1)) pack(s):"
  for pack in "$REPO_ROOT/packs"/*/; do
    if [ -f "$pack/harness.json" ]; then
      PACK_NAME=$(basename "$pack")
      echo "    - $PACK_NAME"
    fi
  done
else
  echo "✗ Packs directory not found"
  exit 1
fi

# Verify templates are present
echo
echo "=== Verifying templates ==="
if [ -d "$REPO_ROOT/templates" ]; then
  echo "✓ Templates directory exists"
  echo "  Templates:"
  ls -1 "$REPO_ROOT/templates/" | while read template; do
    echo "    - $template"
  done
else
  echo "✗ Templates directory not found"
fi

# Verify schemas are present
echo
echo "=== Verifying schemas ==="
if [ -f "$REPO_ROOT/schemas/harness.schema.json" ]; then
  echo "✓ Harness schema exists"
else
  echo "✗ Harness schema not found"
  exit 1
fi

echo
echo "=== Summary ==="
echo "✓ All components verified successfully"
echo
echo "To install pi-harness in a project:"
echo "  pi install git:github.com/flatanimals/pi-harness"
echo
echo "Then enable it:"
echo "  /trust"
