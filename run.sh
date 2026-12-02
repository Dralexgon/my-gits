#!/usr/bin/env bash
# Starts my-gits on http://localhost:8470 (the hub's ▶ Start runs this).
cd "$(dirname "$0")" && exec python3 server.py "$@"
