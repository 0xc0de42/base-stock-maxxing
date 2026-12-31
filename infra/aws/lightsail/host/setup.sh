#!/usr/bin/env bash
# Prepares a Fusion staging host: Docker, log rotation, accounts, directories and systemd units.
# Repeatable and free of secrets. It never starts, stops or replaces a container, and it leaves
# credentials, volumes and the active release alone. Cloud-init runs it once; on an existing
# host the operator copies this directory and runs `sudo bash setup.sh`.
set -euo pipefail
umask 022

SETUP_VERSION=1
# Docker's published apt signing key (https://docs.docker.com/engine/install/ubuntu/).
DOCKER_KEY_FINGERPRINT=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
# Isolated bridge gateways in deploy/compose.yaml need Engine 28; optional env files need Compose 2.24.
MINIMUM_ENGINE=28.0
MINIMUM_COMPOSE=2.24
UNITS=(fusion-runtime.service fusion-credential.service fusion-credential.timer)

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# Prefix for tests with stubbed system commands; sudo and cloud-init never set it.
root=${FUSION_SETUP_ROOT:-}
host_root=$root/opt/base-stock

fail() { echo "fusion-host-setup: $1" >&2; exit 1; }

require_supported_host() {
  test "$(id -u)" = 0 || fail ROOT_REQUIRED
  # shellcheck source=/dev/null
  . "$root/etc/os-release"
  test "${ID:-}:${VERSION_ID:-}" = ubuntu:24.04 || fail UNSUPPORTED_OPERATING_SYSTEM
  test "$(dpkg --print-architecture)" = amd64 || fail UNSUPPORTED_ARCHITECTURE
}

# Shares the deployment lock and never runs beside, or clears, another writer's lease.
take_deployment_lock() {
  mkdir -p "$host_root"
  exec 9> "$host_root/deployment.lock"
  flock -w 60 9 || fail DEPLOYMENT_LOCK_BUSY
  test ! -e "$host_root/deployment.active" || fail DEPLOYMENT_ACTIVE
}

# Settings reach a running daemon only on its next restart, so an existing different file is refused.
configure_docker() {
  local file=$root/etc/docker/daemon.json
  if test -e "$file"; then
    cmp -s "$source_dir/daemon.json" "$file" || fail DOCKER_CONFIGURATION_DIFFERS
    return
  fi
  if command -v dockerd > /dev/null; then fail DOCKER_CONFIGURATION_MISSING; fi
  install -D -m 0644 "$source_dir/daemon.json" "$file"
}

install_docker() {
  if command -v dockerd > /dev/null; then return; fi
  local keyring=$root/etc/apt/keyrings/docker.asc downloaded
  export DEBIAN_FRONTEND=noninteractive
  local apt=(apt-get -o DPkg::Lock::Timeout=600 -y --no-install-recommends)
  "${apt[@]}" update
  "${apt[@]}" install ca-certificates curl gnupg
  downloaded=$(mktemp)
  curl --fail --silent --show-error --proto '=https' --max-time 60 --output "$downloaded" https://download.docker.com/linux/ubuntu/gpg
  gpg --batch --show-keys --with-colons "$downloaded" | grep -qx "fpr:::::::::$DOCKER_KEY_FINGERPRINT:" || fail DOCKER_KEY_MISMATCH
  install -D -m 0644 "$downloaded" "$keyring"
  rm -f "$downloaded"
  mkdir -p "$root/etc/apt/sources.list.d"
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
    > "$root/etc/apt/sources.list.d/docker.list"
  "${apt[@]}" update
  "${apt[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  # An unattended upgrade would restart the daemon, and Anvil with it.
  apt-mark hold docker-ce docker-ce-cli containerd.io docker-compose-plugin
}

at_least() { test "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$1"; }

verify_docker() {
  engine=$(docker version --format '{{.Server.Version}}') || fail DOCKER_UNAVAILABLE
  compose=$(docker compose version --short) || fail DOCKER_COMPOSE_UNAVAILABLE
  at_least "$MINIMUM_ENGINE" "$engine" || fail DOCKER_ENGINE_TOO_OLD
  at_least "$MINIMUM_COMPOSE" "${compose#v}" || fail DOCKER_COMPOSE_TOO_OLD
}

# Containers use these numbers directly. Named entries keep another package from claiming them.
reserve_group() {
  local entry
  if entry=$(getent group "$2"); then test "${entry%%:*}" = "$1" || fail "GROUP_ID_TAKEN $2"; return; fi
  groupadd --system --gid "$2" "$1"
}
reserve_user() {
  local entry
  reserve_group "$1" "$2"
  if entry=$(getent passwd "$2"); then test "${entry%%:*}" = "$1" || fail "USER_ID_TAKEN $2"; return; fi
  useradd --system --uid "$2" --gid "$2" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$1"
}
create_accounts() {
  reserve_user fusion-api 10001
  reserve_user fusion-fork 10002
  reserve_user fusion-ponder 10003
  reserve_user fusion-reader 10004
  reserve_user fusion-jobs 10005
  reserve_user fusion-frontend 10006
  reserve_group fusion-runtime 11001
  reserve_group fusion-operations 11002
  # The host status probe drops to this account to read the deployment socket.
  reserve_user fusion-deploy 11003
  reserve_group fusion-health 11004
  reserve_group fusion-binding 11005
  reserve_group fusion-service 11006
  reserve_group fusion-approval 11007
}

# Existing directories keep their contents and mode. Only a missing one is created.
create_directories() {
  local directory
  for directory in bin releases; do
    test -d "$host_root/$directory" || install -d -m 0755 "$host_root/$directory"
  done
  for directory in env env/stage backups state; do
    test -d "$host_root/$directory" || install -d -m 0700 "$host_root/$directory"
  done
}

install_units() {
  local unit
  install -D -m 0644 "$source_dir/fusion-stage.conf" "$root/etc/tmpfiles.d/fusion-stage.conf"
  for unit in "${UNITS[@]}"; do
    install -D -m 0644 "$source_dir/$unit" "$root/etc/systemd/system/$unit"
  done
  systemd-tmpfiles --create /etc/tmpfiles.d/fusion-stage.conf
  systemctl daemon-reload
  # Enabled for the next boot, never started here. Without a release its condition keeps it idle.
  systemctl enable fusion-runtime.service
  test "$(systemctl is-enabled fusion-runtime.service)" = enabled || fail BOOT_UNIT_NOT_ENABLED
  # The timer only extends an existing release's credential and has the same condition.
  systemctl enable --now fusion-credential.timer
  test "$(systemctl is-enabled fusion-credential.timer)" = enabled || fail CREDENTIAL_TIMER_NOT_ENABLED
}

# Written last, so its presence means that everything above was verified.
record_configuration() {
  local record=$host_root/host-setup.json digest
  digest=$(cd "$source_dir" && sha256sum setup.sh daemon.json fusion-stage.conf "${UNITS[@]}" | sha256sum | cut -d ' ' -f 1)
  printf '{"version":%s,"filesSha256":"%s","engine":"%s","compose":"%s"}\n' \
    "$SETUP_VERSION" "$digest" "$engine" "$compose" > "$record.next"
  chmod 0644 "$record.next"
  mv -Tf "$record.next" "$record"
}

require_supported_host
take_deployment_lock
rm -f "$host_root/host-setup.json"
configure_docker
install_docker
verify_docker
create_accounts
create_directories
install_units
record_configuration
echo "fusion-host-setup: version $SETUP_VERSION verified"
