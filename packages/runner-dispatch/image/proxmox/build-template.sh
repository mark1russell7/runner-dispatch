#!/bin/bash
# Builds the template of the one-job runner machines on a node of Proxmox VE (README.md of this folder).
#
#   build-template.sh                    builds the template, or stops when it exists
#   build-template.sh --smoke            starts one linked clone of the template, checks it, and destroys it
#   build-template.sh --print-user-data  writes the cloud-init file of the build, and changes nothing
#
# Run it as root on the node. The variables VMID, NAME, STORAGE, SNIPPETS, BRIDGE, DISK_GB and WORK change the defaults.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
VMID=${VMID:-9000}
NAME=${NAME:-runner-dispatch-template}
STORAGE=${STORAGE:-local-lvm}
SNIPPETS=${SNIPPETS:-local}
BRIDGE=${BRIDGE:-vmbr0}
DISK_GB=${DISK_GB:-32}
WORK=${WORK:-/var/lib/runner-dispatch-image}

# Each download of the build has a fixed version and hash. A new version changes these lines and passes the probes of
# the check on the machine (docs/ROADMAP.md, R2).
IMAGE_URL=https://cloud.debian.org/images/cloud/trixie/20261209-2687/debian-13-genericcloud-amd64-20261209-2687.qcow2
IMAGE_SHA512=5edd7292735159fc16780bd3a4316e35a3efd1cfd0bf4f8696ebb59142c764d793a4b274bbae704c7cf63b8de8dc8bff03ac8ec2c4f6e1d5e7bd0d13607afb9b
RUNNER_VERSION=2.338.2
RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
PACKAGE_VERSION=0.1.5
PACKAGE_SHA512=13c7042f6686be32daf747ba2d949454766819ec9c1ca3c457d66feeb5104a16cf99baec0b0e506ac1f8c8c31d90e29c67a0a351d5fbf8883e5177bf2201a080

GUEST_FILES="install.sh job-started.sh runner-dispatch.path runner-dispatch.service runner-dispatch-idle.service runner-dispatch-idle.timer runner-dispatch.tmpfiles 10-runner.network"

die() {
  echo "build-template: $*" >&2
  exit 1
}

versions() {
  printf 'RUNNER_VERSION=%s\nRUNNER_SHA256=%s\nPACKAGE_VERSION=%s\nPACKAGE_SHA512=%s\n' \
    "$RUNNER_VERSION" "$RUNNER_SHA256" "$PACKAGE_VERSION" "$PACKAGE_SHA512"
}

# The cloud-init file of the build boot: each file of the folder guest, the versions, and the start of install.sh.
user_data() {
  echo "#cloud-config"
  echo "write_files:"
  for file in $GUEST_FILES; do
    [ -f "$here/guest/$file" ] || die "the file guest/$file is missing"
    printf '  - path: /var/lib/runner-dispatch-image/%s\n    encoding: b64\n    permissions: "0644"\n    content: %s\n' \
      "$file" "$(base64 -w0 < "$here/guest/$file")"
  done
  printf '  - path: /var/lib/runner-dispatch-image/versions.env\n    encoding: b64\n    permissions: "0644"\n    content: %s\n' \
    "$(versions | base64 -w0)"
  echo "runcmd:"
  echo "  - [bash, /var/lib/runner-dispatch-image/install.sh]"
}

# Starts a command in the guest through the guest agent. It writes the output of the command and gives its exit code.
guest() {
  local id=$1
  shift
  qm guest exec "$id" --timeout 60 -- "$@" 2> /dev/null \
    | perl -MJSON::PP -0777 -ne 'my $r = decode_json($_); print $r->{"out-data"} // ""; exit($r->{exitcode} // 1)'
}

wait_for_agent() {
  local id=$1 limit=$2
  local end=$((SECONDS + limit))
  until qm agent "$id" ping > /dev/null 2>&1; do
    ((SECONDS < end)) || return 1
    sleep 5
  done
}

