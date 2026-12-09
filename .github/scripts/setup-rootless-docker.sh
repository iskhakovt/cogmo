#!/usr/bin/env bash
# Start a rootless Docker daemon for the runner's user on a GitHub-hosted
# Ubuntu runner, beside the runner's rootful one, as Docker's rootless guide
# installs it (https://docs.docker.com/engine/security/rootless/): the
# `docker-ce-rootless-extras` deb, whose `rootlesskit` Ubuntu's apparmor
# package already profiles, run as a systemd user service so the daemon uses
# the systemd cgroup driver, with the cpu controller delegated so `--cpus`
# applies. Writes to $GITHUB_OUTPUT:
#
#   docker-host   the daemon's socket, as a DOCKER_HOST value
#   host-address  an address the daemon's containers reach the host on

set -euo pipefail

uid="$(id -u)"
user="$(id -un)"
export XDG_RUNTIME_DIR="/run/user/${uid}"
docker_host="unix://${XDG_RUNTIME_DIR}/docker.sock"

fail() {
  echo "::error::$1" >&2
  exit 1
}

echo "::group::Packages"
# The runner image installs docker-ce from Docker's apt repository without
# its recommends, then drops the repository. Add it back to install the
# rootless extras at the engine's own version.
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck source=/dev/null
codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" |
  sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update -q
engine="$(dpkg-query -W -f='${Version}' docker-ce)"
sudo apt-get install -y -q --no-install-recommends \
  uidmap dbus-user-session slirp4netns "docker-ce-rootless-extras=${engine}"
echo "::endgroup::"

echo "::group::Subordinate ids"
# Add a range past every existing one when the user has none. The daemon
# needs a range of at least 65536 ids.
for file in /etc/subuid /etc/subgid; do
  if ! grep -q "^${user}:" "$file"; then
    start="$(awk -F: 'BEGIN { m = 100000 } { e = $2 + $3; if (e > m) m = e } END { print m }' "$file")"
    flag="--add-subuids"
    [[ "$file" == /etc/subgid ]] && flag="--add-subgids"
    sudo usermod "$flag" "${start}-$((start + 65535))" "$user"
  fi
  grep "^${user}:" "$file"
  awk -F: -v u="$user" '$1 == u && $3 + 0 >= 65536 { ok = 1 } END { exit !ok }' "$file" ||
    fail "$file gives $user no range of 65536 ids"
done
echo "::endgroup::"

echo "::group::User manager"
# Docker's guide → Limiting resources: user managers get memory and pids by
# default, and `--cpus` needs cpu.
sudo mkdir -p /etc/systemd/system/user@.service.d
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' |
  sudo tee /etc/systemd/system/user@.service.d/delegate.conf >/dev/null
sudo systemctl daemon-reload
sudo loginctl enable-linger "$user"
sudo systemctl start "user@${uid}.service"
# runc reaches the user manager over the user's D-Bus to create each
# container's scope.
systemctl --user daemon-reload
systemctl --user start dbus.socket
controllers="/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers"
cat "$controllers"
grep -qw cpu "$controllers" || fail "cpu is not delegated to user@${uid}.service"
echo "::endgroup::"

echo "::group::Rootless daemon"
# --force: the setup tool refuses to install while a rootful daemon answers
# on /var/run/docker.sock, and the runner's keeps serving the image builds.
dockerd-rootless-setuptool.sh install --force
# The setup tool makes its `rootless` context the CLI's current one. The image
# builds stay on the rootful daemon, so the CLI goes back to it and the suites
# reach the rootless one through DOCKER_HOST.
docker context use default
info="$(DOCKER_HOST="$docker_host" docker info --format '{{json .}}')"
jq '{SecurityOptions, CgroupDriver, CgroupVersion, CpuCfsQuota, MemoryLimit, PidsLimit, Runtimes: (.Runtimes | keys)}' <<<"$info"
jq -e '
  (.SecurityOptions | any(test("name=rootless")))
  and .CgroupDriver == "systemd"
  and .CpuCfsQuota and .MemoryLimit and .PidsLimit
  and (.Runtimes | has("runc"))
' <<<"$info" >/dev/null || fail "the daemon is not rootless with systemd cgroup limits and runc"
echo "::endgroup::"

echo "::group::Published port range"
# dockerd picks a published port from the ephemeral range of RootlessKit's
# network namespace, and RootlessKit then binds it in the host's, where an
# outgoing connection may hold it: both ranges default to 32768-60999. dockerd
# doesn't try another port when that bind fails, so give it a range outside the
# host's default one, which the runner keeps. It reads the range when it first
# publishes a port.
state="${XDG_RUNTIME_DIR}/dockerd-rootless"
child="/proc/$(<"${state}/child_pid")"
# With --detach-netns, the default since Docker 29.5, the namespace is a file
# mounted in the state directory, and most of the child's threads are outside
# it.
netns="${child}/root${state}/netns"
sudo test -e "$netns" || netns="${child}/ns/net"
sudo nsenter --net="$netns" sysctl -w net.ipv4.ip_local_port_range="20000 29999"
echo "::endgroup::"

# The containers reach the host through slirp4netns, which dials from the
# host's network namespace but refuses its loopback: the address of the
# interface the default route leaves by is one they reach.
host_address="$(ip -4 -o route get 1.1.1.1 | awk '{ for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1) }')"
[[ -n "$host_address" ]] || fail "no source address on the default route"

{
  echo "docker-host=${docker_host}"
  echo "host-address=${host_address}"
} >>"$GITHUB_OUTPUT"
