#!/bin/sh
# Refuses a production deploy from a session: production is deployed by the release
# workflow after a pull request is reviewed and merged.
input=$(cat)
case "$input" in
  *deploy:prod*|*"--env production"*|*"--env=production"*)
    echo "deploy-guard: production deploys run from the release workflow after review, never from a session. Push the branch and open a pull request instead." >&2
    exit 2 ;;
esac
exit 0
