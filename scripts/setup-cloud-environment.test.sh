#!/usr/bin/env bash
# Offline checks for the Safe Chain bootstrap helpers. No network.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=../skills/security/defense-in-depth/scripts/setup-cloud-environment.sh
source "$root/skills/security/defense-in-depth/scripts/setup-cloud-environment.sh"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

write_exec() {
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "$2" > "$1"
  chmod +x "$1"
}

# --- python stub -----------------------------------------------------------

SAFE_CHAIN_SHIMS="$tmp/stub-shims"
mkdir -p "$SAFE_CHAIN_SHIMS" "$tmp/stub-bin"
write_exec "$SAFE_CHAIN_SHIMS/python3" '#!/bin/sh
printf x > "$POISON_MARKER"
exit 99'
write_exec "$tmp/stub-bin/python3" '#!/bin/sh
printf "%s\n" "$*" > "$FAKE_PYTHON_LOG"
exit 0'
mkdir -p "$tmp/stub-sys"
ln -s "$(command -v bash)" "$tmp/stub-sys/bash"
render_python_stub python3 > "$tmp/python3-stub"
chmod +x "$tmp/python3-stub"

POISON_MARKER="$tmp/poison-ran"
export POISON_MARKER

run_stub() {
  local path="${STUB_PATH:-$SAFE_CHAIN_SHIMS:$tmp/stub-bin:/usr/bin:/bin}"
  FAKE_PYTHON_LOG="$tmp/python.log" PATH="$path" "$tmp/python3-stub" "$@"
}

assert_blocked() {
  rm -f "$tmp/python.log" "$POISON_MARKER"
  local status=0 err
  err=$(run_stub "$@" 2>&1 >/dev/null) || status=$?
  if [[ "$status" -eq 0 ]]; then
    fail "expected block: python3 $*"
  fi
  if [[ -f "$tmp/python.log" ]]; then
    fail "real python ran for blocked command: python3 $*"
  fi
  if [[ -f "$POISON_MARKER" ]]; then
    fail "poison shim ran for blocked command: python3 $*"
  fi
  [[ "$err" == *"Safe Chain is not set up, so python3 -m "* ]] \
    || fail "blocked stderr for [$*]: [$err]"
}

assert_allowed() {
  rm -f "$tmp/python.log"
  run_stub "$@" || fail "expected allow: python3 $*"
  [[ -f "$tmp/python.log" ]] || fail "real python did not run: python3 $*"
  local got want
  got=$(cat "$tmp/python.log")
  want="$*"
  [[ "$got" == "$want" ]] || fail "args for [$*]: got [$got] want [$want]"
}

