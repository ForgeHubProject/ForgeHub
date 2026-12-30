#!/bin/sh
# Diagnose why SSH on this host refuses registered keys (ForgeHub issue #290).
# One command for the server admin; each check maps to one link in the chain
#   client -> host sshd -> AuthorizedKeysCommand helper -> inner ssh -> container
# Usage (as root on the host):
#   forgehub-ssh-doctor [account] [fingerprint]
#     account:      user clients connect as (default: the drop-in's Match User, else forge)
#     fingerprint:  SHA256:... of a registered key (get it from Settings > SSH keys)
# Prints ok:/FAIL:/SKIP per check and "N of 5 checks passed" at the end.
# Exit 0 when every check passed, 1 otherwise. No bashisms (POSIX sh, set -u).
set -u

CONF_FILE=/etc/forgehub/ssh.conf
DROPIN=/etc/ssh/sshd_config.d/forgehub.conf
HELPER=/usr/local/sbin/forgehub-authorized-keys
FORCED_CMD=/usr/local/sbin/forgehub-shell

case ${1:-} in
  -h|--help)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root (sudo forgehub-ssh-doctor)" >&2
  exit 1
fi

if [ ! -f "$CONF_FILE" ]; then
  echo "FAIL: $CONF_FILE not found; deploy/ssh/install.sh was not run on this host" >&2
  exit 1
fi
# shellcheck disable=SC1090
. "$CONF_FILE"
PORT=${FORGEHUB_SSH_LISTEN_PORT:-2222}
FORWARD_KEY=${FORGEHUB_FORWARD_KEY:-/etc/forgehub/forward_key}
KNOWN_HOSTS=${FORGEHUB_KNOWN_HOSTS:-/etc/forgehub/known_hosts}

account=${1:-}
if [ -z "$account" ] && [ -f "$DROPIN" ]; then
  account=$(awk '/^Match User /{print $3; exit}' "$DROPIN")
fi
account=${account:-forge}

fp=${2:-}


# Validate before either value is interpolated into a root-run su -c command.
case $account in
  [a-z_]*) ;;
  *) echo "account '$account' must start with a lowercase letter or underscore" >&2; exit 1 ;;
esac
case $account in
  *[!a-z0-9_-]*) echo "account '$account' must be a lowercase user name" >&2; exit 1 ;;
esac
if [ -n "$fp" ]; then
  case $fp in
    SHA256:*) ;;
    *) echo "fingerprint must look like SHA256:<base64> (Settings > SSH keys)" >&2; exit 1 ;;
  esac
  case $fp in
    *[!A-Za-z0-9+/=:]*) echo "fingerprint contains unexpected characters" >&2; exit 1 ;;
  esac
fi

passed=0
skipped=0
failed=0

# Each check returns 0 (pass), 1 (fail) or 2 (skipped).
ok() { echo "ok: $1"; return 0; }
fail() { echo "FAIL: $1"; return 1; }
skip() { echo "SKIP: $1"; return 2; }

# ---- Check 1: sshd effective config + helper scripts on disk ----
check1() {
  if [ ! -f "$DROPIN" ]; then
    fail "$DROPIN missing; run deploy/ssh/install.sh"
    return 1
  fi

  # A syntax error makes sshd -T unusable; report it here once (check 5 repeats the test).
  sshd_out=$(sshd -T -C "user=$account" 2>&1) || {
    fail "sshd -T -C user=$account failed: $(printf '%s' "$sshd_out" | tr '\n' ' '); is sshd valid (sshd -t)?"
    return 1
  }

  cmd=$(printf '%s\n' "$sshd_out" | awk '$1=="authorizedkeyscommand"{print $2; exit}')
  cmd_user=$(printf '%s\n' "$sshd_out" | awk '$1=="authorizedkeyscommanduser"{print $2; exit}')

  if [ "$cmd" != "$HELPER" ]; then
    fail "effective AuthorizedKeysCommand is '${cmd:-unset}', expected $HELPER (drop-in not loaded? Include /etc/ssh/sshd_config.d/*.conf missing from /etc/ssh/sshd_config, or sshd not restarted)"
    return 1
  fi
  if [ "$cmd_user" != "$account" ]; then
    fail "AuthorizedKeysCommandUser is '${cmd_user:-unset}', expected $account (check $DROPIN, then run install.sh)"
    return 1
  fi

  for f in "$HELPER" "$FORCED_CMD"; do
    if [ ! -f "$f" ]; then
      fail "$f missing; run deploy/ssh/install.sh"
      return 1
    fi
    if [ ! -x "$f" ]; then
      fail "$f not executable; fix with: chmod 0755 $f"
      return 1
    fi
    owner=$(stat -c '%U' "$f" 2>/dev/null || stat -f '%Su' "$f" 2>/dev/null) || owner=unknown
    if [ "$owner" != "root" ]; then
      fail "$f owned by '$owner', expected root; fix with: chown root:root $f"
      return 1
    fi
  done

  # With no arguments the helper must refuse (exit 1, no output). Anything else
  # means the installed file is not the expected script.
  noarg_out=$("$HELPER" 2>/dev/null) && noarg_rc=0 || noarg_rc=$?
  if [ "$noarg_rc" -eq 0 ] || [ -n "$noarg_out" ]; then
    fail "$HELPER with no arguments printed output or exited 0 (rc=$noarg_rc); reinstall it: run deploy/ssh/install.sh"
    return 1
  fi

  ok "sshd hands '$account' to $HELPER as $account; helpers installed, executable, root-owned, helper rejects empty invocation"
  return 0
}