build() {
  if qm status "$VMID" > /dev/null 2>&1; then
    qm config "$VMID" | grep -q '^template: 1' && {
      echo "build-template: the template $VMID exists. Start --smoke to check it."
      exit 0
    }
    die "the VM $VMID exists, and it is not a template. Give a different VMID."
  fi

  # The snippets of cloud-init need the content type snippets on the storage SNIPPETS.
  if ! pvesm status --content snippets 2> /dev/null | awk 'NR > 1 { print $1 }' | grep -qx "$SNIPPETS"; then
    local content
    content=$(pvesh get "/storage/$SNIPPETS" --output-format json | perl -MJSON::PP -0777 -ne 'print decode_json($_)->{content}')
    echo "build-template: the storage $SNIPPETS gets the content type snippets (it has: $content)"
    pvesm set "$SNIPPETS" --content "$content,snippets"
  fi

  mkdir -p "$WORK"
  local image
  image="$WORK/$(basename "$IMAGE_URL")"
  if ! echo "$IMAGE_SHA512  $image" | sha512sum -c --status 2> /dev/null; then
    echo "build-template: download of $(basename "$IMAGE_URL")"
    curl -fL --retry 5 -o "$image.part" "$IMAGE_URL"
    echo "$IMAGE_SHA512  $image.part" | sha512sum -c --status || die "the image has a wrong SHA-512"
    mv "$image.part" "$image"
  fi

  local snippet="runner-dispatch-build-$VMID.yaml"
  user_data > "$(pvesm path "$SNIPPETS:snippets/$snippet")"

  qm create "$VMID" --name "$NAME" --ostype l26 --cpu host --cores 2 --memory 4096 \
    --net0 "virtio,bridge=$BRIDGE" --scsihw virtio-scsi-single --agent enabled=1 \
    --serial0 socket --vga serial0 --tags runner-dispatch
  qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$image,discard=on,iothread=1"
  qm disk resize "$VMID" scsi0 "${DISK_GB}G"
  qm set "$VMID" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 --ipconfig0 ip=dhcp \
    --cicustom "user=$SNIPPETS:snippets/$snippet"
  qm start "$VMID"

  echo "build-template: the build boot runs. It takes some minutes."
  wait_for_agent "$VMID" 900 || die "the guest agent did not start in 15 minutes. Read the console: qm terminal $VMID"
  local end=$((SECONDS + 1800)) reason
  until guest "$VMID" test -e /var/lib/runner-dispatch-image/ok > /dev/null; do
    if reason=$(guest "$VMID" cat /var/lib/runner-dispatch-image/failed); then
      die "the install failed: $reason. The VM $VMID stays for a read."
    fi
    ((SECONDS < end)) || die "the install did not end in 30 minutes. The VM $VMID stays for a read."
    sleep 10
  done
  echo "build-template: the install passed: $(guest "$VMID" cat /var/lib/runner-dispatch-image/runner-version)"

  qm shutdown "$VMID" --timeout 180 || qm stop "$VMID"
  # A clone has no cloud-init drive: its network comes from systemd-networkd.
  qm set "$VMID" --delete ide2,cicustom,ipconfig0
  qm template "$VMID"
  rm -f "$(pvesm path "$SNIPPETS:snippets/$snippet")"
  echo "build-template: the template $VMID is ready. Start --smoke to check a clone."
}

# One linked clone of the template: it starts, the checks run in it, and then the clone goes.
smoke() {
  qm config "$VMID" 2> /dev/null | grep -q '^template: 1' || die "the VM $VMID is not a template. Build it first."
  local id
  id=$(pvesh get /cluster/nextid)
  qm clone "$VMID" "$id" --name runner-dispatch-smoke
  # The clone goes also when a check fails. The trap gets the id now, because the local variable is gone at the exit.
  trap "qm stop $id > /dev/null 2>&1 || true; qm destroy $id --purge > /dev/null 2>&1 || true" EXIT
  qm start "$id"
  wait_for_agent "$id" 300 || die "the guest agent of the clone did not start in 5 minutes"
  local failures=0
  check() {
    local name=$1
    shift
    if guest "$id" "$@" > /dev/null; then
      echo "pass  $name"
    else
      echo "FAIL  $name"
      failures=$((failures + 1))
    fi
  }
  check "the path unit waits for a configuration" systemctl is-active --quiet runner-dispatch.path
  check "the idle timer runs" systemctl is-active --quiet runner-dispatch-idle.timer
  check "the folder of the configuration is root:runner 750" sh -c 'test "$(stat -c %U:%G:%a /run/runner-dispatch)" = root:runner:750'
  check "the Node.js of the runner program is there" test -x /opt/actions-runner/externals/node24/bin/node
  check "the check program is there" test -f /opt/runner-dispatch/package/build/cli/job-started.js
  check "the start program is there" test -f /opt/runner-dispatch/package/build/cli/start-runner.js
  check "the idle-stop program is there" test -f /opt/runner-dispatch/package/build/cli/idle-stop.js
  check "the clone has its own machine id" sh -c 'test -s /etc/machine-id'
  check "the clone resolves github.com" getent hosts github.com
  check "the clone reaches GitHub" curl -fsS -o /dev/null --max-time 20 https://api.github.com/zen
  check "ssh does not run" sh -c '! systemctl is-active --quiet ssh.service'
  [ "$failures" -eq 0 ] || die "$failures checks failed"
  echo "build-template: the clone passed each check"
}

case "${1:-}" in
  --print-user-data) user_data ;;
  --smoke) smoke ;;
  "") build ;;
  *)
    echo "usage: build-template.sh [--smoke | --print-user-data]" >&2
    exit 2
    ;;
esac