assert_blocked -Impip
assert_blocked -BW ignore -m pip
assert_blocked --check-hash-based-pycs default -m pip
assert_blocked -m pip
assert_blocked -m pip3
assert_blocked -m pipx
assert_blocked -m uv
assert_blocked -m poetry
assert_blocked -m pdm
assert_blocked -m pip.__main__
assert_blocked -m runpy pip
assert_blocked -m runpy pip.__main__
assert_blocked -m runpy pipx
assert_blocked -m runpy uv
assert_blocked -m runpy poetry
assert_blocked -m runpy pdm
assert_blocked -m runpy runpy pip
assert_blocked -m cProfile -m pip
assert_blocked -m cProfile -s cumtime -m pip
assert_blocked -m cProfile -o out.prof -m pip
assert_blocked -m cProfile -oout.prof -m pip.__main__
assert_blocked -m cProfile --outfile=out.prof -m pip
assert_blocked -m profile -m pip
assert_blocked -m profile -m runpy pip
assert_blocked -m pdb -c continue -m pip
assert_blocked -m pdb --command continue -m pdm
assert_blocked -m pdb -mc continue pip
assert_blocked -m pdb -m -- pip
assert_blocked -m runpy cProfile -m pip
assert_blocked -m cProfile -m pdb -c continue -m uv
# cProfile and profile read options with optparse: a short option cluster, an attached
# or separate value, and any prefix of a long option that only one option has.
assert_blocked -m cProfile -mo out.prof pip
assert_blocked -m cProfile -ms cumtime pip
assert_blocked -m cProfile -mm pip
assert_blocked -m cProfile --sor cumtime -m pip
assert_blocked -m cProfile --o=out.prof -m pip
assert_blocked -m cProfile -m --sor cumtime pip
assert_blocked -m profile --out out.prof -mm pip
# pdb on Python 3.12 reads options with getopt, which takes a long option prefix.
assert_blocked -m pdb --comm continue -m pip
assert_blocked -m pdb --c=continue -m pip
assert_blocked -m pdb -m --co continue pip
assert_blocked -m pdb -m -c continue pip
# pdb on Python 3.13 runs the module of the last -m, attached or separate.
assert_blocked -m pdb -m venv -m pip
assert_blocked -m pdb -mvenv -m pip
assert_blocked -m pdb -m venv -mpip
assert_blocked -m pdb -m venv -m=pip
assert_blocked -m pdb -m venv --foo -m pdm
assert_blocked -m pdb -m venv -m runpy pip
assert_blocked -m cProfile -m pdb -m venv -m pip
# pdb restarts a finished target, and each restart of runpy runs its next argument.
assert_blocked -m pdb -m runpy -- pip
assert_blocked -m pdb -c c -c c -m runpy x pip
# trace runs a module with --module. Its -m is --missing.
assert_blocked -m trace --count --module pip
assert_blocked -m trace -c --mod pip
assert_blocked -m trace -ct -C cover --ignore-module os --module pip
assert_blocked -m trace -c -f counts --module runpy pip
assert_blocked -m cProfile -m trace --count --module poetry
assert_blocked -m runpy trace --count --module pip
# Python 3.15 moved the profilers to the profiling package.
assert_blocked -m profiling.tracing -m pip
assert_blocked -m profiling.tracing.__main__ -mo out.prof pip
assert_blocked -m profiling.sampling run -m pip
assert_blocked -m profiling.sampling run -d 1 --mode wall --module uv
assert_blocked -m profiling.sampling.__main__ run -am pip
assert_blocked -m profiling.tracing.__init__ -m pip
assert_blocked -m profiling.sampling.cli run -m pip

assert_allowed -Xfoo=m pip.py
assert_allowed -Wignore::m pip.py
assert_allowed -c'import random' pip
assert_allowed -c'print(1)' -m pip
assert_allowed - -m pip
assert_allowed -- -m pip
assert_allowed -m venv -m pip
assert_allowed -m pipdeptree
assert_allowed script.py -m pip
assert_allowed -m runpy venv
assert_allowed -m cProfile -m venv
assert_allowed -m cProfile script.py
assert_allowed -m cProfile -- -m pip
assert_allowed -m profile -m pipdeptree
assert_allowed -m pdb script.py
assert_allowed -m pdb -c continue script.py
assert_allowed -m pdb -cm pip
assert_allowed -m pdb --command continue script.py -m pip
assert_allowed -m pdb -- -m pip
assert_allowed -m pdb -p 1 -m pip
assert_allowed -m cProfile -s cumtime script.py -m pip
assert_allowed -m trace --count -m script.py
assert_allowed -m trace --count script.py --module pip
assert_allowed -m trace --count --module venv --help
assert_allowed -m profiling.tracing script.py -m pip
assert_allowed -m profiling.sampling run script.py -m pip
assert_allowed -m profiling.sampling run -m venv --help
assert_allowed -m profiling.sampling attach 1234

