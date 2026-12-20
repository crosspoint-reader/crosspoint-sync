#!/usr/bin/env bash
# Fresh Ubuntu 26.04 installation behind an HTTPS reverse proxy.
# Run in the target guest as root: bash install-native.sh GUEST_IPV4 PROXY_IPV4
# Refresh only the web UI of this installation: bash install-native.sh --update-web
# Refresh server code with unchanged dependencies and schema: bash install-native.sh --update-server
# Forward the entire HTTPS host to http://GUEST_IPV4:8080, preserving Host
# and setting X-Forwarded-Proto. Back up the database and env file together.
set -euo pipefail

fail() { echo "Error: $*" >&2; exit 1; }
ipv4() {
  local octet
  [[ $1 =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] || return 1
  for octet in ${1//./ }; do (( octet <= 255 )) || return 1; done
  [[ $1 != 0.* && $1 != 127.* ]]
}

mode=install
if [[ $# == 1 && $1 == --update-web ]]; then
  mode=web
elif [[ $# == 1 && $1 == --update-server ]]; then
  mode=server
elif [[ $# == 2 ]] && ipv4 "$1" && ipv4 "$2" && [[ $1 != "$2" ]]; then
  guest=$1
  proxy=$2
else
  fail 'Usage: bash install-native.sh GUEST_IPV4 PROXY_IPV4 | --update-web | --update-server'
fi
[[ $EUID == 0 && -d /run/systemd/system ]] || fail 'Run as root inside a systemd guest.'
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 ]] || fail 'Expected Ubuntu 26.04.'
cd /
umask 022
service=crosspoint-sync
dest=/opt/$service
state=/var/lib/$service
config=/etc/$service.env
units=/etc/systemd/system

revision=bd232450a266f14c2d4638216e9e185a7048f32e
source_sha=7eae478625c9634e43ae538e00275ef73ea80fc5c77f0fb57dbd822f2cbeb0be
version=v24.24.0
case $(dpkg --print-architecture) in
  amd64) arch=x64; node_sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
  arm64) arch=arm64; node_sha=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
  *) fail 'Supported architectures: amd64, arm64' ;;
esac
if [[ $mode != install ]]; then
  [[ -f $config && -x $dest/node && -s $dest/web/index.html && ! -L $dest/web ]] ||
    fail 'Expected an existing native CrossPoint Sync installation.'
else
  for path in "$dest" "$state" "$config" "$units/$service.service" "$units/$service-proxy.service"; do
    [[ ! -e $path && ! -L $path ]] || fail "Refusing to overwrite $path"
  done
  for account in "$service" "$service-proxy"; do
    if id "$account" >/dev/null 2>&1 || getent group "$account" >/dev/null; then
      fail "Account or group $account already exists."
    fi
  done
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl diffutils git iproute2 openssl socat xz-utils
  ip -4 -o address show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$guest" ||
    fail "This guest does not own $guest"
  [[ -z $(ss -H -ltn 'sport = :8080 or sport = :8081') ]] || fail 'Ports 8080 and 8081 must be free.'
fi

mkdir -p /opt
stage=$(mktemp -d /opt/.crosspoint.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
curl -fsSL --retry 3 "https://nodejs.org/dist/$version/node-$version-linux-$arch.tar.xz" -o node.tar.xz
curl -fsSL --retry 3 "https://codeload.github.com/SylverRat/crosspoint-sync/tar.gz/$revision" -o source.tgz
printf '%s  node.tar.xz\n%s  source.tgz\n' "$node_sha" "$source_sha" | sha256sum -c -

# Keep npm lifecycle scripts unprivileged and separate from the runtime account.
chmod 711 "$stage"
mkdir node
tar -xJf node.tar.xz --strip-components=1 -C node --no-same-owner
install -d -m 700 -o nobody build
chmod 644 source.tgz
runuser -u nobody -- env -i HOME="$stage/build" PATH="$stage/node/bin:/usr/bin:/bin" \
  HTTPS_PROXY="${HTTPS_PROXY:-}" HTTP_PROXY="${HTTP_PROXY:-}" NO_PROXY="${NO_PROXY:-}" \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf \
  GIT_CONFIG_VALUE_0=ssh://git@github.com/ GIT_TERMINAL_PROMPT=0 MODE="$mode" bash -eu <<'BUILD'
cd "$HOME"
mkdir source
tar -xzf ../source.tgz --strip-components=1 -C source
cd source
if [[ $MODE != web ]]; then
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  npm prune --omit=dev --ignore-scripts --no-audit --no-fund
  if [[ $MODE == server ]]; then
    test -s dist/index.js
    test -s dist/elevenreader-map.js
    exit 0
  fi
fi
npm ci --prefix app --no-audit --no-fund
npm run build --prefix app
test -s app/dist/index.html
test -s assets/icons/elevenreader.png
BUILD

base=http://127.0.0.1:8081
check() { curl --noproxy '*' -fsS --max-time 5 "$@"; }
healthy() {
  check --retry 15 --retry-delay 1 --retry-connrefused "$base/healthz" 2>/dev/null | grep -Fq '"status":"ok"'
}

if [[ $mode == server ]]; then
  [[ -s $dest/dist/index.js && ! -L $dest/dist ]] || fail 'Missing native server build.'
  if ! cmp -s build/source/package.json "$dest/package.json" ||
     ! cmp -s build/source/node_modules/.package-lock.json "$dest/node_modules/.package-lock.json" ||
     ! diff -qr build/source/migrations "$dest/migrations"; then
    fail 'Server-only updates require identical package metadata and migrations.'
  fi
  if ! systemctl is-active --quiet "$service" || ! healthy; then
    fail 'The current server must be running.'
  fi
  # The server loads connector icons at startup. Keep existing icons intact.
  for icon in build/source/assets/icons/*.png; do
    if [[ ! -e "$dest/assets/icons/${icon##*/}" ]]; then
      install -m 0644 "$icon" "$dest/assets/icons/"
    fi
  done
  previous=$(mktemp -d "$dest/server-backup.XXXXXXXX")
  mv build/source/dist "$previous/dist"
  chown -Rh root:root "$previous/dist"
  chmod -R u=rwX,go=rX "$previous/dist"
  mv --exchange -T "$previous/dist" "$dest/dist"
  if ! systemctl restart "$service" || ! healthy; then
    mv --exchange -T "$previous/dist" "$dest/dist"
    systemctl restart "$service"
    fail 'Update failed. Restored the previous server code.'
  fi
  echo "Server updated. Previous code: $previous/dist"
  exit 0
fi

if [[ $mode == web ]]; then
  # Publish the entire Vite bundle at once, keeping the previous UI for rollback.
  mv build/source/app/dist web
  chown -Rh root:root web
  chmod -R u=rwX,go=rX web
  previous=$(mktemp -d "$dest/web-backup.XXXXXXXX")
  mv web "$previous/web"
  mv --exchange -T "$previous/web" "$dest/web"
  echo "Web UI updated. Reload the page. Previous UI: $previous/web"
  exit 0
fi

mkdir runtime
mv node/bin/node runtime/
(cd build/source && mv dist node_modules package.json migrations assets extension ../../runtime/ && mv app/dist ../../runtime/web)
chown -Rh root:root runtime
chmod -R u=rwX,go=rX runtime

# Register through the application's own route in-process. No socket is open
# during setup. Neither the password nor its login key goes into argv or a file.
while true; do
  read -rsp 'New CrossPoint password for crosspoint (12+ characters): ' password </dev/tty
  echo
  read -rsp 'Repeat password: ' confirmation </dev/tty
  echo
  [[ ${#password} -ge 12 && $password == "$confirmation" ]] && break
  echo 'Too short or passwords differ. Try again.'
done
unset confirmation
useradd --system --user-group --no-create-home --home-dir "$state" --shell /usr/sbin/nologin "$service"
install -d -m 700 -o "$service" -g "$service" db
cd runtime
printf '%s' "$password" | runuser -u "$service" -- env WEB_APP_DIR=web ./node --input-type=module -e "$(cat <<'BOOT'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createApp } from './dist/app.js';
import { fromEnv } from './dist/config.js';
import { openDatabase, migrate } from './dist/db/db.js';
const db = openDatabase('../db/crosspoint.db');
migrate(db);
const app = createApp(db, fromEnv({}));
const password = createHash('md5').update(readFileSync(0)).digest('hex');
const res = await app.request('/users/create', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'crosspoint', password }),
});
db.close();
if (res.status !== 201) throw Error('Could not create the local account');
BOOT
)"
cd ..
key=$(printf '%s' "$password" | md5sum | cut -d' ' -f1)
unset password

useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$service-proxy"
mv db "$state"
mv runtime "$dest"
token_key=$(openssl rand -hex 32)
install -m 600 /dev/null "$config"
cat > "$config" <<ENV
TOKEN_ENC_KEY=$token_key
DATABASE_PATH=$state/crosspoint.db
NODE_ENV=production
WEB_APP_DIR=web
LISTEN_ADDRESS=127.0.0.1
PORT=8081
TRUST_PROXY=true
REGISTRATION_DISABLED=true
OPDS_ALLOW_PRIVATE=false
ENV
unset token_key
cat > "$units/$service.service" <<UNIT
[Unit]
Description=CrossPoint Sync
After=network.target

[Service]
User=$service
WorkingDirectory=$dest
EnvironmentFile=$config
ExecStart=$dest/node dist/index.js
NoNewPrivileges=yes
UMask=0077
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

# The source filter also works in unprivileged LXC without guest firewall access.
cat > "$units/$service-proxy.service" <<UNIT
[Unit]
Description=CrossPoint Sync ingress for the HTTPS reverse proxy
Wants=network-online.target $service.service
After=network-online.target $service.service

[Service]
User=$service-proxy
ExecStart=/usr/bin/socat TCP4-LISTEN:8080,bind=$guest,reuseaddr,fork,range=$proxy/32 TCP4:127.0.0.1:8081
NoNewPrivileges=yes
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now "$service"
if ! healthy; then
  fail "Startup failed. Inspect journalctl -u $service"
fi
check "$base/app/" | cmp - "$dest/web/index.html"
check "$base/icons/elevenreader.png" | cmp - "$dest/assets/icons/elevenreader.png"
printf 'x-auth-key: %s\n' "$key" | check -H @- -H 'x-auth-user: crosspoint' "$base/api/v1/connectors" |
  "$dest/node" -e 'const r = JSON.parse(require("fs").readFileSync(0));
    if (r.encryption !== "enabled" || !r.connectors.some(c => c.id === "elevenreader")) process.exit(1)'
unset key
systemctl enable --now "$service-proxy"
sleep 1
systemctl is-active --quiet "$service-proxy"
echo "Ready. Route HTTPS from $proxy to http://$guest:8080 and sign in at /app/ as crosspoint."
echo "Back up $config and $state together."
