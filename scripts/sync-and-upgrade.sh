#!/usr/bin/env bash
set -eo pipefail

export PATH="/home/thanhpk/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export HOME="/home/thanhpk"
export ANTHROPIC_BASE_URL="${ANTHROPIC_BASE_URL:-http://127.0.0.1:20126/v1}"
export ANTHROPIC_AUTH_TOKEN="${ANTHROPIC_AUTH_TOKEN:-sk-api-key-060120}"
export CLAUDE_CODE_MAX_OUTPUT_TOKENS="${CLAUDE_CODE_MAX_OUTPUT_TOKENS:-16384}"
export CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS=1
export NODE_OPTIONS="--max-old-space-size=3072"

CLAUDE_MODEL="${CLAUDE_MODEL:-free-smart}"
CLAUDE_FALLBACK_MODEL="${CLAUDE_FALLBACK_MODEL:-free-cost}"
CLAUDE_TIMEOUT_SEC="${CLAUDE_TIMEOUT_SEC:-1200}"
MAX_RETRIES=3
AUTO_PUSH="${AUTO_PUSH:-true}"

NICE_CMD="nice -n 19 ionice -c 3 taskset -c 0,1,2"

BASE_DIR="$HOME/router-proxy-ai"
DIR_9ROUTER="$BASE_DIR/9router"
DIR_PRO="$BASE_DIR/9router-pro"
DIR_TROUTER="$BASE_DIR/t-router"
VERSIONS_FILE="$BASE_DIR/.versions.json"
STATE_FILE="$BASE_DIR/.sync-state.json"
LOCK_FILE="$BASE_DIR/.sync.lock"
TRASH_DIR="$HOME/.trash"
LOG_DIR="$BASE_DIR/logs"
LOG_FILE="$LOG_DIR/sync.log"
STAGE_LOG="$LOG_DIR/stage-20127.log"
PUBLISHER_URL="http://127.0.0.1:20129"
PATCH_HELPER="$BASE_DIR/scripts/apply-upstream-patch.mjs"
ROUTER_MANAGER="$BASE_DIR/scripts/router-manager.js"

mkdir -p "$LOG_DIR" "$TRASH_DIR"

exec 200>"$LOCK_FILE"
flock -n 200 || { echo "Another sync instance is already running. Exiting."; exit 0; }
echo "$$" > "$LOCK_FILE"

safe_trash() {
  mkdir -p "$TRASH_DIR"
  local ts
  ts="$(date +%Y%m%d_%H%M%S)_$$"
  for target in "$@"; do
    [ -e "$target" ] || continue
    mv "$target" "$TRASH_DIR/$(basename "$target").$ts"
  done
}

STAGE_CLI=""
STAGE_DATA=""
STAGE_PID=""
OWN_DIRTY=false
START_TROUTER_HEAD=""
TARGET_SIG=""
NEW_9R_HEAD=""
NEW_PRO_HEAD=""
HEAD_9ROUTER=""
HEAD_PRO=""

cleanup() {
  if [ -n "$STAGE_PID" ]; then
    kill "$STAGE_PID" 2>/dev/null || true
    wait "$STAGE_PID" 2>/dev/null || true
  fi
  [ -n "$STAGE_DATA" ] && safe_trash "$STAGE_DATA" || true
  [ -n "$STAGE_CLI" ] && safe_trash "$STAGE_CLI" || true
  : > "$LOCK_FILE" 2>/dev/null || true
}
trap cleanup EXIT

log() {
  echo "[$(date "+%Y-%m-%d %H:%M:%S")] $*" | tee -a "$LOG_FILE"
}

restore_clean_trouter_if_needed() {
  if [ "$OWN_DIRTY" = true ] && [ -n "$START_TROUTER_HEAD" ]; then
    log "Restoring t-router cleanly to $START_TROUTER_HEAD after failure..."
    git -C "$DIR_TROUTER" diff HEAD > "$LOG_DIR/last-sync-failure.diff" 2>/dev/null || true
    local untracked_list
    untracked_list="$(git -C "$DIR_TROUTER" ls-files --others --exclude-standard 2>/dev/null || true)"
    if [ -n "$untracked_list" ]; then
      local trash_bucket="$TRASH_DIR/sync-fail-$(date +%Y%m%d_%H%M%S)_$$"
      mkdir -p "$trash_bucket"
      while IFS= read -r rel; do
        [ -n "$rel" ] || continue
        [ -e "$DIR_TROUTER/$rel" ] || continue
        mkdir -p "$trash_bucket/$(dirname "$rel")"
        mv "$DIR_TROUTER/$rel" "$trash_bucket/$rel"
      done <<< "$untracked_list"
    fi
    git -C "$DIR_TROUTER" reset --hard "$START_TROUTER_HEAD" >/dev/null 2>&1 || true
    OWN_DIRTY=false
  fi
}