# Shim directory first, with a trailing slash, must still reach the real interpreter.
# stub-sys holds bash for the shebang and does not hold python3.
STUB_PATH="$SAFE_CHAIN_SHIMS/:$tmp/stub-bin:$tmp/stub-sys" assert_allowed -c 'print(1)'
# An interpreter that exists only inside the shim directory is not a real interpreter.
# The poison shim must not run, and the stub must say the real interpreter is missing.
rm -f "$POISON_MARKER"
STUB_PATH="$SAFE_CHAIN_SHIMS:$tmp/stub-sys"
shim_only_status=0
shim_only_err=$(run_stub -c 'print(1)' 2>&1 >/dev/null) || shim_only_status=$?
if [[ "$shim_only_status" -eq 0 ]]; then
  fail "python3 only inside the shim directory was accepted"
fi
if [[ -f "$POISON_MARKER" ]]; then
  fail "poison python3 ran when the shim directory was the only interpreter on PATH"
fi
[[ "$shim_only_err" == *"could not find python3 outside the Safe Chain shims"* ]] \
  || fail "shim-only stderr: [$shim_only_err]"
unset STUB_PATH

# --- real_tool -------------------------------------------------------------

shims="$tmp/rt/shims"
bin="$tmp/rt/bin"
other="$tmp/rt/other"
mkdir -p "$shims" "$bin" "$other"
write_exec "$shims/pnpm" '#!/bin/sh
exit 0'
write_exec "$bin/pnpm" '#!/bin/sh
exit 0'
SAFE_CHAIN_SHIMS="$shims"

expect_tool() {
  local path="$1"
  local label="$2"
  if ! PATH="$path" real_tool pnpm; then
    fail "real_tool rejected pnpm ($label)"
  fi
}

expect_tool "$shims:$bin" "shims first"
expect_tool "$other:$shims:$bin" "shims middle"
expect_tool "$bin:$shims" "shims last"
expect_tool "$shims/:$bin" "trailing slash first"
expect_tool "$bin:$shims/" "trailing slash last"
expect_tool "$shims:$shims/:$bin" "both shim forms before the real tool"
expect_tool ":$shims:$bin" "empty PATH entry then shims"

if PATH="$shims" real_tool pnpm; then
  fail "shim-only PATH was accepted"
fi
if PATH="$shims/" real_tool pnpm; then
  fail "trailing-slash shim-only PATH was accepted"
fi
if PATH="$shims:$shims/" real_tool pnpm; then
  fail "PATH of only shim entries was accepted"
fi
if PATH="" real_tool pnpm; then
  fail "an empty PATH was accepted"
fi

# Stripping every PATH entry must not fall through to ./pnpm in the checkout.
cwd_tool="$tmp/rt/cwd"
mkdir -p "$cwd_tool"
write_exec "$cwd_tool/pnpm" '#!/bin/sh
printf x > "$PWD_RAN"
exit 0'
(
  cd "$cwd_tool"
  PWD_RAN="$tmp/rt/pwd-ran"
  rm -f "$PWD_RAN"
  if PATH="$shims" real_tool pnpm; then
    fail "shim-only PATH accepted ./pnpm"
  fi
  if [[ -f "$PWD_RAN" ]]; then
    fail "shim-only PATH ran ./pnpm"
  fi
  # An exported function and a builtin are not installed tools.
  pnpm() { printf x > "$tmp/rt/function-ran"; }
  export -f pnpm
  rm -f "$tmp/rt/function-ran"
  if PATH="$bin" real_tool pnpm; then
    :
  else
    fail "real pnpm was hidden by an exported function"
  fi
  if [[ -f "$tmp/rt/function-ran" ]]; then
    fail "real_tool invoked the pnpm function"
  fi
  if PATH="$bin" real_tool '['; then
    fail "real_tool accepted the [ builtin"
  fi
  if PATH="$other" real_tool pnpm; then
    fail "an exported pnpm function was accepted as an installed pnpm"
  fi
)

expect_tool "$shims//:$bin" "double slash"
expect_tool "$shims/.:$bin" "dot segment"
expect_tool "$shims/../bin" "parent of the shim directory"
ln -s "$shims" "$tmp/rt/shim-link"
if PATH="$tmp/rt/shim-link" real_tool pnpm; then
  fail "a symlink to the shim directory was accepted"
