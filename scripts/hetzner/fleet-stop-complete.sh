#!/usr/bin/env bash
# Compatibility entrypoint: all GPU operations use the active Vast provider.
exec bash "$(dirname "${BASH_SOURCE[0]}")/vast-compat.sh" fleet-teardown.py "$@"
