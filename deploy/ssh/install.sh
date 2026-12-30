#!/bin/sh
# Serve ForgeHub's git over the host's standard SSH port 22, keeping sshd for
# administration. Run as root on the host that runs ForgeHub. Idempotent.
#
#   sudo ./install.sh [listen-port] [account]
#     listen-port: where ForgeHub's built-in SSH server listens on loopback (default 2222)
#     account:     the user clients connect as (default forge); give ForgeHub the same
#                  name in FORGEHUB_SSH_USER
#
# Afterwards set, for the ForgeHub container (see the end of this script's output):
#   FORGEHUB_SSH_PORT, FORGEHUB_SSH_PUBLIC_PORT=22, FORGEHUB_SSH_FORWARD_KEY
# and publish the SSH port on 127.0.0.1 only (FORGEHUB_SSH_BIND=127.0.0.1).
set -eu

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
port=${1:-2222}
case $port in ''|*[!0-9]*) echo "listen-port must be a number" >&2; exit 1 ;; esac
user=${2:-forge}
case $user in [a-z_]*) ;; *) echo "account must be a lowercase user name" >&2; exit 1 ;; esac
case $user in *[!a-z0-9_-]*) echo "account must be a lowercase user name" >&2; exit 1 ;; esac

# Tools the scripts need. Install rather than ask the admin to.
need=""
command -v ssh >/dev/null 2>&1 || need="$need openssh-client"
command -v ssh-keygen >/dev/null 2>&1 || need="$need openssh-client"
command -v base64 >/dev/null 2>&1 || need="$need coreutils"
if [ -n "$need" ]; then
  if command -v apt-get >/dev/null 2>&1; then apt-get install -y $need
  elif command -v dnf >/dev/null 2>&1; then dnf install -y openssh-clients coreutils
  elif command -v pacman >/dev/null 2>&1; then pacman -S --noconfirm --needed openssh coreutils
  elif command -v zypper >/dev/null 2>&1; then zypper install -y openssh-clients coreutils
  else echo "install an OpenSSH client and coreutils, then rerun" >&2; exit 1; fi
fi

# The account clients connect as. Locked password (sshd refuses '!' accounts)
# and a real shell (sshd runs the forced command through it).
if ! id "$user" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/var/lib/forgehub-$user" --shell /bin/sh "$user"
fi
usermod -p '*' "$user"

install -d -m 0750 -o root -g "$user" /etc/forgehub
if [ ! -f /etc/forgehub/forward_key ]; then
  ssh-keygen -q -t ed25519 -N '' -C forgehub-forward -f /etc/forgehub/forward_key
fi
chown "root:$user" /etc/forgehub/forward_key /etc/forgehub/forward_key.pub
chmod 0640 /etc/forgehub/forward_key
chmod 0644 /etc/forgehub/forward_key.pub
touch /etc/forgehub/known_hosts
chown "$user:$user" /etc/forgehub/known_hosts
chmod 0644 /etc/forgehub/known_hosts

cat > /etc/forgehub/ssh.conf <<CONF
FORGEHUB_SSH_LISTEN_PORT=$port
FORGEHUB_FORWARD_KEY=/etc/forgehub/forward_key
FORGEHUB_KNOWN_HOSTS=/etc/forgehub/known_hosts
CONF
chmod 0644 /etc/forgehub/ssh.conf

install -m 0755 -o root -g root "$here/forgehub-authorized-keys" /usr/local/sbin/forgehub-authorized-keys
install -m 0755 -o root -g root "$here/forgehub-shell" /usr/local/sbin/forgehub-shell
install -m 0755 -o root -g root "$here/doctor.sh" /usr/local/sbin/forgehub-ssh-doctor

