#!/bin/sh
# Bundled resource, executed once with OS consent. No download or shell input.
# The service definitions are the standard ones in app/servers/install.py.
set -eu
exec >/dev/null 2>&1
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 077
LC_ALL=C
export LC_ALL
[ "$(id -u)" = 0 ] || exit 14
[ "$#" = 4 ] || exit 17
binary=$1 origin=$2 socket=$3 fingerprint=$4
case "$binary" in /*) [ -x "$binary" ] && [ -f "$binary" ] && [ ! -L "$binary" ] || exit 17 ;; *) exit 17 ;; esac
case "$origin" in *[!a-zA-Z0-9.:/\[\]-]*) exit 11 ;; https://*|http://*) ;; *) exit 11 ;; esac
dir=/etc/openbear-node
config=$dir/config.json
pending=$dir/.obd-pending
exe=/usr/local/bin/openbear-node
os=$(uname -s)
case "$os" in
  Darwin) unit=/Library/LaunchDaemons/com.openbear.node.plist ;;
  Linux) unit=/etc/systemd/system/openbear-node.service ;;
  *) exit 13 ;;
esac
exists() { [ -e "$1" ] || [ -L "$1" ]; }
trusted() {
  [ ! -L "$1" ] || return 1
  if [ "$os" = Darwin ]; then mode=$(stat -f '%u:%Lp' "$1"); else mode=$(stat -c '%u:%a' "$1"); fi
  case "$mode" in 0:[0-7][0145][0145]) return 0 ;; *) return 1 ;; esac
}
if exists "$dir"; then [ -d "$dir" ] && trusted "$dir" || exit 11; fi
for file in "$config" "$pending"; do
  if exists "$file"; then [ -f "$file" ] && trusted "$file" || exit 11; fi
done
command -v curl || exit 13
# This is an AF_UNIX socket in the caller's private directory, not a web
# server. Disable default curl config and proxies even for this local exchange.
local_post() {
  curl -q --noproxy '*' --unix-socket "$socket" -fsS --max-time 40 --data-binary @- "http://localhost/$1"
}
identity=$(local_post identity </dev/null) || exit 16
key=${identity% *} challenge=${identity##* }
case "$key" in *[!a-zA-Z0-9+/=]*) exit 16 ;; esac
case "$challenge" in *[!0-9a-f]*) exit 16 ;; esac
[ "${#key}" = 44 ] && [ "${#challenge}" = 64 ] || exit 16
prove() {
  "$binary" pair-check --fingerprint "$fingerprint" --challenge "$challenge" --origin "$origin" "$@"
}
if [ -f "$config" ] && [ ! -f "$pending" ]; then
  # In particular, no mkdir, chmod, service changes, writes or enrollment.
  proof=$(prove --config "$config") || exit 11
  printf '%s' "$proof" | local_post proof || exit 16
  exit 0
fi
if [ "$os" = Linux ]; then
  [ -d /run/systemd/system ] && command -v systemctl || exit 13
else
  command -v launchctl || exit 13
fi
if [ ! -f "$config" ]; then
  if exists "$exe" || exists "$unit" || exists "$config.tmp"; then exit 12; fi
  if [ "$os" = Linux ]; then
    state=$(systemctl show -p LoadState openbear-node.service) || [ "$?" = 4 ] || exit 13
    [ "$state" = LoadState=not-found ] || exit 12
  elif launchctl print system/com.openbear.node; then exit 12; fi
fi
# Reject writable/symlinked installation paths before publishing a root service.
for d in /usr/local /usr/local/bin "$(dirname "$unit")"; do
  if exists "$d"; then [ -d "$d" ] && trusted "$d" || exit 12; fi
done
if [ ! -d "$dir" ]; then mkdir -m 700 "$dir" || exit 11; fi
tmp=''
cleanup() { if [ -n "$tmp" ]; then rm -f "$tmp"; fi; }
trap cleanup 0
# ln, not rename/cp to the destination: never replace a file, including when
# another installer wins a race. Only the private pending file marks our work.
publish() {
  if exists "$1" || ! ln "$tmp" "$1"; then exit 12; fi
  rm -f "$tmp"
  tmp=''
}
if [ ! -f "$pending" ]; then
  tmp=$(mktemp "$dir/.obd.XXXXXXXX")
  {
    printf '{"url":"%s","controllerKey":"%s","nodeId":"obd-pending","privateKey":"' "$origin" "$key"
    head -c 32 /dev/urandom | base64 | tr -d '\n'
    printf '","capabilities":{"exec":true,"terminal":true,"browser":true}}\n'
  } >"$tmp"
  prove --config "$tmp" --pending "$tmp" || exit 11
  publish "$pending"
fi
# Retry with this same seed even after losing the controller's response. If
# config is already present, the checker must match both files before resuming.
file=$pending
if [ -f "$config" ]; then file=$config; fi
proof=$(prove --config "$file" --pending "$pending") || exit 11
node=$(printf '%s' "$proof" | local_post proof) || exit 16
case "$node" in ''|*[!a-zA-Z0-9_-]*) exit 16 ;; esac
[ "${#node}" -le 128 ] || exit 16
if [ ! -f "$config" ]; then
  tmp=$(mktemp "$dir/.obd.XXXXXXXX")
  sed "s/\"nodeId\":\"obd-pending\"/\"nodeId\":\"$node\"/" "$pending" >"$tmp"
  prove --config "$tmp" --pending "$pending" || exit 11
  publish "$config"
elif [ "$file" != "$config" ]; then exit 12; fi
if exists "$exe"; then
  trusted "$exe" && [ -f "$exe" ] && cmp -s "$binary" "$exe" || exit 12
else
  mkdir -p -m 755 /usr/local/bin
  tmp=$(mktemp /usr/local/bin/.obd.XXXXXXXX)
  cat "$binary" >"$tmp"
  chmod 755 "$tmp"
  publish "$exe"
fi
tmp=$(mktemp "$(dirname "$unit")/.obd.XXXXXXXX")
if [ "$os" = Darwin ]; then
  cat >"$tmp" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.openbear.node</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/openbear-node</string><string>run</string><string>--config</string><string>/etc/openbear-node/config.json</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardErrorPath</key><string>/var/log/openbear-node.log</string>
</dict>
</plist>
PLIST
else
  cat >"$tmp" <<'UNIT'
[Unit]
Description=OpenBear node
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/local/bin/openbear-node run --config /etc/openbear-node/config.json
Restart=always
RestartSec=5
# Like sshd: restarting or updating the node must not kill what was started
# from a web terminal (nohup, tmux); open shells still end when it exits.
KillMode=process

[Install]
WantedBy=multi-user.target
UNIT
fi
if exists "$unit"; then
  trusted "$unit" && [ -f "$unit" ] && cmp -s "$tmp" "$unit" || exit 12
else
  chmod 644 "$tmp"
  publish "$unit"
fi
if [ "$os" = Darwin ]; then
  launchctl enable system/com.openbear.node || exit 15
  launchctl print system/com.openbear.node || launchctl bootstrap system "$unit" || exit 15
else
  systemctl daemon-reload && systemctl enable openbear-node && systemctl start openbear-node || exit 15
fi
rm "$pending"
