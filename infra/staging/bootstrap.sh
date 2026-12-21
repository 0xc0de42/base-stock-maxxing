#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
install -d -m 0755 /opt/fusion /var/lib/fusion
apt-get update
apt-get install -y docker.io docker-compose-v2 git ca-certificates curl
systemctl enable --now docker
docker --version
docker compose version
# Allocate modest swap to survive temporary spikes, not as a substitute for RAM.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
fi
if ! swapon --show=NAME --noheadings | grep -Fxq /swapfile; then swapon /swapfile; fi
grep -Fqx '/swapfile none swap sw 0 0' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
install -d -m 0755 /var/lib/fusion-bootstrap
date -u +%FT%TZ > /var/lib/fusion-bootstrap/ready
