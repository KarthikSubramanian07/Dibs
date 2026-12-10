#!/usr/bin/env bash
# Boot an 8-vCPU KVM guest on this machine and run judge-host.sh inside it.
#
# Why this exists: the judge refuses to start on a Docker host with fewer than
# eight logical CPUs, and a standard GitHub-hosted runner has four. A guest
# with eight virtual CPUs lets the unmodified judge run. It does not create
# compute: the eight guest CPUs take turns on the four host CPUs, so every
# timing from inside the guest is oversubscribed two to one and must carry the
# label in README.md. Correctness gates do not depend on that; timings do.
#
# Usage:
#   kvm-guest.sh <candidate> <mode> <vm-dir> <out-dir>
set -uo pipefail

CANDIDATE=${1:?candidate}
MODE=${2:?mode}
VM=${3:?vm dir}
OUT=${4:?out dir}
HERE=$(cd "$(dirname "$0")" && pwd)
GUEST_CPUS=8
IMAGE_URL=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
SSH_PORT=2222

mkdir -p "$VM" "$OUT"
VM=$(cd "$VM" && pwd)
OUT=$(cd "$OUT" && pwd)

blocked() {
  echo "$1" > "$OUT/blocked-at.txt"
  echo "BLOCKED at stage: $1" >&2
  [ -f "$VM/serial.log" ] && tail -40 "$VM/serial.log"
  exit 70
}

python3 "$HERE/host_facts.py" > "$OUT/outer-host-facts.json"
cat "$OUT/outer-host-facts.json"
[ -e /dev/kvm ] || blocked kvm-device-missing

echo "::group::install qemu"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq qemu-system-x86 qemu-utils cloud-image-utils > /dev/null || blocked install-qemu
qemu-system-x86_64 --version | head -1
echo "::endgroup::"

echo "::group::guest disk and seed"
curl -fsSL --retry 3 -o "$VM/base.img" "$IMAGE_URL" || blocked download-cloud-image
BASE_SHA=$(sha256sum "$VM/base.img" | cut -d' ' -f1)
qemu-img create -q -f qcow2 -F qcow2 -b "$VM/base.img" "$VM/disk.qcow2" 70G || blocked create-disk
ssh-keygen -q -t ed25519 -N '' -f "$VM/key"
cat > "$VM/user-data" <<EOF
#cloud-config
users:
  - name: ubuntu
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - $(cat "$VM/key.pub")
package_update: false
EOF
printf 'instance-id: bench-judge\nlocal-hostname: bench-judge\n' > "$VM/meta-data"
cloud-localds "$VM/seed.img" "$VM/user-data" "$VM/meta-data" || blocked create-seed
echo "::endgroup::"

HOST_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
GUEST_MB=$(( HOST_MB - 2560 ))
HOST_CPUS=$(nproc --all)

echo "::group::boot guest ($GUEST_CPUS vCPUs on $HOST_CPUS host CPUs, $GUEST_MB MiB)"
sudo qemu-system-x86_64 \
  -machine q35,accel=kvm -cpu host \
  -smp "$GUEST_CPUS,sockets=1,cores=$GUEST_CPUS,threads=1" -m "${GUEST_MB}M" \
  -drive "file=$VM/disk.qcow2,if=virtio,cache=unsafe,discard=unmap" \
  -drive "file=$VM/seed.img,if=virtio,format=raw" \
  -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$SSH_PORT-:22" -device virtio-net-pci,netdev=n0 \
  -display none -serial "file:$VM/serial.log" -daemonize -pidfile "$VM/qemu.pid" || blocked boot-guest

SSH=(ssh -q -i "$VM/key" -p "$SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
     -o ConnectTimeout=5 -o ServerAliveInterval=30 -o ServerAliveCountMax=20 ubuntu@127.0.0.1)
up=0
for _ in $(seq 1 90); do
  if "${SSH[@]}" true 2>/dev/null; then up=1; break; fi
  sleep 5
done
[ "$up" = 1 ] || blocked guest-ssh
"${SSH[@]}" 'cloud-init status --wait > /dev/null 2>&1; nproc; free -m | sed -n 2p; df -h / | tail -1'
echo "::endgroup::"

python3 - "$OUT/vm-facts.json" <<EOF
import json, sys
json.dump({
    "guest_vcpus": $GUEST_CPUS, "host_logical_cpus": $HOST_CPUS,
    "oversubscription": "$GUEST_CPUS guest vCPUs on $HOST_CPUS host logical CPUs",
    "guest_topology_flag": "sockets=1,cores=$GUEST_CPUS,threads=1 (synthetic; the guest cannot see host SMT)",
    "guest_memory_mib": $GUEST_MB, "host_memory_mib": $HOST_MB,
    "accelerator": "kvm (nested inside the runner's own virtual machine)",
    "guest_image_url": "$IMAGE_URL", "guest_image_sha256": "$BASE_SHA",
    "qemu": "$(qemu-system-x86_64 --version | head -1)",
}, open(sys.argv[1], "w"), indent=2)
EOF

echo "::group::guest packages"
"${SSH[@]}" 'set -e
  export DEBIAN_FRONTEND=noninteractive
  for attempt in 1 2 3; do
    sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends \
      docker.io git git-lfs python3-venv binutils iptables iproute2 ca-certificates > /dev/null && break
    sleep 15
  done
  sudo apt-get install -y -qq --no-install-recommends docker-buildx > /dev/null 2>&1 || echo "docker-buildx package not installed"
  sudo systemctl start docker
  sudo docker version --format "docker {{.Server.Version}}"
  git lfs version' || blocked guest-packages
echo "::endgroup::"

echo "::group::copy scripts and candidate into the guest"
GUEST_CANDIDATE=baseline
tar -C "$HERE" -cf - judge-host.sh host_facts.py | "${SSH[@]}" 'mkdir -p bench && tar -C bench -xf -' || blocked copy-scripts
if [ "$CANDIDATE" != baseline ]; then
  NAME=$(basename "$(cd "$CANDIDATE" && pwd)")
  tar -C "$CANDIDATE" -cf - xdiff | "${SSH[@]}" "mkdir -p candidate/$NAME && tar -C candidate/$NAME -xf -" || blocked copy-candidate
  GUEST_CANDIDATE="/home/ubuntu/candidate/$NAME"
fi
echo "::endgroup::"

"${SSH[@]}" "sudo ImageOS='${ImageOS:-}' ImageVersion='${ImageVersion:-}' bash bench/judge-host.sh '$GUEST_CANDIDATE' '$MODE' /home/ubuntu/work /home/ubuntu/out"
GUEST_RC=$?
echo "guest script exit code: $GUEST_RC"

"${SSH[@]}" 'sudo tar -C /home/ubuntu/out -cf - .' | tar -C "$OUT" -xf - || blocked copy-results
"${SSH[@]}" 'sudo poweroff' 2>/dev/null || true
sleep 5
sudo kill "$(sudo cat "$VM/qemu.pid" 2>/dev/null)" 2>/dev/null || true
exit 0
