#!/bin/sh
# Renders every screen of the app with the network turned off and fails on any screen
# that does not render from the local store.
set -eu
exec node scripts/render-offline.mjs --all-screens