fail_and_notify() {
  local phase="$1"
  local err_msg="$2"
  log "FAILED [$phase]: $err_msg"
  restore_clean_trouter_if_needed

  local state_out
  state_out=$(STATE_FILE="$STATE_FILE" TARGET_SIG="$TARGET_SIG" PHASE="$phase" ERR_MSG="$err_msg" MAX_RETRIES="$MAX_RETRIES" node -e '
    const fs = require("fs");
    const file = process.env.STATE_FILE;
    const sig = process.env.TARGET_SIG || "unknown";
    const maxRetries = Number(process.env.MAX_RETRIES || 3);
    let st = {};
    try { if (fs.existsSync(file)) st = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch (_) {}
    const sameTarget = st.targetSignature === sig;
    const prevCount = sameTarget ? Number(st.retryCount || 0) : 0;
    const nextCount = prevCount + 1;
    const halted = nextCount >= maxRetries;
    const nextState = {
      ...st,
      targetSignature: sig,
      retryCount: nextCount,
      halted,
      lastPhase: process.env.PHASE || "unknown",
      lastError: String(process.env.ERR_MSG || "").slice(-1200),
      lastFailureAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(nextState, null, 2), "utf8");
    console.log(JSON.stringify({ retryCount: nextCount, halted }));
  ')

  local retry_count halted_flag log_tail payload
  retry_count=$(echo "$state_out" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.retryCount);")
  halted_flag=$(echo "$state_out" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.halted);")
  log_tail=$(tail -n 25 "$LOG_FILE" 2>/dev/null || echo "")

  payload=$(PHASE="$phase" ERR_MSG="$err_msg" RETRY_COUNT="$retry_count" MAX_RETRIES="$MAX_RETRIES" HALTED="$halted_flag" TARGET_SIG="$TARGET_SIG" T9R="$HEAD_9ROUTER (${NEW_9R_HEAD:0:8})" TPRO="$HEAD_PRO (${NEW_PRO_HEAD:0:8})" LOG_TAIL="$log_tail" node -e '
    console.log(JSON.stringify({
      phase: process.env.PHASE,
      error: process.env.ERR_MSG,
      retryCount: Number(process.env.RETRY_COUNT || 1),
      maxRetries: Number(process.env.MAX_RETRIES || 3),
      halted: process.env.HALTED === "true",
      signature: process.env.TARGET_SIG,
      target9Router: process.env.T9R,
      targetPro: process.env.TPRO,
      logTail: process.env.LOG_TAIL,
    }));
  ')
  curl -sS -m 15 -X POST "$PUBLISHER_URL/notify-sync-failure" \
    -H "Content-Type: application/json" \
    -d "$payload" >/dev/null 2>&1 || log "Warning: failed to notify /notify-sync-failure"
  exit 1
}

FORCE=false
RETRY=false
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=true ;;
    --retry) RETRY=true ;;
  esac
done

log "=========================================="
log "Starting T-Router Git-first sync check (force=$FORCE, retry=$RETRY)..."

if [ "$RETRY" = true ] || [ "$FORCE" = true ]; then
  STATE_FILE="$STATE_FILE" node -e '
    const fs = require("fs");
    const file = process.env.STATE_FILE;
    let st = {};
    try { if (fs.existsSync(file)) st = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch (_) {}
    st.retryCount = 0;
    st.halted = false;
    st.lastError = "";
    fs.writeFileSync(file, JSON.stringify(st, null, 2), "utf8");
  '
fi

SAVED_9ROUTER=""
SAVED_PRO=""
SAVED_TROUTER=""
SAVED_9R_COMMIT=""
SAVED_PRO_COMMIT=""

if [ -f "$VERSIONS_FILE" ]; then
  SAVED_9ROUTER=$(node -e "try{const d=require('$VERSIONS_FILE');console.log(d.upstream_9router||'');}catch{}")
  SAVED_PRO=$(node -e "try{const d=require('$VERSIONS_FILE');console.log(d.upstream_pro||'');}catch{}")
  SAVED_TROUTER=$(node -e "try{const d=require('$VERSIONS_FILE');console.log(d.t_router||'');}catch{}")
  SAVED_9R_COMMIT=$(node -e "try{const d=require('$VERSIONS_FILE');console.log(d.commit_9router||d.upstream_9router_commit||'');}catch{}")
  SAVED_PRO_COMMIT=$(node -e "try{const d=require('$VERSIONS_FILE');console.log(d.commit_pro||d.upstream_pro_commit||'');}catch{}")
fi

if [ -z "$SAVED_9R_COMMIT" ] || [ -z "$SAVED_PRO_COMMIT" ]; then
  fail_and_notify "preflight" "Missing commit_9router or commit_pro in $VERSIONS_FILE"
fi

log "Pulling 9router, 9router-pro, t-router..."
$NICE_CMD git -C "$DIR_9ROUTER" pull --ff-only origin master >>"$LOG_FILE" 2>&1 || log "Warning: 9router pull failed"
$NICE_CMD git -C "$DIR_PRO" pull --ff-only origin master >>"$LOG_FILE" 2>&1 || log "Warning: 9router-pro pull failed"
$NICE_CMD git -C "$DIR_TROUTER" pull --ff-only origin main >>"$LOG_FILE" 2>&1 || log "Warning: t-router pull failed"

git -C "$DIR_TROUTER" fetch upstream-9router >>"$LOG_FILE" 2>&1 || true
git -C "$DIR_TROUTER" fetch upstream-pro >>"$LOG_FILE" 2>&1 || true

NEW_9R_HEAD=$(git -C "$DIR_9ROUTER" rev-parse HEAD)
NEW_PRO_HEAD=$(git -C "$DIR_PRO" rev-parse HEAD)
START_TROUTER_HEAD=$(git -C "$DIR_TROUTER" rev-parse HEAD)
HEAD_9ROUTER=$(node -e "try{console.log(require('$DIR_9ROUTER/package.json').version||'');}catch{}")
HEAD_PRO=$(node -e "try{console.log(require('$DIR_PRO/package.json').version||'');}catch{}")
TARGET_SIG="${NEW_9R_HEAD}:${NEW_PRO_HEAD}"

log "Upstream HEADs: 9router=$HEAD_9ROUTER (${NEW_9R_HEAD:0:8}), pro=$HEAD_PRO (${NEW_PRO_HEAD:0:8})"
log "Saved commits:  9router=${SAVED_9R_COMMIT:0:8}, pro=${SAVED_PRO_COMMIT:0:8}"

CHANGED_9R=false
CHANGED_PRO=false
[ "$NEW_9R_HEAD" != "$SAVED_9R_COMMIT" ] && CHANGED_9R=true
[ "$NEW_PRO_HEAD" != "$SAVED_PRO_COMMIT" ] && CHANGED_PRO=true

if [ "$CHANGED_9R" = false ] && [ "$CHANGED_PRO" = false ] && [ "$FORCE" = false ]; then
  log "No new upstream commits detected. Everything is up to date."
  exit 0
fi

SHOULD_SKIP_HALTED=$(STATE_FILE="$STATE_FILE" TARGET_SIG="$TARGET_SIG" RETRY="$RETRY" FORCE="$FORCE" node -e '
  const fs = require("fs");
  const file = process.env.STATE_FILE;
  if (process.env.RETRY === "true" || process.env.FORCE === "true") { console.log("no"); process.exit(0); }
  try {
    if (fs.existsSync(file)) {
      const st = JSON.parse(fs.readFileSync(file, "utf8")) || {};
      if (st.targetSignature === process.env.TARGET_SIG && st.halted === true) {
        console.log("yes");
        process.exit(0);
      }
    }
  } catch (_) {}
  console.log("no");
')

if [ "$SHOULD_SKIP_HALTED" = "yes" ]; then
  log "Target $TARGET_SIG is halted after $MAX_RETRIES failures. Skipping auto-sync until manual retry or new upstream commit."
  exit 0
fi

if [ -n "$(git -C "$DIR_TROUTER" status --porcelain)" ]; then
  fail_and_notify "preflight" "t-router working tree is already dirty before sync; refusing to overwrite local work"
fi

run_verify_gate() {
  local err_file="$LOG_DIR/last-verify-error.txt"
  local autotest_failed=false
  : > "$err_file"

  log "[Verify 1/4] Checking t-router invariants..."
  local brand_hits=""
  brand_hits=$(grep -rnE "Gienetic|buymeacoffee|ko-fi|t\.me/gienetic|logo-pro-v3" \
    "$DIR_TROUTER/src" "$DIR_TROUTER/open-sse" "$DIR_TROUTER/cli" \
    --exclude-dir=node_modules --exclude-dir=app 2>/dev/null || true)
  if [ -n "$brand_hits" ]; then
    echo "Forbidden branding hits:"$'\n'"$brand_hits" > "$err_file"
    return 1
  fi
  if ! grep -q '\.trouter' "$DIR_TROUTER/cli/cli.js" || ! grep -q '20126' "$DIR_TROUTER/cli/cli.js"; then
    echo "cli/cli.js missing .trouter or port 20126 invariant" > "$err_file"
    return 1
  fi

  log "[Verify 2/4] Syntax & AST undefined-reference check across open-sse/, src/, cli/..."
  if ! find "$DIR_TROUTER/open-sse" "$DIR_TROUTER/src/sse" "$DIR_TROUTER/src/lib" "$DIR_TROUTER/src/app/api" "$DIR_TROUTER/cli" -name "*.js" ! -path "*/node_modules/*" ! -path "*/app/*" -print0 | xargs -0 -r -n1 node -c 2>"$err_file"; then
    return 1
  fi
  if [ -f "$BASE_DIR/scripts/check-undef-ast.mjs" ]; then
    if ! node "$BASE_DIR/scripts/check-undef-ast.mjs" "$DIR_TROUTER" >"$err_file" 2>&1; then
      return 1
    fi
  fi

  log "[Verify 3/4] Running core unit tests..."
  if [ -d "$DIR_TROUTER/tests" ]; then
    if ! (cd "$DIR_TROUTER/tests" && $NICE_CMD npx vitest run --disable-console-intercept=true \
      unit/balanced-selection.test.js \
      unit/import-prompt-normalize.test.js \
      unit/npm-package-hygiene.test.js \
      unit/model-select-selection-identity.test.js \
      unit/custom-node-fallback.test.js \
      unit/proxy-rotator-fallback.test.js) \
      >"$LOG_DIR/last-unit-test.log" 2>&1; then
      tail -n 60 "$LOG_DIR/last-unit-test.log" > "$err_file"
      return 1
    fi
  fi

  log "[Verify 4/4] Staging build + boot verification on port 20127..."
  STAGE_CLI=$(mktemp -d /tmp/trouter-cli-stage-XXXXXX)
  STAGE_DATA=$(mktemp -d /tmp/trouter-data-stage-XXXXXX)
  if ! NINEROUTER_CLI_APP_DIR="$STAGE_CLI" $NICE_CMD node --max-old-space-size=3072 "$DIR_TROUTER/cli/scripts/build-cli.js" >>"$LOG_FILE" 2>"$err_file"; then
    return 1
  fi

  PORT=20127 DATA_DIR="$STAGE_DATA" node "$STAGE_CLI/custom-server.js" --port 20127 >"$STAGE_LOG" 2>&1 &
  STAGE_PID=$!

  local ok_stage=false
  local code_root="000"
  local code_auth="000"
  for _ in $(seq 1 20); do
    sleep 1
    code_root=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:20127/ || echo "000")
    code_auth=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:20127/api/auth/status || echo "000")
    if { [ "$code_root" = "200" ] || [ "$code_root" = "307" ] || [ "$code_root" = "308" ]; } && [ "$code_auth" = "200" ]; then
      ok_stage=true
      break
    fi
  done

  # [Verify 5/5] UI + API autotest against the staging instance, still booted.
  local chrome_bin=""
  chrome_bin=$(command -v chromium-browser || command -v chromium || command -v google-chrome || true)
  local autotest_skip=""
  [ -z "$chrome_bin" ] && autotest_skip="UI_AUTOTEST_SKIP_BROWSER=1"
  : > "$LOG_DIR/last-autotest.log"
  log "[Verify 5/5] UI + API autotest on 20127 (browser=${chrome_bin:-off}, mutate=on)..."
  if ! env $autotest_skip CHROME_PATH="$chrome_bin" UI_AUTOTEST_MUTATE=1 \
      node "$DIR_TROUTER/scripts/ui-autotest.mjs" --base http://127.0.0.1:20127 \
      --data-dir "$STAGE_DATA" --artifacts "$LOG_DIR/ui-artifacts" >>"$LOG_DIR/last-autotest.log" 2>&1; then
    autotest_failed=true
  fi

  kill "$STAGE_PID" 2>/dev/null || true
  wait "$STAGE_PID" 2>/dev/null || true
  STAGE_PID=""
  safe_trash "$STAGE_DATA" "$STAGE_CLI"
  STAGE_DATA=""
  STAGE_CLI=""

  if [ "$ok_stage" != true ]; then
    {
      echo "Staging server 20127 check failed (root=$code_root, auth=$code_auth)"
      tail -n 40 "$STAGE_LOG" 2>/dev/null || true
    } > "$err_file"
    return 1
  fi

  if [ "$autotest_failed" = true ]; then
    tail -n 60 "$LOG_DIR/last-autotest.log" > "$err_file" 2>/dev/null || true
    return 1
  fi

  log "All 5 verification gates PASSED (port 20127 root=$code_root auth=$code_auth, autotest OK)."
  return 0
}

OWN_DIRTY=true
CONFLICTS_JSON="[]"
FAILED_JSON="[]"
PKG_DIFF_NOTES=""

if [ "$CHANGED_9R" = true ]; then
  log "Applying 9router diff ${SAVED_9R_COMMIT:0:8}..${NEW_9R_HEAD:0:8}..."
  R9_REPORT=$(node "$PATCH_HELPER" --repo "$DIR_9ROUTER" --from "$SAVED_9R_COMMIT" --to "$NEW_9R_HEAD" --target "$DIR_TROUTER" --json)
  echo "$R9_REPORT" > "$LOG_DIR/last-patch-9r.json"
  log "9router patch summary: $(echo "$R9_REPORT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('clean='+d.appliedClean.length+' conflicts='+d.conflicts.length+' failed='+d.failedApply.length+' skippedTests='+d.skippedMissingTests.length);")"
fi

if [ "$CHANGED_PRO" = true ]; then
  if [ "$CHANGED_9R" = true ]; then
    HAS_UNMERGED_STAGE1=$(git -C "$DIR_TROUTER" diff --name-only --diff-filter=U)
    if [ -z "$HAS_UNMERGED_STAGE1" ]; then
      git -C "$DIR_TROUTER" add -A
    fi
  fi
  log "Applying 9router-pro diff ${SAVED_PRO_COMMIT:0:8}..${NEW_PRO_HEAD:0:8}..."
  PRO_REPORT=$(node "$PATCH_HELPER" --repo "$DIR_PRO" --from "$SAVED_PRO_COMMIT" --to "$NEW_PRO_HEAD" --target "$DIR_TROUTER" --json)
  echo "$PRO_REPORT" > "$LOG_DIR/last-patch-pro.json"
  log "9router-pro patch summary: $(echo "$PRO_REPORT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('clean='+d.appliedClean.length+' conflicts='+d.conflicts.length+' failed='+d.failedApply.length+' skippedTests='+d.skippedMissingTests.length);")"
fi

CONFLICT_FILES=$(git -C "$DIR_TROUTER" diff --name-only --diff-filter=U || true)
FAILED_COUNT=$(LOG_DIR="$LOG_DIR" node -e '
  const fs = require("fs");
  let n = 0;
  for (const f of ["last-patch-9r.json", "last-patch-pro.json"]) {
    const p = process.env.LOG_DIR + "/" + f;
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, "utf8"));
      n += (d.failedApply || []).length;
    }
  }
  console.log(n);
