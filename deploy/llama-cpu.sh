#!/usr/bin/env bash
# Launch exactly one local model. Use two listeners for independent stages.
set -euo pipefail
if [[ $# != 2 || ! -f $2 ]]; then
    printf '%s\n' '{"type":"error","message":"Use bash deploy/llama-cpu.sh boundaries|annotate /path/to/local.gguf"}' >&2
    exit 64
fi
case "$1" in
    boundaries) port=8080; alias=model0 ;;
    annotate) port=8081; alias=model1 ;;
    *) printf '%s\n' '{"type":"error","message":"Choose boundaries or annotate"}' >&2; exit 64 ;;
esac
runner=()
if command -v background-run >/dev/null; then runner=(background-run); fi
cache=()
if [[ -n ${AUTODOCS_SLOT_DIR:-} ]]; then
    umask 077
    mkdir -p -- "$AUTODOCS_SLOT_DIR/$1"
    cache=(--slot-save-path "$AUTODOCS_SLOT_DIR/$1/")
fi
exec "${runner[@]}" "${LLAMA_SERVER:-llama-server}" --host 127.0.0.1 --port "${PORT:-$port}" \
  --model "$2" --alias "$alias" --ctx-size "${AUTODOCS_CONTEXT_TOKENS:-8192}" --parallel 1 "${cache[@]}" \
  --threads "${AUTODOCS_MODEL_THREADS:-4}" --n-gpu-layers 0 --jinja
