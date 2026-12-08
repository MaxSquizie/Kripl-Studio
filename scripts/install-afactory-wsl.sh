#!/usr/bin/env bash
set -euo pipefail
revision=59d0705017e02ab21e3af065abc0d199acd47f4e
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
git clone https://github.com/PakhomovAlexander/afactory.git "$stage/source"
git -C "$stage/source" checkout --detach "$revision"
test "$(git -C "$stage/source" rev-parse HEAD)" = "$revision"
cd "$stage/source"
cargo install --path crates/af --locked --root "$stage/install"
sudo install -m 0755 "$stage/install/bin/af" /usr/local/bin/kripl-af
sudo install -d /usr/local/share/doc/kripl-afactory
sudo install -m 0644 LICENSE /usr/local/share/doc/kripl-afactory/LICENSE
printf '%s\n' "$revision" | sudo tee /usr/local/share/doc/kripl-afactory/revision >/dev/null
/usr/local/bin/kripl-af --version
