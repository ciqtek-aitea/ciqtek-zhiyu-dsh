#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "[security-audit] Scanning repository for forbidden secrets, keys, or personal hardcoding..."

FAIL=0

check_pattern() {
  local label="$1"
  local pattern="$2"
  shift 2
  local extra_excludes=("$@")
  local hits
  hits="$(grep -rnE \
    --exclude-dir=.git \
    --exclude='.git' \
    --exclude-dir=node_modules \
    --exclude-dir=build \
    --exclude-dir=.dart_tool \
    --exclude-dir=.gradle \
    --exclude-dir=.secrets \
    --exclude-dir=dist \
    --exclude-dir=dist-release \
    --exclude-dir=vendor \
    --exclude-dir=beisen-flow-skills \
    --exclude-dir=ephemeral \
    --exclude='Generated.xcconfig' \
    --exclude='flutter_export_environment.sh' \
    --exclude='.flutter-plugins*' \
    --exclude='local.properties' \
    --exclude='security-audit.sh' \
    --exclude='01-prd.md' \
    --exclude='02-tech-spec.md' \
    --exclude='03-verification-report.md' \
    --exclude='04-release-checklist.md' \
    "${extra_excludes[@]}" \
    "$pattern" . || true)"
  if [ -n "$hits" ]; then
    echo "[FAIL] ${label}:"
    echo "$hits" | head -n 20
    FAIL=1
  else
    echo "[PASS] ${label}"
  fi
}

# Match actual PEM key headers at line start (ignoring UI hintText/test assertions on single-quoted strings)
check_pattern "Private key material" "^-----BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----"
check_pattern "Hardcoded Tailscale IPv4/IPv6 addresses" "100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.[0-9]+\.[0-9]+|fd7a:115c:a1e0::" --exclude-dir=test --exclude-dir=tests
check_pattern "Hardcoded macOS personal home paths" "/Users/[A-Za-z0-9._-]+/" --exclude-dir=demo --exclude-dir=test --exclude-dir=tests
check_pattern "Hardcoded SSH root@IP strings" "root@[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+"
check_pattern "Hardcoded GitHub/OpenAI/Anthropic tokens" "(ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{24,})"
check_pattern "Real Zhiyu screening tokens outside unit tests/redactors" "sk_screening_[A-Za-z0-9]{20,}" --exclude-dir=tests --exclude-dir=eval
check_pattern "Upstream author team ID leftover" "HMDAVG9B8J"

for ext in p8 pem key mobileprovision sqlite sqlite3 db apk ipa; do
  found="$(find . -path './.git' -prune -o -path '*/node_modules' -prune -o -path '*/build' -prune -o -name "*.${ext}" -print || true)"
  if [ -n "$found" ]; then
    echo "[FAIL] Forbidden artifact/secret files (*.${ext}):"
    echo "$found"
    FAIL=1
  fi
done

if [ -n "$(git ls-files .secrets 2>/dev/null || true)" ]; then
  echo "[FAIL] .secrets/ must never be tracked by Git!"
  FAIL=1
else
  echo "[PASS] .secrets/ untracked"
fi

# P0 Redline: NEVER commit or bundle sales commission policy originals into the desktop repo
commission_originals="$(find . -path './.git' -prune -o -path '*/node_modules' -prune -o -path './dist-release' -prune -o \( -iname '*sales-commission-ai-rules*.zip' -o -iname '*提成政策*.pdf' -o -iname '*提成政策*.docx' -o -iname '*激励办法*.pdf' -o -iname '*激励办法*.docx' -o -path '*/sales-commission-ai-rules/originals/*' \) -print || true)"
if [ -n "$commission_originals" ]; then
  echo "[FAIL] Forbidden sales commission policy originals detected in repository:"
  echo "$commission_originals"
  FAIL=1
else
  echo "[PASS] Zero sales commission policy originals in repository"
fi

if [ "$FAIL" -ne 0 ]; then
  echo "[security-audit] FAILED. Fix all findings before committing or pushing."
  exit 1
fi
echo "[security-audit] ALL CHECKS PASSED (0 findings)."