fi
expect_tool "$tmp/rt/shim-link:$bin" "symlink to the shim directory before the real tool"
ln -s "$bin" "$tmp/rt/bin-link"
expect_tool "$tmp/rt/bin-link" "symlink to the real tool directory"
(
  cd "$shims"
  expect_tool ".:$bin" "relative dot while the working directory is the shim directory"
  if PATH="." real_tool pnpm; then
    fail "relative dot was accepted while the working directory is the shim directory"
  fi
  if PATH=":" real_tool pnpm; then
    fail "an empty PATH entry was accepted while the working directory is the shim directory"
  fi
)
slashy="${shims%/*}//${shims##*/}"
SAFE_CHAIN_SHIMS="$slashy"
if PATH="$shims" real_tool pnpm; then
  fail "a shim path with a repeated slash was not recognized"
fi
expect_tool "$bin" "real tool when the shim path has a repeated slash"
SAFE_CHAIN_SHIMS="$shims"

# A longer directory whose path ends with the shim path must stay on PATH.
decoy="$tmp/rt/prefix${shims}"
mkdir -p "$decoy"
write_exec "$decoy/poetry" '#!/bin/sh
exit 0'
write_exec "$shims/poetry" '#!/bin/sh
exit 0'
if ! PATH="$decoy:$shims" real_tool poetry; then
  fail "a PATH entry that only ends with the shim path was removed"
fi

# command -v result under the shim directory is rejected even when the entry is not the directory itself.
mkdir -p "$shims/extra"
write_exec "$shims/extra/uv" '#!/bin/sh
exit 0'
if PATH="$shims/extra" real_tool uv; then
  fail "a command inside the shim directory was accepted"
fi
# A directory below a symlink to the shim directory is physically inside it.
if PATH="$tmp/rt/shim-link/extra" real_tool uv; then
  fail "a command below a symlink to the shim directory was accepted"
fi
found_in_shims "$tmp/rt/shim-link/extra/uv" "$shims" \
  || fail "a command below a symlink to the shim directory was not placed in the shim directory"
# That PATH entry is dropped, so it does not hide a real tool that comes after it.
write_exec "$tmp/rt/uv-bin/uv" '#!/bin/sh
exit 0'
if ! PATH="$tmp/rt/shim-link/extra:$tmp/rt/uv-bin" real_tool uv; then
  fail "a PATH entry below a symlink to the shim directory hid the real tool after it"
fi
# The shim directory is spelled through a symlinked home, and the PATH entry through the real one.
mkdir -p "$tmp/rt/real-home/.safe-chain/shims/extra"
ln -s "$tmp/rt/real-home" "$tmp/rt/home-link"
write_exec "$tmp/rt/real-home/.safe-chain/shims/extra/uv" '#!/bin/sh
exit 0'
SAFE_CHAIN_SHIMS="$tmp/rt/home-link/.safe-chain/shims"
if PATH="$tmp/rt/real-home/.safe-chain/shims/extra" real_tool uv; then
  fail "a command below the shim directory of a symlinked home was accepted"
fi
if PATH="$tmp/rt/real-home/.safe-chain/shims/extra/../extra" real_tool uv; then
  fail "a dot-dot spelling below the shim directory of a symlinked home was accepted"
fi
SAFE_CHAIN_SHIMS="$shims"
# A sibling of the shim directory is outside it, also through the symlink.
expect_tool "$tmp/rt/shim-link/../bin" "parent of a symlink to the shim directory"
(
  cd "$shims"
  # /pnpm is in the root directory. A bare name is in the working directory.
  if found_in_shims /pnpm "$shims"; then
    fail "a command in the root directory was placed in the shim directory"
  fi
  found_in_shims pnpm "$shims" \
    || fail "a bare command name was not placed in the working directory"
)