# ---- Check 2: the helper answers (as the account user, like sshd runs it) ----
check2() {
  if [ -z "$fp" ]; then
    skip "no fingerprint given; pass one as arg 2 (Settings > SSH keys shows SHA256:...)"
    return 2
  fi

  # The helper echoes the presented key back for unregistered keys by design
  # (public-repo read-only), so success = exit 0 + exactly one restrict,command= line.
  # Judge stdout only; ssh warnings on stderr must not count as output lines.
  errfile=$(mktemp)
  chmod 0666 "$errfile"   # the su'd helper writes its stderr here
  helper_out=$(su -s /bin/sh "$account" -c "$HELPER '$fp' ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIForgeHubDoctorTestKeyPlaceholder0000" 2>"$errfile")
  helper_rc=$?
  helper_err=$(tr '\n' ' ' < "$errfile")
  rm -f "$errfile"

  if [ "$helper_rc" -ne 0 ]; then
    fail "helper exited $helper_rc as user $account${helper_err:+: $helper_err}"
    return 1
  fi

  lines=$(printf '%s\n' "$helper_out" | grep -c .)
  if [ "$lines" -ne 1 ]; then
    fail "helper printed $lines line(s), expected exactly 1: $helper_out"
    return 1
  fi
  case $helper_out in
    *restrict,command=*)
      ok "helper exits 0 and prints one restrict,command= line (key registered or read-only fallback)"
      return 0
      ;;
    *)
      fail "helper output lacks restrict,command= : $helper_out"
      return 1
      ;;
  esac
}

# ---- Check 3: the inner transport (same ssh call the helper makes) ----
check3() {
  if [ -z "$fp" ]; then
    skip "no fingerprint given; pass one as arg 2"
    return 2
  fi
  if [ ! -f "$FORWARD_KEY" ]; then
    fail "forward key $FORWARD_KEY missing; run deploy/ssh/install.sh"
    return 1
  fi

  # Runs as the account, exactly as sshd runs the helper (AuthorizedKeysCommandUser).
  inner_out=$(su -s /bin/sh "$account" -c "ssh -T -q -l _keys -p '$PORT' -i '$FORWARD_KEY' \
    -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=5 \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='$KNOWN_HOSTS' \
    127.0.0.1 'forgehub-authorized-key $fp'" 2>&1)
  inner_rc=$?

  if [ "$inner_rc" -eq 0 ]; then
    ok "inner ssh to 127.0.0.1:$PORT as _keys answered (container reachable, forward key accepted)"
    return 0
  fi

  case $inner_out in
    *"Connection refused"*|*"connection refused"*)
      fail "connection refused: the container is not listening/publishing on 127.0.0.1:$PORT (check FORGEHUB_SSH_PORT=$PORT and FORGEHUB_SSH_BIND=127.0.0.1, then restart ForgeHub)"
      ;;
    *"Permission denied"*|*"permission denied"*)
      fail "permission denied: the container's FORGEHUB_SSH_FORWARD_KEY does not match $FORWARD_KEY.pub (paste /etc/forgehub/forward_key.pub into the container env, restart ForgeHub)"
      ;;
    *"Host key verification failed"*|*"REMOTE HOST IDENTIFICATION"*|*"host key"*)
      fail "host key mismatch: stale entry in $KNOWN_HOSTS; fix with: ssh-keygen -R \"[127.0.0.1]:$PORT\" -f $KNOWN_HOSTS"
      ;;
    *"Connection timed out"*|*"timed out"*)
      fail "timeout: container unreachable on 127.0.0.1:$PORT (is ForgeHub running?)"
      ;;
    *"No route to host"*|*"Network is unreachable"*)
      fail "network unreachable: loopback routing or container network broken"
      ;;
    *)
      fail "inner ssh exited $inner_rc: $inner_out"
      ;;
  esac
  return 1
}

