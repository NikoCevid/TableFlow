#!/usr/bin/env bash
# Prepares a fresh Ubuntu LTS server (24.04 or 26.04) for TableFlow (A-217).
#
#   scp infrastructure/server/setup.sh root@<server>:/root/
#   ssh root@<server> bash /root/setup.sh
#
# Run it as root, on a server that was created WITH an SSH key. It can be run
# again at any time: every step first looks, then changes.
#
#   - the user `tableflow` with root's SSH keys (no password); /opt/tableflow
#   - SSH: keys only, no root sign-in
#   - firewall: in from outside 22, 80, 443 only
#   - fail2ban on SSH; security updates by themselves, reboot at 04:30 if needed
#   - Docker from its own repository, bounded log files
#   - 2 GB of swap, time zone Europe/Zagreb, the nightly backup timer
#
# Before closing the root session, sign in as `tableflow` from a SECOND
# terminal. Root can no longer sign in over SSH afterwards.
set -euo pipefail

APP_USER=tableflow
APP_DIR=/opt/tableflow
TIME_ZONE=Europe/Zagreb
SWAP_SIZE=2G

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'setup: %s\n' "$*" >&2; exit 1; }

[[ ${EUID} -eq 0 ]] || fail 'run it as root'
# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}-${VERSION_ID:-}" in
  ubuntu-24.04 | ubuntu-26.04) ;;
  *) fail "expected Ubuntu 24.04 or 26.04 LTS, found ${PRETTY_NAME:-unknown}" ;;
esac
# Without a key here, the SSH step below would lock everybody out.
grep -qE '^(ssh-(ed25519|rsa)|ecdsa-sha2|sk-)' /root/.ssh/authorized_keys 2>/dev/null \
  || fail '/root/.ssh/authorized_keys has no key: create the server with an SSH key first'

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

step 'System packages'
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get install -y -q ca-certificates curl ufw fail2ban unattended-upgrades python3-systemd
timedatectl set-timezone "${TIME_ZONE}"

step "User ${APP_USER}"
id -u "${APP_USER}" >/dev/null 2>&1 || adduser --disabled-password --gecos '' "${APP_USER}"
install -d -m 700 -o "${APP_USER}" -g "${APP_USER}" "/home/${APP_USER}/.ssh"
if [[ ! -s "/home/${APP_USER}/.ssh/authorized_keys" ]]; then
  install -m 600 -o "${APP_USER}" -g "${APP_USER}" \
    /root/.ssh/authorized_keys "/home/${APP_USER}/.ssh/authorized_keys"
fi
install -d -m 750 -o "${APP_USER}" -g "${APP_USER}" "${APP_DIR}"
# The account has no password, so sudo cannot ask for one. It may use Docker,
# which is as powerful as root anyway: its SSH key IS the key to the server.
# Keep that key under a passphrase.
printf '%s ALL=(ALL) NOPASSWD:ALL\n' "${APP_USER}" > /etc/sudoers.d/90-tableflow
chmod 440 /etc/sudoers.d/90-tableflow
visudo -cf /etc/sudoers.d/90-tableflow >/dev/null

step 'SSH: keys only, no root'
# 00-: sshd takes the FIRST value it reads, and cloud-init writes 50-*.conf.
cat > /etc/ssh/sshd_config.d/00-tableflow.conf <<CONF
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowUsers ${APP_USER}
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowAgentForwarding no
CONF
install -d -m 755 /run/sshd
sshd -t || fail 'sshd does not accept the new configuration; nothing was reloaded'
systemctl reload ssh 2>/dev/null || systemctl restart ssh

step 'Firewall: 22, 80, 443'
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp comment 'SSH'
ufw allow 80/tcp comment 'HTTP (redirect, certificates)'
ufw allow 443/tcp comment 'HTTPS'
ufw allow 443/udp comment 'HTTPS (HTTP/3)'
ufw --force enable
systemctl enable ufw

step 'fail2ban on SSH'
cat > /etc/fail2ban/jail.d/tableflow.conf <<'CONF'
[sshd]
enabled = true
backend = systemd
# The default looks for sshd.service (here it is ssh.service) or a process `sshd`
# (from OpenSSH 9.8 on, `sshd-session`): on a newer Ubuntu it would see nothing.
journalmatch = _SYSTEMD_UNIT=ssh.service + _COMM=sshd + _COMM=sshd-session
maxretry = 5
findtime = 10m
bantime = 1h
CONF
systemctl enable --now fail2ban
systemctl restart fail2ban

step 'Security updates by themselves'
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
cat > /etc/apt/apt.conf.d/52tableflow <<'CONF'
// After the nightly backup (03:15), long before any café opens. The services
// start again by themselves (restart: unless-stopped).
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
CONF
systemctl enable --now unattended-upgrades

step 'Docker'
if ! command -v docker >/dev/null; then
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod 644 /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$(dpkg --print-architecture)" "${VERSION_CODENAME}" > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi
install -d -m 755 /etc/docker
cat > /etc/docker/daemon.json.new <<'CONF'
{
  "live-restore": true,
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" }
}
CONF
if ! cmp -s /etc/docker/daemon.json.new /etc/docker/daemon.json; then
  mv /etc/docker/daemon.json.new /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable docker
usermod -aG docker "${APP_USER}"

step 'Swap'
if [[ -z "$(swapon --show --noheadings)" ]]; then
  fallocate -l "${SWAP_SIZE}" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
echo 'vm.swappiness = 10' > /etc/sysctl.d/60-tableflow.conf
sysctl -q -p /etc/sysctl.d/60-tableflow.conf

step 'Nightly backup at 03:15'
cat > /etc/systemd/system/tableflow-backup.service <<CONF
[Unit]
Description=TableFlow: encrypted database and image backup
Wants=network-online.target
After=network-online.target docker.service
ConditionPathExists=${APP_DIR}/images.env

[Service]
Type=oneshot
User=${APP_USER}
WorkingDirectory=${APP_DIR}
# Through bash: files copied from Windows have no executable bit.
ExecStart=/bin/bash ${APP_DIR}/backup.sh
TimeoutStartSec=2h
CONF
cat > /etc/systemd/system/tableflow-backup.timer <<'CONF'
[Unit]
Description=TableFlow: backup every night

[Timer]
OnCalendar=*-*-* 03:15:00
# The server was off at 03:15: run as soon as it is back.
Persistent=true

[Install]
WantedBy=timers.target
CONF
systemctl daemon-reload
systemctl enable --now tableflow-backup.timer

step 'Done'
ufw status verbose
sshd -T | grep -E '^(permitrootlogin|passwordauthentication|allowusers) '
docker --version
docker compose version
cat <<DONE

Now, from a SECOND terminal (keep this one open until it works):
  ssh ${APP_USER}@<server>
DONE