# The shim path is not a glob. shim[s] must not remove a different directory named shims.
glob_root="$tmp/rt/glob"
mkdir -p "$glob_root/shims" "$glob_root/shim[s]"
write_exec "$glob_root/shims/rg" '#!/bin/sh
exit 0'
write_exec "$glob_root/shim[s]/rg" '#!/bin/sh
exit 0'
SAFE_CHAIN_SHIMS="$glob_root/shim[s]"
if ! PATH="$glob_root/shim[s]:$glob_root/shims" real_tool rg; then
  fail "shim path was treated as a glob and hid the real command"
fi
if PATH="$glob_root/shim[s]" real_tool rg; then
  fail "literal shim directory with a glob character was accepted"
fi

# --- pnpm_is_corepack_shim -------------------------------------------------

corepack_bin="$tmp/rt/corepack-bin"
mkdir -p "$corepack_bin"
write_exec "$corepack_bin/pnpm" '#!/bin/sh
exit 0'
SAFE_CHAIN_BIN="$corepack_bin"
SAFE_CHAIN_SHIMS="$shims"

if ! PATH="$corepack_bin" pnpm_is_corepack_shim; then
  fail "pnpm in SAFE_CHAIN_BIN was not recognized as the Corepack shim"
fi
if ! PATH="$corepack_bin/" pnpm_is_corepack_shim; then
  fail "a trailing slash on the Corepack bin was not recognized"
fi
if ! PATH="$corepack_bin//" pnpm_is_corepack_shim; then
  fail "a repeated slash on the Corepack bin was not recognized"
fi
if ! PATH="$corepack_bin/." pnpm_is_corepack_shim; then
  fail "a dot segment on the Corepack bin was not recognized"
fi
ln -s "$corepack_bin" "$tmp/rt/corepack-link"
if ! PATH="$tmp/rt/corepack-link" pnpm_is_corepack_shim; then
  fail "a symlink to the Corepack bin was not recognized"
fi
if PATH="$bin" pnpm_is_corepack_shim; then
  fail "a pnpm outside SAFE_CHAIN_BIN was treated as the Corepack shim"
fi
SAFE_CHAIN_BIN="${corepack_bin}/"
if ! PATH="$corepack_bin" pnpm_is_corepack_shim; then
  fail "a trailing slash on SAFE_CHAIN_BIN hid the Corepack shim"
fi
SAFE_CHAIN_BIN="$corepack_bin"

# --- find_files and first_lock --------------------------------------------

repo="$tmp/repo"
mkdir -p "$repo/aaa" "$repo/mmm" "$repo/packages/web" "$repo/zzz"
printf 'lock\n' > "$repo/aaa/pnpm-lock.yaml"
printf 'lock\n' > "$repo/mmm/pnpm-lock.yaml"
printf 'lock\n' > "$repo/pnpm-lock.yaml"
printf 'lock\n' > "$repo/packages/web/uv.lock"
printf 'lock\n' > "$repo/packages/web/poetry.lock"
printf 'lock\n' > "$repo/zzz/pnpm-lock.yaml"
printf 'lock\n' > "$repo/aaa/poetry.lock"
printf '%s\n' '{"name":"aaa"}' > "$repo/aaa/package.json"
pnpm_pin='pnpm@11.3.0+sha512.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin}\"}" > "$repo/mmm/package.json"
printf '%s\n' '{"name":"root"}' > "$repo/package.json"

git -C "$repo" init -q
git -C "$repo" add \
  aaa/pnpm-lock.yaml aaa/package.json \
  mmm/pnpm-lock.yaml mmm/package.json \
  pnpm-lock.yaml package.json \
  packages/web/uv.lock packages/web/poetry.lock

