#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
case "${1:-help}" in
  start) docker compose up -d --build ;;
  stop) docker compose down ;;
  status) docker compose ps -a ;;
  logs) docker compose logs -f --tail=80 ;;
  verify)
    docker compose run --rm --no-deps bootstrap node node_modules/.cache/fusion-demo/bootstrap.cjs --verify
    docker compose run --rm --no-deps populate node /app/scripts/demo/check.cjs
    ;;
  recover-lock)
    docker compose stop populate
    docker compose run --rm --no-deps populate node -e 'require("node:fs").rmSync("/demo/population/runner.lock", {force:true})'
    printf '%s\n' 'Lock removed; journals are unchanged. Resume with docker compose up -d populate.'
    ;;
  reset)
    docker compose down --volumes
    printf '%s\n' 'This Compose project’s chain, deployments, population journals and metadata have been removed.'
    ;;
  *) printf '%s\n' 'Usage: sh docker/demo.sh start|stop|status|logs|verify|recover-lock|reset' ;;
esac
