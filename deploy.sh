#!/usr/bin/env bash
#
# One-shot deploy for random-chat (aka "Meet New People"):
#
#   1. Redeploys the Next.js + custom WebSocket server (server.js) to Railway.
#      Railway is already linked (`railway status` shows project=random-chat,
#      service=random-chat). It runs `node server.js` via Nixpacks auto-detect.
#
#   2. Upserts the service into the PRODUCTION MongoDB (services collection)
#      with is_published=true. Uses DATABASE_URL from ../../backend/.env so you
#      don't have to copy-paste the connection string.
#
# Usage:
#   cd microservices/random-chat
#   ./deploy.sh                 # full deploy + publish
#   ./deploy.sh --skip-deploy   # only run register.py (re-publish, no code push)
#   ./deploy.sh --skip-register # only railway up (no Mongo changes)
#   ./deploy.sh --unpublish     # flip is_published=false; does NOT redeploy code
#
# Prerequisites (verified at run time):
#   - Railway CLI logged in (`railway whoami`) and linked to random-chat
#   - backend/.env contains DATABASE_URL pointing at prod Mongo
#   - Python available with `motor` installed (the backend venv already has it)
#
# Safety:
#   - Will refuse to run if backend/.env is missing or DATABASE_URL is unset.
#   - Will print exactly what it's about to change and require an interactive
#     "y" confirmation unless you pass --yes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
BACKEND_ENV="$REPO_ROOT/backend/.env"
REGISTRY_SERVICE_ID="meet-new-people-5332ad3c"

SKIP_DEPLOY=0
SKIP_REGISTER=0
UNPUBLISH=0
AUTO_YES=0
for arg in "$@"; do
  case "$arg" in
    --skip-deploy)   SKIP_DEPLOY=1 ;;
    --skip-register) SKIP_REGISTER=1 ;;
    --unpublish)     UNPUBLISH=1; SKIP_DEPLOY=1 ;;
    --yes|-y)        AUTO_YES=1 ;;
    -h|--help)
      sed -n '/^# *$/,/^set -/{/^set -/q; p;}' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

color() { printf '\033[%sm%s\033[0m\n' "$1" "$2"; }
info()  { color "1;36" "▶ $*"; }
ok()    { color "1;32" "✓ $*"; }
warn()  { color "1;33" "⚠ $*"; }
die()   { color "1;31" "✗ $*"; exit 1; }

# --- Preflight -----------------------------------------------------------------

info "Preflight checks"

command -v railway >/dev/null 2>&1 || die "railway CLI not found in PATH"
command -v python3 >/dev/null 2>&1 || die "python3 not found in PATH"

if ! railway whoami >/dev/null 2>&1; then
  die "railway CLI is not logged in — run 'railway login'"
fi

# Confirm Railway project linkage is still random-chat.
RAILWAY_STATUS="$(railway status 2>&1 || true)"
if ! grep -Eq "Project:[[:space:]]+random-chat" <<<"$RAILWAY_STATUS"; then
  die "random-chat is not linked to Railway — run 'railway link' and pick 'random-chat'"
fi

if ! grep -Eq "^[[:space:]]*random-chat$" <<<"$RAILWAY_STATUS"; then
  die "Railway service random-chat is not linked"
fi

[[ -f "$BACKEND_ENV" ]] || die "Missing $BACKEND_ENV — can't resolve prod DATABASE_URL"

# Extract DATABASE_URL without sourcing the whole .env (avoids surprises from
# other variables that might have quoting quirks).
DATABASE_URL="$(grep -E '^DATABASE_URL=' "$BACKEND_ENV" | head -1 | cut -d= -f2-)"
DATABASE_NAME="$(grep -E '^DATABASE_NAME=' "$BACKEND_ENV" | head -1 | cut -d= -f2- || true)"
DATABASE_NAME="${DATABASE_NAME:-mongolai}"

[[ -n "$DATABASE_URL" ]] || die "DATABASE_URL is empty in $BACKEND_ENV"

case "$DATABASE_URL" in
  mongodb+srv://*|mongodb://*)
    : ;;
  *)
    die "DATABASE_URL in $BACKEND_ENV doesn't look like a Mongo URL"
    ;;