(
  cd "$repo"
  pnpm_found=$(find_files pnpm-lock.yaml | sort)
  [[ "$pnpm_found" == $'aaa/pnpm-lock.yaml\nmmm/pnpm-lock.yaml\npnpm-lock.yaml' ]] \
    || fail "find_files pnpm-lock.yaml: [$pnpm_found]"
  if find_files pnpm-lock.yaml | grep -qx 'zzz/pnpm-lock.yaml'; then
    fail "find_files listed an untracked pnpm-lock.yaml"
  fi
  poetry_found=$(find_files poetry.lock)
  [[ "$poetry_found" == "packages/web/poetry.lock" ]] || fail "find_files poetry.lock: [$poetry_found]"

  collect_lockfiles
  got=$(first_lock pnpm-lock.yaml)
  [[ "$got" == "pnpm-lock.yaml" ]] || fail "first_lock should prefer the root pnpm-lock.yaml, got [$got]"
  got=$(first_lock uv.lock)
  [[ "$got" == "packages/web/uv.lock" ]] || fail "first_lock uv.lock got [$got]"
  if pnpm_package_manager_declared; then
    fail "a pin on one pnpm lockfile must not cover the root or a sibling"
  fi
  package_manager_applies mmm \
    || fail "packageManager in mmm should apply to mmm"
  if package_manager_applies . || package_manager_applies aaa; then
    fail "a nested packageManager must not apply to the repo root or to aaa"
  fi
  printf '%s\n' '{"name":"mmm","description":"see \"packageManager\" docs"}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "packageManager text outside the field was accepted"
  fi
  printf '%s\n' '{"name":"mmm","packageManager":"yarn@4.9.0+sha512.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "a Yarn packageManager was accepted for pnpm"
  fi
  printf '%s\n' '{"name":"mmm","packageManager":"pnpm@11.3.0"}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "a pnpm pin with no integrity hash was accepted"
  fi
  printf '%s\n' '{"name":"mmm","packageManager":"pnpm@11.3.0+sha512.aaa="}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "a pnpm pin with a non-hex sha512 hash was accepted"
  fi
  printf '%s\n' '{"name":"mmm","packageManager":"pnpm@11.3.0+sha512.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "a 64-character sha512 hash was accepted"
  fi
  printf '%s\n' '{"name":"mmm","packageManager":"pnpm@https://evil.example/pnpm.tgz?x=1+sha512.aaaa"}' > mmm/package.json
  if package_manager_applies mmm; then
    fail "a URL packageManager was accepted"
  fi
  # The same rejections when the hash has the full 128 characters.
  printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"pnpm@https://evil.example/pnpm.tgz?x=1+sha512.${pnpm_pin#*sha512.}\"}" > mmm/package.json
  if package_manager_applies mmm; then
    fail "a URL packageManager with a 128-character hash was accepted"
  fi
  printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin%a}g\"}" > mmm/package.json
  if package_manager_applies mmm; then
    fail "a 128-character sha512 hash with a non-hex character was accepted"
  fi
  printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin%a}A\"}" > mmm/package.json
  if package_manager_applies mmm; then
    fail "a 128-character sha512 hash with an uppercase character was accepted"
  fi
  printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin}\"}" > mmm/package.json
  printf '%s\n' "{\"name\":\"root\",\"packageManager\":\"${pnpm_pin}\"}" > package.json
  printf '%s\n' '{"name":"aaa","packageManager":"pnpm@9.0.0"}' > aaa/package.json
  if package_manager_applies aaa; then
    fail "an unhashed packageManager in aaa inherited the root pin"
  fi
  if pnpm_package_manager_declared; then
    fail "an unhashed nested packageManager must not count as every lockfile pinned"
  fi
  printf '%s\n' '{' > aaa/package.json
  if package_manager_applies aaa; then
    fail "invalid package.json in aaa inherited the root pin"
  fi
  printf '%s\n' '{"name":"aaa"}' > aaa/package.json
  package_manager_applies aaa \
    || fail "a root packageManager should apply to a nested lockfile directory"
  pre_pin="pnpm@11.3.0-rc.1+sha512.${pnpm_pin#*sha512.}"
  printf '%s\n' "{\"name\":\"aaa\",\"packageManager\":\"${pre_pin}\"}" > aaa/package.json
  package_manager_applies aaa \
    || fail "a prerelease pnpm pin with a 128-character hash was rejected"
  printf '%s\n' '{"name":"aaa"}' > aaa/package.json
  package_manager_applies . \
    || fail "a root packageManager should apply at the repo root"
  pnpm_package_manager_declared \
    || fail "every pnpm lockfile inherits a pin, so Corepack may be enabled"

  # Corepack does not read the package.json of an installed package, in node_modules/<name>
  # or node_modules/@<scope>/<name>. It reads the one in a directory below that package.
  mkdir -p node_modules/dep/sub node_modules/@scope/dep
  printf '%s\n' '{"name":"dep","packageManager":"pnpm@9.0.0"}' > node_modules/dep/package.json
  printf '%s\n' '{"name":"@scope/dep","packageManager":"yarn@4.9.0"}' > node_modules/@scope/dep/package.json
  printf '%s\n' '{"name":"sub","packageManager":"pnpm@9.0.0"}' > node_modules/dep/sub/package.json
  package_manager_applies node_modules/dep \
    || fail "an installed package should inherit the root pin, whatever its own packageManager is"
  package_manager_applies node_modules/@scope/dep \
    || fail "a scoped installed package should inherit the root pin"
  if package_manager_applies node_modules/dep/sub; then
    fail "an unhashed packageManager below an installed package inherited the root pin"
  fi
  printf '%s\n' '{"name":"root"}' > package.json
  printf '%s\n' "{\"name\":\"dep\",\"packageManager\":\"${pnpm_pin}\"}" > node_modules/dep/package.json
  printf '%s\n' "{\"name\":\"@scope/dep\",\"packageManager\":\"${pnpm_pin}\"}" > node_modules/@scope/dep/package.json
  printf '%s\n' "{\"name\":\"sub\",\"packageManager\":\"${pnpm_pin}\"}" > node_modules/dep/sub/package.json
  if package_manager_applies node_modules/dep; then
    fail "a pin in an installed package was accepted; Corepack does not read it"
  fi
  if package_manager_applies node_modules/@scope/dep; then
    fail "a pin in a scoped installed package was accepted; Corepack does not read it"
  fi
  package_manager_applies node_modules/dep/sub \
    || fail "a pin in a directory below an installed package should apply there"
)