')

LLM_NEEDED=false
LLM_REASON=""
if [ -n "$CONFLICT_FILES" ] || [ "$FAILED_COUNT" -gt 0 ]; then
  LLM_NEEDED=true
  LLM_REASON="conflicts=[$CONFLICT_FILES], failedApplyCount=$FAILED_COUNT"
else
  if ! run_verify_gate; then
    LLM_NEEDED=true
    LLM_REASON="Verification failed after clean patch apply: $(cat "$LOG_DIR/last-verify-error.txt" 2>/dev/null | tail -n 20)"
  fi
fi

if [ "$LLM_NEEDED" = true ]; then
  log "Invoking Claude Code ($CLAUDE_MODEL, fallback=$CLAUDE_FALLBACK_MODEL, timeout=${CLAUDE_TIMEOUT_SEC}s) because: $LLM_REASON"
  VERIFY_ERR_TEXT=$(cat "$LOG_DIR/last-verify-error.txt" 2>/dev/null || true)
  FAILED_DETAILS=$(LOG_DIR="$LOG_DIR" node -e '
    const fs = require("fs");
    const out = [];
    for (const f of ["last-patch-9r.json", "last-patch-pro.json"]) {
      const p = process.env.LOG_DIR + "/" + f;
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, "utf8"));
        if ((d.failedApply || []).length) out.push(f + ": " + JSON.stringify(d.failedApply));
        if (d.packageJsonDiff) out.push(f + " pkg diff:\n" + d.packageJsonDiff.slice(0, 1500));
      }
    }
    console.log(out.join("\n"));
  ')

  PROMPT="Bạn đang xử lý merge/build cho repo t-router tại $DIR_TROUTER.
