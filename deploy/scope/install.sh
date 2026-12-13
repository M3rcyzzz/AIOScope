#!/bin/sh
# Run from the verified, extracted kit. No inference service is edited or restarted.
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd "$(dirname "$0")"
if [ "$(id -u)" != 0 ]; then
    echo "Usage: sudo ./install.sh INFERENCE_USER | rollback | uninstall" >&2
    exit 2
fi
sha256sum --strict --quiet -c SHA256SUMS
exec /usr/bin/python3 -I ./install.py "$@"