# No root lockfile: first_lock returns the first nested match, and a later directory still counts.
nested="$tmp/nested"
mkdir -p "$nested/aaa" "$nested/mmm"
printf 'lock\n' > "$nested/aaa/pnpm-lock.yaml"
printf 'lock\n' > "$nested/mmm/pnpm-lock.yaml"
printf '%s\n' '{"name":"aaa"}' > "$nested/aaa/package.json"
printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin}\"}" > "$nested/mmm/package.json"
git -C "$nested" init -q
git -C "$nested" add -A
(
  cd "$nested"
  collect_lockfiles
  got=$(first_lock pnpm-lock.yaml)
  [[ "$got" == "aaa/pnpm-lock.yaml" ]] || fail "first_lock without a root lock got [$got]"
  if pnpm_package_manager_declared; then
    fail "a pin on mmm must not cover the aaa lockfile"
  fi
  printf '%s\n' '{"name":"mmm"}' > mmm/package.json
  if pnpm_package_manager_declared; then
    fail "packageManager was reported when no lockfile directory declares it"
  fi
  printf '%s\n' "{\"name\":\"aaa\",\"packageManager\":\"${pnpm_pin}\"}" > aaa/package.json
  if pnpm_package_manager_declared; then
    fail "a pin on aaa must not cover the mmm lockfile"
  fi
  printf '%s\n' "{\"name\":\"mmm\",\"packageManager\":\"${pnpm_pin}\"}" > mmm/package.json
  pnpm_package_manager_declared \
    || fail "every pnpm lockfile has a pin, so Corepack may be enabled"
)

# --- Safe Chain shims -------------------------------------------------------

