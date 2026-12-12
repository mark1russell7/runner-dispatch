#!/bin/bash
# The install of the one-job runner image. cloud-init starts it one time, at the build boot of the template.
# build-template.sh writes this folder and versions.env. Each download has a hash check.
# At the end, the script writes the file "ok", or the file "failed" with the reason. build-template.sh reads them.
set -euo pipefail

here=/var/lib/runner-dispatch-image
# shellcheck source=/dev/null
. "$here/versions.env"

fail() {
  echo "install: $*" >&2
  echo "$*" > "$here/failed"
  exit 1
}
trap 'fail "the command on line $LINENO failed"' ERR

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
# The libraries of the runner program (.NET), the tools of the usual jobs, and the guest agent of Proxmox VE.
apt-get install -y -q --no-install-recommends \
  qemu-guest-agent ca-certificates curl git jq tar gzip unzip zip xz-utils zstd build-essential python3 \
  libicu76 libssl3t64 libkrb5-3 libgssapi-krb5-2 zlib1g
systemctl start qemu-guest-agent || true

id runner > /dev/null 2>&1 || useradd --create-home --shell /bin/bash runner

# The runner program.
curl -fsSL --retry 5 -o /tmp/runner.tar.gz \
  "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
echo "${RUNNER_SHA256}  /tmp/runner.tar.gz" | sha256sum -c --status || fail "the runner program has a wrong SHA-256"
mkdir -p /opt/actions-runner
tar -xzf /tmp/runner.tar.gz -C /opt/actions-runner
rm -f /tmp/runner.tar.gz
test -x /opt/actions-runner/externals/node24/bin/node || fail "the runner program has no externals/node24"
chown -R runner:runner /opt/actions-runner
runuser -u runner -- /opt/actions-runner/bin/Runner.Listener --version > "$here/runner-version" \
  || fail "the runner program does not start: a library is missing"

# The check on the machine: the package on npm, with the SHA-512 of the registry.
curl -fsSL --retry 5 -o /tmp/runner-dispatch.tgz \
  "https://registry.npmjs.org/@mark1russell7/runner-dispatch/-/runner-dispatch-${PACKAGE_VERSION}.tgz"
echo "${PACKAGE_SHA512}  /tmp/runner-dispatch.tgz" | sha512sum -c --status || fail "the package has a wrong SHA-512"
mkdir -p /opt/runner-dispatch
tar -xzf /tmp/runner-dispatch.tgz -C /opt/runner-dispatch
rm -f /tmp/runner-dispatch.tgz
for program in job-started start-runner idle-stop; do
  test -f "/opt/runner-dispatch/package/build/cli/$program.js" || fail "the package has no build/cli/$program.js"
done

# The DNS resolver goes last: its install changes /etc/resolv.conf, and no later step uses the network.
apt-get install -y -q --no-install-recommends systemd-resolved

# The job-started script of the runner program and the units of the machine. The units start the programs of the
# package with the Node.js of the runner program.
install -m 0755 "$here/job-started.sh" /opt/runner-dispatch/job-started.sh
for unit in runner-dispatch.path runner-dispatch.service runner-dispatch-idle.service runner-dispatch-idle.timer; do
  install -m 0644 "$here/$unit" "/etc/systemd/system/$unit"
done
install -m 0644 "$here/runner-dispatch.tmpfiles" /etc/tmpfiles.d/runner-dispatch.conf
systemctl daemon-reload
systemctl enable runner-dispatch.path runner-dispatch-idle.timer

# Each clone gets its address from DHCP on its own MAC address. The network files of cloud-init name the MAC address
# of the build machine, so they go.
rm -f /etc/netplan/*cloud-init*.yaml /etc/network/interfaces.d/*cloud-init*
install -m 0644 "$here/10-runner.network" /etc/systemd/network/10-runner.network
systemctl enable systemd-networkd systemd-resolved

# A runner machine has no remote login. cloud-init does not start again in a clone.
systemctl disable ssh.service ssh.socket > /dev/null 2>&1 || true
touch /etc/cloud/cloud-init.disabled

# Each clone makes its own machine id at its first start, so each clone has its own DHCP client id.
apt-get clean
rm -rf /var/lib/apt/lists/*
truncate -s 0 /etc/machine-id
rm -f /var/lib/dbus/machine-id

echo ok > "$here/ok"