Upstream targets: 9router=$HEAD_9ROUTER ($NEW_9R_HEAD), 9router-pro=$HEAD_PRO ($NEW_PRO_HEAD).
Lý do cần bạn can thiệp: $LLM_REASON

Chi tiết thêm:
$FAILED_DETAILS
$VERIFY_ERR_TEXT

Nhiệm vụ BẮT BUỘC:
1. Kiểm tra các file bị conflict (git -C $DIR_TROUTER diff --name-only --diff-filter=U) hoặc lỗi build/test ở trên, đọc kỹ cả code gốc t-router và upstream tại $DIR_9ROUTER / $DIR_PRO rồi giải quyết triệt để.
2. Bảo toàn 100% các invariants và tính năng riêng của T-Router:
   - Tên/màu thương hiệu: T-Router, #3B82F6 / #1D4ED8 (TUYỆT ĐỐI không để lọt Gienetic, buymeacoffee, ko-fi, t.me/gienetic).
   - Data dir ~/.trouter và cổng mặc định 20126.
   - Universal Proxy Pools, Rotation, rotateLink, proxyRotateStatuses, effectiveProxy, customNodeFallback, ttftGate, timeoutLadder, ModelSelectModal identity, CHANGELOG-T.md.
3. TUYỆT ĐỐI KHÔNG sửa file $VERSIONS_FILE, KHÔNG restart service 20126, KHÔNG chạy rm/rm -rf, và KHÔNG tự git commit (script sẽ verify, commit và deploy sau khi bạn xử lý xong).
4. Trước khi kết thúc, đảm bảo không còn bất kỳ conflict marker (<<<<<<<) nào và các file JS đều pass node -c."

  set +e
  (cd "$DIR_TROUTER" && timeout --kill-after=30s "$CLAUDE_TIMEOUT_SEC" $NICE_CMD claude -p "$PROMPT" \
    --model "$CLAUDE_MODEL" \
    --fallback-model "$CLAUDE_FALLBACK_MODEL" \
    --dangerously-skip-permissions >>"$LOG_FILE" 2>&1)
  CLAUDE_RC=$?
  set -e

  if [ "$CLAUDE_RC" -ne 0 ]; then
    fail_and_notify "llm-resolve" "Claude Code exited with code $CLAUDE_RC (timeout=${CLAUDE_TIMEOUT_SEC}s)"
  fi

  REMAINING_U=$(git -C "$DIR_TROUTER" diff --name-only --diff-filter=U || true)
  if [ -n "$REMAINING_U" ]; then
    fail_and_notify "llm-resolve" "Unmerged files remain after LLM: $REMAINING_U"
  fi
  if grep -rnE "^<<<<<<< " "$DIR_TROUTER/src" "$DIR_TROUTER/open-sse" "$DIR_TROUTER/cli" --exclude-dir=node_modules --exclude-dir=app >/dev/null 2>&1; then
    fail_and_notify "llm-resolve" "Conflict markers remain in source tree after LLM"
  fi

  if ! run_verify_gate; then
    fail_and_notify "verify-after-llm" "$(cat "$LOG_DIR/last-verify-error.txt" 2>/dev/null | head -c 900)"
  fi