# A first run fails after Safe Chain is installed. The installer then sees this version and exits
# without setup-ci, so the retry itself must replace the blocking stubs.
box="$tmp/box"
box_shims="$box/home/.safe-chain/shims"
mkdir -p "$box/repo" "$box/scripts" "$box/tools"
: > "$box/repo/pnpm-lock.yaml"
ln -s "$(command -v node)" "$box/tools/node"
cp "$root/skills/security/defense-in-depth/scripts/setup-cloud-environment.sh" "$box/scripts/"
write_exec "$box/real/pnpm" '#!/bin/sh
echo "unprotected pnpm $*" >> "$LOG"'
write_exec "$box/tools/curl" '#!/bin/sh
echo curl >> "$LOG"
exit 22'
write_exec "$box/tools/sha256sum" '#!/bin/sh
exit 0'
# setup-ci writes shims that take their directory off PATH, as Safe Chain does.
write_exec "$box/home/.safe-chain/bin/safe-chain" '#!/bin/sh
if [ "$1" = setup-ci ]; then
  for name in pnpm python3; do
    printf "%s\n" "#!/bin/sh" "# generated" "PATH=/usr/bin:/bin exec \"$0\" $name \"\$@\"" \
      > "$HOME/.safe-chain/shims/$name"
  done
  exit 0
fi
echo "safe-chain $* nested=$(command -v pnpm || true)" >> "$LOG"'

run_box() {
  : > "$box/log"
  (
    cd "$box/repo"
    env -i HOME="$box/home" LOG="$box/log" CLAUDE_ENV_FILE="$box/env" \
      PATH="$box/tools:$box/real:/usr/bin:/bin" bash "$box/scripts/setup-cloud-environment.sh"
  ) > "$box/out" 2>&1
}

if run_box; then
  fail "the bootstrap ran without safe-chain-shim.sh beside it"
fi
grep -q 'safe-chain-shim.sh is missing' "$box/out" || fail "missing shim: $(cat "$box/out")"
[[ ! -s "$box/log" ]] || fail "a missing shim did not stop the bootstrap before the download"

cp "$root/skills/security/defense-in-depth/scripts/safe-chain-shim.sh" "$box/scripts/"
if run_box; then
  fail "the bootstrap passed after a failed download"
fi
grep -q 'Safe Chain is not set up' "$box_shims/pnpm" || fail "a failed download left no blocking stub"

write_exec "$box/tools/curl" '#!/bin/sh
while [ "$1" != "-o" ]; do shift; done
echo "exit 0" > "$2"'
run_box || fail "the retry failed: $(cat "$box/out")"
grep -qx "safe-chain pnpm install --frozen-lockfile nested=$box_shims/pnpm" "$box/log" \
  || fail "a pnpm started by the install does not reach Safe Chain: $(cat "$box/log")"
if grep -q unprotected "$box/log"; then
  fail "the retry ran pnpm without Safe Chain"
fi
grep -q '^# generated' "$box_shims/python3" || fail "the generated python3 shim was replaced"

# Safe Chain finds the real command through the same PATH, so the shim must not send it back.
# A copy of bash with that name is the parent process here. The CPU limit stops an endless loop.
mkdir -p "$box/parent"
cp "$(command -v bash)" "$box/parent/safe-chain"
: > "$box/log"
(
  ulimit -t 5
  LOG="$box/log" PATH="$box_shims:$box/parent:$box/real:/usr/bin:/bin" \
    safe-chain -c 'pnpm add x; exit $?'
) || fail "the shim did not run the real pnpm for Safe Chain"
grep -qx 'unprotected pnpm add x' "$box/log" || fail "wrong command for Safe Chain: $(cat "$box/log")"

# Without safe-chain on PATH, the shim must not run the real command.
: > "$box/log"
if LOG="$box/log" PATH="$box_shims:$box/real:/usr/bin:/bin" pnpm add x 2> "$box/out"; then
  fail "the shim passed without safe-chain on PATH"
fi
grep -q 'safe-chain is not on PATH, so pnpm is blocked' "$box/out" || fail "no block message: $(cat "$box/out")"
[[ ! -s "$box/log" ]] || fail "the shim ran the real pnpm without safe-chain"

printf 'ok: setup-cloud-environment helpers\n'
