#!/bin/sh
set -eu

node_version=$(tr -d '\r\n' < .node-version)
pnpm_version=$(sed -n 's/^ARG PNPM_VERSION=//p' Dockerfile.sandbox)
zig_version=$(sed -n 's/^ARG ZIG_VERSION=//p' Dockerfile.sandbox)
if [ -z "$node_version" ] || [ -z "$pnpm_version" ] || [ -z "$zig_version" ]; then
  echo "could not read the pinned Node, pnpm, or Zig version" >&2
  exit 1
fi

# The managed image intentionally floats its distro and language runtimes.
# Install the same pinned LLVM 23.1.3 release archive and exact Node/pnpm tuple
# as the custom image so differential oracles do not change when the managed
# image is refreshed.
sudo apt-get update --quiet=2
sudo env DEBIAN_FRONTEND=noninteractive apt-get install --quiet=2 --yes --no-install-recommends \
  build-essential \
  ca-certificates \
  ccache \
  cmake \
  libzstd-dev \
  ninja-build \
  xz-utils \
  zlib1g-dev

case "$(uname -m)" in
  x86_64|amd64) llvm_asset="LLVM-23.1.3-Linux-X64" ;;
  *) echo "unsupported sandbox architecture: $(uname -m) (linux-x64 only)" >&2; exit 1 ;;
esac
llvm_archive="${llvm_asset}.tar.xz"
# Every download below is checked against scripts/toolchain.sha256 before it is used.
curl --fail --silent --show-error --location \
  "https://github.com/llvm/llvm-project/releases/download/llvmorg-23.1.3/${llvm_archive}" \
  --output "/tmp/${llvm_archive}"
sh scripts/verify-toolchain.sh "/tmp/${llvm_archive}" "${llvm_archive}"
sudo rm -rf /usr/local/llvm-23.1.3 "/usr/local/${llvm_asset}"
sudo tar -xJf "/tmp/${llvm_archive}" --directory /usr/local
sudo mv "/usr/local/${llvm_asset}" /usr/local/llvm-23.1.3
for tool in clang clang++ ld.lld llvm-ar llvm-config llvm-objdump llvm-profdata; do
  if [ -e "/usr/local/llvm-23.1.3/bin/${tool}" ]; then
    sudo ln -sfn "/usr/local/llvm-23.1.3/bin/${tool}" "/usr/local/bin/${tool}"
  fi
done
test "$(llvm-config --version)" = 23.1.3
# CI's pinned LLVM ships ld.lld and the compiler links with it when the
# driver finds it (beside clang's real executable): match that here.
test -x "$(dirname "$(readlink -f "$(command -v clang)")")/ld.lld"

node_archive="node-v${node_version}-linux-x64.tar.xz"
curl --fail --silent --show-error --location \
  "https://nodejs.org/dist/v${node_version}/${node_archive}" \
  --output "/tmp/${node_archive}"
sh scripts/verify-toolchain.sh "/tmp/${node_archive}"
sudo tar -xJf "/tmp/${node_archive}" --directory /usr/local --strip-components=1
sh scripts/install-zig.sh "$zig_version"
sudo npm install --global "pnpm@${pnpm_version}"

rm -f "/tmp/${node_archive}" "/tmp/${llvm_archive}"
sudo rm -rf /var/lib/apt/lists/*

node --version
pnpm --version
zig version
clang --version | sed -n '1p'