else
  log "Clean merge + all verify gates PASSED — skipped Claude Code completely!"
fi

if [ -z "$(git -C "$DIR_TROUTER" status --porcelain)" ] && [ "$FORCE" = false ]; then
  fail_and_notify "post-merge" "Upstream commits changed but t-router produced zero changes"
fi

# Bump t-router version & CHANGELOG-T.md cleanly
OLD_TROUTER_VER=$(node -e "console.log(require('$DIR_TROUTER/package.json').version)")
PRO_SHORT=$(echo "$HEAD_PRO" | sed -nE 's/.*-(pro\.[0-9]+).*/\1/p')
[ -z "$PRO_SHORT" ] && PRO_SHORT="pro.0"
BASE_9R_VER="${HEAD_9ROUTER:-0.5.123}"
NEW_TROUTER_VER=$(OLD_VER="$OLD_TROUTER_VER" BASE_9R="$BASE_9R_VER" PRO_SHORT="$PRO_SHORT" node -e '
  const oldVer = process.env.OLD_VER || "";
  const targetPrefix = `${process.env.BASE_9R}-${process.env.PRO_SHORT}-t.`;
  if (oldVer.startsWith(targetPrefix)) {
    const n = parseInt(oldVer.slice(targetPrefix.length), 10);
    console.log(targetPrefix + (Number.isFinite(n) ? n + 1 : 1));
  } else {
    console.log(targetPrefix + "1");
  }
')

log "Setting T-Router version: $OLD_TROUTER_VER -> $NEW_TROUTER_VER"
NEW_TROUTER_VER="$NEW_TROUTER_VER" DIR_TROUTER="$DIR_TROUTER" HEAD_9ROUTER="$HEAD_9ROUTER" HEAD_PRO="$HEAD_PRO" node -e '
  const fs = require("fs");
  const path = require("path");
  const dir = process.env.DIR_TROUTER;
  const ver = process.env.NEW_TROUTER_VER;
  for (const rel of ["package.json", "cli/package.json"]) {
    const p = path.join(dir, rel);
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    d.version = ver;
    fs.writeFileSync(p, JSON.stringify(d, null, 2) + "\n", "utf8");
  }
  const clPath = path.join(dir, "CHANGELOG-T.md");
  if (fs.existsSync(clPath)) {
    const cur = fs.readFileSync(clPath, "utf8");
    const today = new Date().toISOString().slice(0, 10);
    const header = `## ${ver} (${today})\n\n- Automated sync with upstream 9router (${process.env.HEAD_9ROUTER}) & 9router-pro (${process.env.HEAD_PRO}).\n\n`;
    const marker = "\n---\n\n";
    const idx = cur.indexOf(marker);
    if (idx !== -1) {
      fs.writeFileSync(clPath, cur.slice(0, idx + marker.length) + header + cur.slice(idx + marker.length), "utf8");
    } else {
      fs.writeFileSync(clPath, header + cur, "utf8");
    }
  }
'

log "Creating pre-deploy backup via router-manager..."
BACKUP_ID=$(node -e "const out=console.log; console.log=(...a)=>console.error(...a); const id=require('$ROUTER_MANAGER').createTRouterBackup('$OLD_TROUTER_VER'); out(id);" 2>>"$LOG_FILE" | tail -n 1)
log "Created backup: $BACKUP_ID"

log "Building production cli/app and running verify-package.js..."
if ! (cd "$DIR_TROUTER" && $NICE_CMD node --max-old-space-size=3072 cli/scripts/build-cli.js >>"$LOG_FILE" 2>&1); then
  fail_and_notify "prod-build" "Production build-cli.js failed"
fi
if ! (cd "$DIR_TROUTER/cli" && node scripts/verify-package.js >>"$LOG_FILE" 2>&1); then
  fail_and_notify "verify-package" "cli/scripts/verify-package.js failed"
fi

log "Committing merged T-Router changes ($NEW_TROUTER_VER)..."
git -C "$DIR_TROUTER" add -A
git -C "$DIR_TROUTER" commit -m "sync: upstream updates (9router $HEAD_9ROUTER, 9router-pro $HEAD_PRO) -> v$NEW_TROUTER_VER" >>"$LOG_FILE" 2>&1
NEW_TROUTER_HEAD=$(git -C "$DIR_TROUTER" rev-parse HEAD)
OWN_DIRTY=false

if [ "$AUTO_PUSH" = "true" ]; then
  log "Pushing merged code to origin main..."
  git -C "$DIR_TROUTER" push origin main >>"$LOG_FILE" 2>&1 || log "Warning: git push failed"
fi

log "Restarting live t-router.service on port 20126..."
systemctl --user restart t-router.service
PROD_OK=false
PROD_ROOT="000"
PROD_AUTH="000"
for _ in $(seq 1 30); do
  sleep 1
  if [ "$(systemctl --user is-active t-router.service 2>/dev/null || echo inactive)" = "active" ]; then
    PROD_ROOT=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:20126/ || echo "000")
    PROD_AUTH=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:20126/api/auth/status || echo "000")
    if { [ "$PROD_ROOT" = "200" ] || [ "$PROD_ROOT" = "307" ] || [ "$PROD_ROOT" = "308" ]; } && [ "$PROD_AUTH" = "200" ]; then
      PROD_OK=true
      break
    fi
  fi
