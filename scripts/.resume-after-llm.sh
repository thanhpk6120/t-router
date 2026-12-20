#!/usr/bin/env bash
# Recovery: finish sync-and-upgrade.sh tail after the merge was resolved by Claude.
# Used when the original run died from a broken stdout (ssh client killed).
set -eo pipefail

export PATH="/home/thanhpk/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export HOME="/home/thanhpk"
export NODE_OPTIONS="--max-old-space-size=3072"

BASE_DIR="$HOME/router-proxy-ai"
DIR_TROUTER="$BASE_DIR/t-router"
DIR_9ROUTER="$BASE_DIR/9router"
DIR_PRO="$BASE_DIR/9router-pro"
VERSIONS_FILE="$BASE_DIR/.versions.json"
STATE_FILE="$BASE_DIR/.sync-state.json"
LOG_DIR="$BASE_DIR/logs"
LOG_FILE="$LOG_DIR/sync.log"
ROUTER_MANAGER="$BASE_DIR/scripts/router-manager.js"
PUBLISHER_URL="http://127.0.0.1:20129"
NICE_CMD="nice -n 19 ionice -c 3 taskset -c 0,1,2"
AUTO_PUSH="${AUTO_PUSH:-true}"

log() { echo "[$(date "+%Y-%m-%d %H:%M:%S")] $*" >>"$LOG_FILE"; echo "[$(date "+%Y-%m-%d %H:%M:%S")] $*"; }
die() { log "RESUME ABORT: $*"; exit 1; }

cd "$DIR_TROUTER"

LAST_SUBJECT=$(git log -1 --format=%s)
case "$LAST_SUBJECT" in
  sync:*|release:*) log "Already committed ($LAST_SUBJECT) — nothing to resume."; exit 0 ;;
esac
[ -n "$(git diff --name-only --diff-filter=U)" ] && die "unmerged files remain"
if grep -rqE '^<<<<<<< ' src open-sse cli --exclude-dir=node_modules --exclude-dir=app 2>/dev/null; then
  die "conflict markers remain"
fi
DIRTY_COUNT=$(git status --porcelain | wc -l)
[ "$DIRTY_COUNT" -eq 0 ] && die "working tree clean, nothing to deploy"

HEAD_9ROUTER=$(node -e "try{console.log(require('$DIR_9ROUTER/package.json').version||'');}catch{}")
HEAD_PRO=$(node -e "try{console.log(require('$DIR_PRO/package.json').version||'');}catch{}")
NEW_9R_HEAD=$(git -C "$DIR_9ROUTER" rev-parse HEAD)
NEW_PRO_HEAD=$(git -C "$DIR_PRO" rev-parse HEAD)
TARGET_SIG="${NEW_9R_HEAD}:${NEW_PRO_HEAD}"
START_TROUTER_HEAD=$(git rev-parse HEAD)

log "RESUME: tree dirty=$DIRTY_COUNT, upstream 9router=$HEAD_9ROUTER ($NEW_9R_HEAD), pro=$HEAD_PRO ($NEW_PRO_HEAD)"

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
(cd "$DIR_TROUTER" && $NICE_CMD node --max-old-space-size=3072 cli/scripts/build-cli.js >>"$LOG_FILE" 2>&1) || die "Production build-cli.js failed"
(cd "$DIR_TROUTER/cli" && node scripts/verify-package.js >>"$LOG_FILE" 2>&1) || die "cli/scripts/verify-package.js failed"

log "Committing merged T-Router changes ($NEW_TROUTER_VER)..."
git add -A
git commit -m "sync: upstream updates (9router $HEAD_9ROUTER, 9router-pro $HEAD_PRO) -> v$NEW_TROUTER_VER" >>"$LOG_FILE" 2>&1
NEW_TROUTER_HEAD=$(git rev-parse HEAD)

if [ "$AUTO_PUSH" = "true" ]; then
  log "Pushing merged code to origin main..."
  git push origin main >>"$LOG_FILE" 2>&1 || log "Warning: git push failed"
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
  die "live healthcheck failed; rolled back to $BACKUP_ID"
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

log "RESUME DONE: $NEW_TROUTER_VER deployed cleanly."