# SELinux (#290): sshd runs the helper, and the helper's ssh, in sshd's own domain,
# which may not connect to ForgeHub's port; the lookup then fails and every key gets
# "Permission denied". Allow sshd's domains (sshd_t; sshd_session_t on EL10) exactly
# that. Labelling the port ssh_port_t would not help: only ssh_t may connect there.
# shortcut: covers listen ports 1024-32767 (unreserved_port_t), the default 2222 among them.
if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then
  if ! command -v checkmodule >/dev/null 2>&1 || ! command -v semodule_package >/dev/null 2>&1; then
    if command -v dnf >/dev/null 2>&1; then dnf install -y checkpolicy policycoreutils
    elif command -v apt-get >/dev/null 2>&1; then apt-get install -y checkpolicy semodule-utils policycoreutils
    elif command -v zypper >/dev/null 2>&1; then zypper install -y checkpolicy policycoreutils
    else echo "install checkpolicy and policycoreutils, then rerun" >&2; exit 1; fi
  fi
  se=$(mktemp -d)
  cat > "$se/forgehub-ssh.te" <<'TE'
module forgehub-ssh 1.0;
require { type unreserved_port_t; class tcp_socket name_connect; }
optional { require { type sshd_t; } allow sshd_t unreserved_port_t:tcp_socket name_connect; }
optional { require { type sshd_session_t; } allow sshd_session_t unreserved_port_t:tcp_socket name_connect; }
TE
  checkmodule -M -m -o "$se/forgehub-ssh.mod" "$se/forgehub-ssh.te"
  semodule_package -o "$se/forgehub-ssh.pp" -m "$se/forgehub-ssh.mod"
  semodule -i "$se/forgehub-ssh.pp"
  rm -rf "$se"
fi

# sshd must read drop-ins; older configs have no Include line.
main=/etc/ssh/sshd_config
if ! grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' "$main"; then
  # Include must come before the first Match block or it would sit inside it.
  cp "$main" "$main.forgehub-backup"
  { echo 'Include /etc/ssh/sshd_config.d/*.conf'; cat "$main.forgehub-backup"; } > "$main"
fi
install -d -m 0755 /etc/ssh/sshd_config.d
sed "s/^Match User forge\$/Match User $user/; s/^\(    AuthorizedKeysCommandUser \)forge\$/\1$user/" "$here/sshd_config.forgehub" > /etc/ssh/sshd_config.d/forgehub.conf
chmod 0644 /etc/ssh/sshd_config.d/forgehub.conf

# Never reload sshd into a broken config: that would lock the admin out.
if ! sshd -t; then
  rm -f /etc/ssh/sshd_config.d/forgehub.conf
  [ ! -f "$main.forgehub-backup" ] || cp "$main.forgehub-backup" "$main"
  echo "sshd rejected the config; reverted. Nothing was reloaded." >&2
  exit 1
fi
# The config is valid; apply it. A failed reload (no init system, unusual unit
# name) is reported, not fatal: the drop-in is in place and takes effect on the
# next sshd restart.
reloaded=0
for unit in sshd ssh; do
  if command -v systemctl >/dev/null 2>&1 && systemctl reload "$unit" 2>/dev/null; then reloaded=1; break; fi
  if command -v service >/dev/null 2>&1 && service "$unit" reload >/dev/null 2>&1; then reloaded=1; break; fi
done
if [ "$reloaded" -ne 1 ]; then
  echo "Could not reload sshd automatically. The config is valid and installed;" >&2
  echo "reload or restart sshd yourself (e.g. systemctl reload sshd) to apply it." >&2
fi

# Clients meet THIS host's sshd on 22, so these are the fingerprints ForgeHub
# should show them (Settings > SSH keys), not its own listener's.
host_fps=$(for f in /etc/ssh/ssh_host_*_key.pub; do
  [ -f "$f" ] && ssh-keygen -lf "$f" | awk '{ t = $NF; gsub(/[()]/, "", t); print t " " $2 }'
done | paste -sd, - | sed 's/,/, /g')

cat <<OUT

Host side is ready. Now configure ForgeHub (e.g. in .env):

  FORGEHUB_SSH_PORT=$port
  FORGEHUB_SSH_PUBLIC_PORT=22
  FORGEHUB_SSH_BIND=127.0.0.1
  FORGEHUB_SSH_FORWARD_KEY="$(cat /etc/forgehub/forward_key.pub)"
  FORGEHUB_SSH_HOST_FINGERPRINTS="$host_fps"
  FORGEHUB_SSH_USER=$user

then restart ForgeHub. Test from another machine:

  forge clone $user@<this-host>:<owner>/<repo>.git

Host-side trouble? sudo /usr/local/sbin/forgehub-ssh-doctor
OUT
