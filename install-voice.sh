#!/usr/bin/env bash
# Chatterbox uses a different Python/Torch/NumPy stack from Whisper.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
envdir="${XDG_DATA_HOME:-$HOME/.local/share}/scribe/chatterbox"

if ! command -v ffmpeg >/dev/null; then
  echo "Audiobooks need FFmpeg. Install it with sudo apt install ffmpeg"
  exit 1
fi
python=""
for candidate in "${PYTHON:-}" python3.11 python3.12 python3.10 python3; do
  if "$candidate" -c 'import ensurepip, sys; sys.exit(not (3, 10) <= sys.version_info < (3, 13))' 2>/dev/null; then
    python="$candidate"
    break
  fi
done
if [ -z "$python" ]; then
  echo "Choose Python 3.10–3.12 with venv, e.g. PYTHON=python3.12 ./install-voice.sh"
  exit 1
fi

echo "Installing Chatterbox Multilingual in $envdir…"
"$python" -m venv "$envdir"
"$envdir/bin/python" -m pip install --quiet chatterbox-tts==0.1.7
"$envdir/bin/python" -I "$here/scribe/narrate.py" --download
echo "Ready. Choose Create audiobook in Scribe."