done

if [ "$PROD_OK" != true ]; then
  log "ERROR: Live port 20126 healthcheck failed (root=$PROD_ROOT, auth=$PROD_AUTH). Rolling back to $BACKUP_ID..."
  node "$ROUTER_MANAGER" trouter-restore "$BACKUP_ID" >>"$LOG_FILE" 2>&1 || true
  fail_and_notify "prod-deploy-rollback" "Live port 20126 failed healthcheck (root=$PROD_ROOT, auth=$PROD_AUTH); restored backup $BACKUP_ID"
fi

log "Live port 20126 verified healthy (root=$PROD_ROOT, auth=$PROD_AUTH)."

cat << JSON_EOF > "$VERSIONS_FILE"
{
  "upstream_9router": "$HEAD_9ROUTER",
  "upstream_pro": "$HEAD_PRO",
  "commit_9router": "$NEW_9R_HEAD",
  "commit_pro": "$NEW_PRO_HEAD",
  "t_router": "$NEW_TROUTER_VER",
  "updated_at": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "commit": "$NEW_TROUTER_HEAD"
}
JSON_EOF

STATE_FILE="$STATE_FILE" TARGET_SIG="$TARGET_SIG" node -e '
  const fs = require("fs");
  const st = {
    targetSignature: process.env.TARGET_SIG,
    lastSuccessfulSignature: process.env.TARGET_SIG,
    retryCount: 0,
    halted: false,
    lastPhase: "completed",
    lastError: "",
    lastSuccessAt: new Date().toISOString(),
  };
  fs.writeFileSync(process.env.STATE_FILE, JSON.stringify(st, null, 2), "utf8");