# ---- Check 4: SELinux denials against the chain ----
check4() {
  if ! command -v selinuxenabled >/dev/null 2>&1 || ! selinuxenabled 2>/dev/null; then
    ok "SELinux not enabled; nothing to check here"
    return 0
  fi

  enforce=$(getenforce 2>/dev/null || echo Unknown)
  echo "  SELinux mode: $enforce"

  denials=""
  if command -v ausearch >/dev/null 2>&1; then
    denials=$(ausearch -m avc -ts today 2>/dev/null | grep -Ei 'forgehub|sshd' | tail -5)
  fi
  if [ -z "$denials" ] && command -v journalctl >/dev/null 2>&1; then
    denials=$(journalctl -k --since today 2>/dev/null | grep -Ei 'avc.*forgehub|avc.*sshd' | tail -5)
  fi

  if [ -z "$denials" ]; then
    ok "SELinux $enforce, no forgehub/sshd AVC denials today"
    return 0
  fi

  echo "$denials" | sed 's/^/  avc: /'
  if printf '%s\n' "$denials" | grep -q 'name_connect'; then
    fail "SELinux blocks sshd's connect to the container port; the policy module install.sh ships covers this — re-run deploy/ssh/install.sh (or: ausearch -m avc -ts today | audit2allow -M forgehub-ssh && semodule -i forgehub-ssh.pp)"
    return 1
  fi
  ok "SELinux $enforce; denials found but none are the known tcp_socket name_connect case"
  return 0
}

# ---- Check 5: sshd live state and recent AuthorizedKeysCommand failures ----
check5() {
  sshd_err=$(sshd -t 2>&1) || { fail "sshd config invalid: $sshd_err"; return 1; }

  active=""
  for unit in sshd ssh; do
    if command -v systemctl >/dev/null 2>&1; then
      state=$(systemctl is-active "$unit" 2>/dev/null) || state=""
      [ "$state" = "active" ] && { active=$unit; break; }
    fi
    if command -v service >/dev/null 2>&1 && service "$unit" status >/dev/null 2>&1; then
      active=$unit
      break
    fi
  done
  if [ -z "$active" ]; then
    fail "sshd service is not running; fix with: systemctl start sshd"
    return 1
  fi

  # Informational: sshd's own record of helper failures.
  if command -v journalctl >/dev/null 2>&1; then
    ak_fail=$(journalctl -u "$active" -n 30 --no-pager 2>/dev/null | grep -i 'AuthorizedKeysCommand' | tail -5)
    if [ -n "$ak_fail" ]; then
      echo "$ak_fail" | sed 's/^/  journal: /'
      ok "sshd config valid, service $active running; see journal lines above for recent helper activity"
      return 0
    fi
  fi
  ok "sshd config valid, service $active running, no recent AuthorizedKeysCommand failures in the journal"
  return 0
}

# ---- Run ----
echo "ForgeHub SSH doctor (issue ForgeHubProject/ForgeHub#290)"
echo "  account: $account   inner port: $PORT"
echo "  conf: $CONF_FILE"
echo "  drop-in: $DROPIN"
echo "  forward key: $FORWARD_KEY   known_hosts: $KNOWN_HOSTS"
[ -n "$fp" ] && echo "  fingerprint: $fp"
echo ""

tally() {
  case $1 in
    0) passed=$((passed + 1)) ;;
    2) skipped=$((skipped + 1)) ;;
    *) failed=$((failed + 1)) ;;
  esac
}

check1; tally $?
check2; tally $?
check3; tally $?
check4; tally $?
check5; tally $?

echo ""
echo "$passed of 5 checks passed"
if [ "$skipped" -gt 0 ]; then
  echo "$skipped skipped (pass a fingerprint as arg 2 to run them)"
fi
if [ "$failed" -eq 0 ] && [ "$skipped" -eq 0 ]; then
  exit 0
fi
if [ "$failed" -gt 0 ]; then
  echo "Fix the FAIL lines above, in that order; each names the next command to run."
fi
exit 1