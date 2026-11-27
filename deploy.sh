# One-pass deploy for the InstaBox sentinel. Run it as:  bash deploy.sh
#
# Needs: gh (GitHub CLI) and a token with repo + workflow scope, exported as GH_TOKEN.
# Nothing here is secret except GH_TOKEN and the InstaBox key; both are read from the environment and
# never echoed.
set -euo pipefail

REPO_NAME="${REPO_NAME:-instabox-sentinel}"
# The machine this keeper watches. Override if you point it at a different box.
MACHINE_IDS="${MACHINE_IDS:-m_agq7wpealhzjdkyhdowfwncxaq}"

if [ -z "${GH_TOKEN:-}" ]; then
  echo "GH_TOKEN is not set. Export a token with repo+workflow scope, then re-run." >&2
  exit 2
fi
if [ -z "${INSTABOX_API_KEY:-}" ]; then
  echo "INSTABOX_API_KEY is not set (ibk_...). Export it, then re-run." >&2
  exit 2
fi

export GH_TOKEN
OWNER="$(gh api user -q .login)"
echo "deploying as $OWNER/$REPO_NAME"

cd "$(dirname "$0")"

# Create the repo if it does not exist yet. Public on purpose: GitHub Actions scheduled runs on public
# repos are free and unmetered, which is the whole reason this can run for 30 days unattended.
if ! gh repo view "$OWNER/$REPO_NAME" --json name >/dev/null 2>&1; then
  gh repo create "$REPO_NAME" --public --description "InstaBox free-plan keeper for ALEXA XMD"
fi

# Push. Token in the remote URL means no interactive auth and no credential helper on the machine.
git init -q 2>/dev/null || true
git config user.name "$OWNER"
git config user.email "$OWNER@users.noreply.github.com"
git add -A
git commit -qm "instabox sentinel: revive + pre-cap recycle + repo heartbeat" 2>/dev/null || true
git branch -M main
git remote remove origin 2>/dev/null || true
git remote add origin "https://x-access-token:${GH_TOKEN}@github.com/${OWNER}/${REPO_NAME}.git"
git push -f -u origin main

# The InstaBox key goes in as an Actions secret, where the workflow can read it. gh does the sealed-box
# encryption for you; doing that by hand against the API is the reason most guides skip this step.
printf '%s' "$INSTABOX_API_KEY" | gh secret set INSTABOX_API_KEY --repo "$OWNER/$REPO_NAME"

# Optional alerts. Without them a failed revive is only visible as a red run in the Actions tab.
if [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
  printf '%s' "$TELEGRAM_BOT_TOKEN" | gh secret set TELEGRAM_BOT_TOKEN --repo "$OWNER/$REPO_NAME"
fi
if [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
  printf '%s' "$TELEGRAM_CHAT_ID" | gh secret set TELEGRAM_CHAT_ID --repo "$OWNER/$REPO_NAME"
fi

echo
# Leave no token behind in .git/config; the push above was the only thing that needed it.
git remote set-url origin "https://github.com/${OWNER}/${REPO_NAME}.git"

echo "pushed. verifying the schedule registered:"
gh api "repos/$OWNER/$REPO_NAME/actions/workflows" --jq '.[] | {name, state, path}'
