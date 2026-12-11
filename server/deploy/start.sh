#!/usr/bin/env bash
# Arranque manual en Linux/macOS: ./deploy/start.sh  (desde la carpeta server)
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source deploy/cobbleweb.env; set +a
exec node src/server.js
