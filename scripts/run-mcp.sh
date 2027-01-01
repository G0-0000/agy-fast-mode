#!/bin/sh
set -e
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
MJS="$SCRIPT_DIR/mcp-server.mjs"
export AGY_FAST_MODE_PLUGIN_ROOT="$PLUGIN_ROOT"

_aot_dis="${AGY_FAST_MODE_DISABLE_AOT:-}"
_aot_dis="${_aot_dis#"${_aot_dis%%[! 	]*}"}"
_aot_dis="${_aot_dis%"${_aot_dis##*[! 	]}"}"
case "$_aot_dis" in
  1|[Tt][Rr][Uu][Ee]) _aot_enabled=0 ;;
  *) _aot_enabled=1 ;;
esac

if [ "$_aot_enabled" -eq 1 ]; then
  CACHE_DIR="${AGY_FAST_MODE_CACHE_DIR:-${GEMINI_HOME:-$HOME/.gemini}/cache/agy-fast-mode}"
  HUB_ENV="$CACHE_DIR/hub.env"
  if [ -f "$HUB_ENV" ] && [ -r "$HUB_ENV" ]; then
    AOT_RUNTIME=""
    AOT_PROGRAM=""
    AOT_SOURCE=""
    while IFS='=' read -r k v; do
      case "$k" in
        AOT_RUNTIME) AOT_RUNTIME="$v" ;;
        AOT_PROGRAM) AOT_PROGRAM="$v" ;;
        AOT_SOURCE) AOT_SOURCE="$v" ;;
      esac
    done < "$HUB_ENV"
    if [ -n "$AOT_RUNTIME" ] && [ -f "$AOT_RUNTIME" ] && [ -x "$AOT_RUNTIME" ] && [ -n "$AOT_PROGRAM" ] && [ -f "$AOT_PROGRAM" ] && [ -r "$AOT_PROGRAM" ] && [ "$AOT_SOURCE" = "$MJS" ]; then
      if [ "$AOT_PROGRAM" -nt "$MJS" ]; then
        exec "$AOT_RUNTIME" --aot-program-file="$AOT_PROGRAM" "$@"
      fi
    fi
  fi
fi

exec node "$MJS" "$@"
