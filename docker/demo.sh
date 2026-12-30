#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
case "${1:-help}" in
  start) exec npm run demo:preset -- local ;;
  stop|status|logs|verify|recover-lock|reset) exec npm run demo:preset -- "$1" ;;
  *) printf '%s\n' 'Usage: sh docker/demo.sh start|stop|status|logs|verify|recover-lock|reset' ;;
esac