'

SUMMARY_TEXT=$(node "$BASE_DIR/scripts/extract-release-summary.js" --dir "$DIR_TROUTER" --version "$NEW_TROUTER_VER" --old-head "$START_TROUTER_HEAD" --new-head "$NEW_TROUTER_HEAD" --format html 2>/dev/null || true)
if [ -z "$SUMMARY_TEXT" ]; then
  SUMMARY_TEXT="• Đồng bộ upstream 9router ($HEAD_9ROUTER) & 9router-pro ($HEAD_PRO)."
fi

MERGE_SOURCE="9router ($HEAD_9ROUTER) & 9router-pro ($HEAD_PRO)"
JSON_PAYLOAD=$(CURRENT_VER="$NEW_TROUTER_VER" UPSTREAM_9R="$HEAD_9ROUTER" UPSTREAM_PRO="$HEAD_PRO" MERGE_SOURCE="$MERGE_SOURCE" SUMMARY_TEXT="$SUMMARY_TEXT" node -e '
  console.log(JSON.stringify({
    currentVersion: process.env.CURRENT_VER || "",
    upstream9RouterVersion: process.env.UPSTREAM_9R || "",
    upstreamProVersion: process.env.UPSTREAM_PRO || "",
    mergedFrom: process.env.MERGE_SOURCE || "",
    summary: process.env.SUMMARY_TEXT || "",
    autoApplied: true
  }));
')
curl -sS -m 15 -X POST "$PUBLISHER_URL/notify-merge" \
  -H "Content-Type: application/json" \
  -d "$JSON_PAYLOAD" >/dev/null 2>&1 || log "Warning: failed to notify /notify-merge"

log "Sync + verify + live deploy completed cleanly ($NEW_TROUTER_VER)."
