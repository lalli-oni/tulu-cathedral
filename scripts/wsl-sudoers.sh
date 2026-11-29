#!/usr/bin/env bash
# Lets the tulu daemon start/stop ComfyUI without a password, and nothing else.
# Run inside WSL (Ubuntu-24.04) as tulu:  bash scripts/wsl-sudoers.sh
set -euo pipefail
user="${1:-$(id -un)}"
systemctl="$(command -v systemctl)"
rule="$user ALL=(root) NOPASSWD: $systemctl start comfyui, $systemctl stop comfyui, $systemctl restart comfyui"
tmp="$(mktemp)"
printf '# Managed by tulu-cathedral/scripts/wsl-sudoers.sh\n%s\n' "$rule" > "$tmp"
sudo visudo -cf "$tmp"
sudo install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/tulu-daemon
rm -f "$tmp"
echo "Installed /etc/sudoers.d/tulu-daemon:"
echo "  $rule"
echo "Test: sudo -n systemctl stop comfyui && sudo -n systemctl start comfyui"