esac

# Redact the password for printing.
REDACTED_URL="$(sed -E 's|(mongodb(\+srv)?://[^:]+:)[^@]+(@)|\1***\3|' <<<"$DATABASE_URL")"

ok "Railway: $(grep -E 'Project|Service|Environment' <<<"$RAILWAY_STATUS" | tr '\n' ' ')"
ok "Mongo:   $REDACTED_URL  (db=$DATABASE_NAME)"

if (( ! SKIP_DEPLOY )); then
  RAILWAY_VARIABLE_KEYS="$(railway variable list --service random-chat --json \
    | python3 -c 'import json,sys; print("\n".join(json.load(sys.stdin).keys()))')"
  REQUIRED_RAILWAY_VARIABLES=(
    NEXT_PUBLIC_WS_URL REDIS_URL BACKEND_URL SERVICE_ID TURN_URLS TURN_STATIC_AUTH_SECRET
  )
  for key in "${REQUIRED_RAILWAY_VARIABLES[@]}"; do
    if ! grep -qx "$key" <<<"$RAILWAY_VARIABLE_KEYS"; then
      die "Railway variable $key is missing for random-chat"
    fi
  done
  ok "Railway runtime variables are configured"
fi

# Pick a Python interpreter that has `motor` installed. Prefer the backend venv
# (it definitely has motor). Fall back to system python3.
PYTHON="python3"
VENV_PY="$REPO_ROOT/backend/venv/bin/python"
if [[ -x "$VENV_PY" ]]; then
  if "$VENV_PY" -c "import motor" >/dev/null 2>&1; then
    PYTHON="$VENV_PY"
    ok "Using backend venv python ($PYTHON)"
  fi
fi
if ! "$PYTHON" -c "import motor" >/dev/null 2>&1; then
  die "motor not installed for $PYTHON — run: $PYTHON -m pip install motor"
fi

# --- Confirm -------------------------------------------------------------------

echo
if (( UNPUBLISH )); then
  warn "About to set is_published=FALSE for '$REGISTRY_SERVICE_ID' in PROD Mongo."
else
  if (( SKIP_DEPLOY )); then
    warn "About to run register.py against PROD Mongo (no code redeploy)."
  elif (( SKIP_REGISTER )); then
    warn "About to redeploy server.js + Next app to Railway prod (no Mongo changes)."
  else
    warn "About to:"
    warn "  1) railway up  → redeploy server.js + Next app to Railway prod"
    warn "  2) register.py → update $REGISTRY_SERVICE_ID in PROD Mongo with is_published=TRUE"
  fi
fi

if (( ! AUTO_YES )); then
  read -r -p "Continue? [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || die "Aborted by user."
fi

# --- Deploy --------------------------------------------------------------------

if (( ! SKIP_DEPLOY )); then
  info "Deploying to Railway (this streams build logs)…"
  railway up --detach
  ok "railway up completed"
fi

# --- Publish -------------------------------------------------------------------

if (( ! SKIP_REGISTER )); then
  info "Running register.py against prod Mongo…"
  REGISTER_ARGS=(
    --mongo-url "$DATABASE_URL"
    --db-name   "$DATABASE_NAME"
    --iframe-url "https://random-chat-production-31c3.up.railway.app"
  )
  if (( UNPUBLISH )); then
    REGISTER_ARGS+=(--unpublish)
  fi
  "$PYTHON" "$SCRIPT_DIR/register.py" "${REGISTER_ARGS[@]}"
  ok "register.py completed"
fi

echo
ok "All done."
if (( UNPUBLISH )); then
  echo "  → $REGISTRY_SERVICE_ID is now UNPUBLISHED (hidden from /explore)."
else
  echo "  → Live at: https://random-chat-production-31c3.up.railway.app"
  echo "  → Visible on the Usion explore tab as 'Meet New People'."
  echo "  → Smoke-test: open the service in the app, match with a second device,"
  echo "    tap Next, then 'Please go back · 500₮' to verify the paid reconnect."
fi
