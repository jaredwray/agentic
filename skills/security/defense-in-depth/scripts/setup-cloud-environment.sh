#!/usr/bin/env bash
# setup-cloud-environment.sh — Aikido Safe Chain bootstrap for Codespaces, Cursor Cloud Agents,
# Claude Code on the web, and Codex cloud.
#
# Safe Chain shims the npm and Python package managers. This script installs it, then runs the
# frozen install of every tracked lockfile: pnpm-lock.yaml, uv.lock, and poetry.lock. A root
# with only requirements files gets the shims and no install.
#
# Fail closed: never install dependencies unless Safe Chain shims are on PATH.
# uv and poetry must already be installed. This script does not fetch them.
# Copied into the target repo as scripts/setup-cloud-environment.sh.

set -euo pipefail

export SAFE_CHAIN_VERSION="1.5.15"
SAFE_CHAIN_INSTALLER_SHA256="de0565e3d6346407a604e84e639e95fea8758748063da2216bbfdca5feda5dd2"
SAFE_CHAIN_INSTALLER_URL="https://github.com/AikidoSec/safe-chain/releases/download/${SAFE_CHAIN_VERSION}/install-safe-chain.sh"
SAFE_CHAIN_SHIMS="${HOME}/.safe-chain/shims"
SAFE_CHAIN_BIN="${HOME}/.safe-chain/bin"
lockfiles=()

persist_shim_path() {
  local rc="$1"
  local line="export PATH=\"${SAFE_CHAIN_SHIMS}:${SAFE_CHAIN_BIN}:\$PATH\""
  if [[ -f "$rc" ]] && grep -Fqx -- "$line" "$rc"; then
    return 0
  fi
  mkdir -p "$(dirname "$rc")"
  printf '\n# Aikido Safe Chain shims\n%s\n' "$line" >> "$rc"
}

# Drop PATH entries that are exactly the shim directory or that directory with one trailing slash.
# Split on IFS=: so a suffix, a glob character, or a missing trailing colon cannot edit another entry.
path_without_shims() {
  local dir="$1"
  local path="$2"
  local entry last sentinel
  local -a entries=() kept=()
  local IFS=:
  if [[ -z "$path" ]]; then
    printf '\n'
    return 0
  fi
  # A trailing sentinel keeps a final empty field. read -ra otherwise drops it.
  sentinel=$'\x1f'
  read -ra entries <<< "${path}${sentinel}"
  last="${entries[-1]}"
  entries[-1]="${last%"$sentinel"}"
  for entry in "${entries[@]}"; do
    [[ "$entry" == "$dir" || "$entry" == "$dir/" ]] && continue
    kept+=("$entry")
  done
  printf '%s\n' "${kept[*]}"
}

# Print the path of name on PATH outside the shim directory. Fail when it is missing or inside it.
command_outside_shims() {
  local shims="$1"
  local name="$2"
  local filtered found
  filtered=$(path_without_shims "$shims" "$PATH")
  found=$(
    hash -r
    PATH="$filtered" command -v -- "$name"
  ) || return 1
  case "$found" in
    "$shims" | "$shims"/*) return 1 ;;
  esac
  printf '%s\n' "$found"
}

# True when the tool is on PATH outside the Safe Chain shims.
real_tool() {
  command_outside_shims "$SAFE_CHAIN_SHIMS" "$1" >/dev/null
}

# True when the pnpm that would run is the Corepack shim in ~/.safe-chain/bin.
# A previous run leaves that file on PATH. It is not a preinstalled pnpm, and Corepack
# still selects a default release wherever no hashed pin applies.
pnpm_is_corepack_shim() {
  local found
  found=$(command_outside_shims "$SAFE_CHAIN_SHIMS" pnpm) || return 1
  [[ "$found" == "${SAFE_CHAIN_BIN}/pnpm" ]]
}

# Interpreter stub: run Python, but refuse a package manager invoked as a module.
# Short options are read one character at a time, the way CPython reads them.
render_python_stub() {
  local cmd="$1"
  local shims_q cmd_q
  shims_q=$(printf '%q' "$SAFE_CHAIN_SHIMS")
  cmd_q=$(printf '%q' "$cmd")
  cat <<EOF
#!/usr/bin/env bash
set -euo pipefail
shims=${shims_q}
$(declare -f path_without_shims command_outside_shims)
blocked() {
  echo "error: Safe Chain is not set up, so ${cmd} -m \$1 is blocked; run bash ./scripts/setup-cloud-environment.sh" >&2
  exit 1
}
module_blocked() {
  case "\${1%%.*}" in
    pip|pip3|pipx|uv|poetry|pdm) blocked "\$1" ;;
  esac
}
args=("\$@")
i=0
n=\${#args[@]}
while (( i < n )); do
  arg="\${args[i]}"
  if [[ "\$arg" == "-" || "\$arg" == "--" || "\$arg" != -* ]]; then
    break
  fi
  if [[ "\$arg" == --* ]]; then
    if [[ "\$arg" == "--check-hash-based-pycs" ]]; then
      i=\$((i + 2))
      continue
    fi
    i=\$((i + 1))
    continue
  fi
  cluster="\${arg:1}"
  j=0
  clen=\${#cluster}
  stop=0
  while (( j < clen )); do
    c="\${cluster:j:1}"
    case "\$c" in
      c)
        stop=1
        break
        ;;
      m)
        if (( j + 1 < clen )); then
          module="\${cluster:j+1}"
        else
          module="\${args[i+1]:-}"
        fi
        module_blocked "\$module"
        stop=1
        break
        ;;
      W|X)
        if (( j + 1 >= clen )); then
          i=\$((i + 1))
        fi
        break
        ;;
      *)
        j=\$((j + 1))
        ;;
    esac
  done
  if (( stop )); then
    break
  fi
  i=\$((i + 1))
done
real=\$(command_outside_shims "\$shims" ${cmd_q}) || {
  echo "error: could not find ${cmd} outside the Safe Chain shims" >&2
  exit 1
}
exec "\$real" "\$@"
EOF
}

# Claude Code starts each Bash command from a shell snapshot taken at launch, not the rc files,
# and runs CLAUDE_ENV_FILE before every command instead. A failed SessionStart hook does not stop
# the session, so the shims go on its PATH before anything here can fail, holding stubs that
# refuse to run until Safe Chain's setup-ci replaces them.
seed_blocking_shims() {
  local cmd
  mkdir -p "$SAFE_CHAIN_SHIMS"
  for cmd in npm npx pnpm pnpx pip pip3 pipx uv uvx poetry pdm; do
    if [[ ! -e "${SAFE_CHAIN_SHIMS}/${cmd}" ]]; then
      printf '#!/bin/sh\necho "error: Safe Chain is not set up, so %s is blocked; run bash ./scripts/setup-cloud-environment.sh" >&2\nexit 1\n' \
        "$cmd" > "${SAFE_CHAIN_SHIMS}/${cmd}"
      chmod +x "${SAFE_CHAIN_SHIMS}/${cmd}"
    fi
  done
  # python -m pip never reaches the pip stub. python and python3 run Python and refuse a
  # package manager named as a module.
  for cmd in python python3; do
    if [[ ! -e "${SAFE_CHAIN_SHIMS}/${cmd}" ]]; then
      render_python_stub "$cmd" > "${SAFE_CHAIN_SHIMS}/${cmd}"
      chmod +x "${SAFE_CHAIN_SHIMS}/${cmd}"
    fi
  done
}

# Tracked files with these names at any depth; outside a git checkout, the current directory only.
find_files() {
  local name file
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    for name in "$@"; do
      git ls-files -- ":(glob)**/${name}"
    done
  else
    for name in "$@"; do
      for file in $name; do
        if [[ -e "$file" ]]; then
          printf '%s\n' "$file"
        fi
      done
    done
  fi
}

collect_lockfiles() {
  local lockfile
  lockfiles=()
  while IFS= read -r lockfile; do
    [[ -n "$lockfile" ]] || continue
    lockfiles+=("$lockfile")
  done < <(find_files pnpm-lock.yaml uv.lock poetry.lock)
}

# Print one lockfile with this name. Prefer the repo root. Otherwise print the first nested match.
first_lock() {
  local name="$1"
  local lockfile root="" nested=""
  for lockfile in ${lockfiles[@]+"${lockfiles[@]}"}; do
    [[ "${lockfile##*/}" == "$name" ]] || continue
    if [[ "$lockfile" != */* ]]; then
      root="$lockfile"
      break
    fi
    if [[ -z "$nested" ]]; then
      nested="$lockfile"
    fi
  done
  if [[ -n "$root" ]]; then
    printf '%s\n' "$root"
    return 0
  fi
  if [[ -n "$nested" ]]; then
    printf '%s\n' "$nested"
    return 0
  fi
  return 1
}

# Print the top-level packageManager when it is pnpm@<version>+sha512.<hash>.
# A Yarn value, a missing hash, or the same text outside that field does not count.
pnpm_package_manager_spec() {
  local manifest="$1"
  [[ -f "$manifest" ]] || return 1
  command -v node >/dev/null 2>&1 || return 1
  node --eval '
    const fs = require("fs");
    let data;
    try { data = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch { process.exit(1); }
    if (!data || typeof data !== "object" || Array.isArray(data)) process.exit(1);
    const value = data.packageManager;
    if (typeof value !== "string") process.exit(1);
    if (!/^pnpm@[^+\s]+\+sha512\.[A-Za-z0-9+/=_-]+$/.test(value)) process.exit(1);
    process.stdout.write(value);
  ' -- "$manifest"
}

# True when any pnpm lockfile directory, or an ancestor of one, has a hashed pnpm pin.
pnpm_package_manager_declared() {
  local lockfile
  for lockfile in ${lockfiles[@]+"${lockfiles[@]}"}; do
    [[ "${lockfile##*/}" == pnpm-lock.yaml ]] || continue
    package_manager_applies "$(dirname "$lockfile")" && return 0
  done
  return 1
}

# True when dir, or an ancestor up to the repo root, has a hashed pnpm pin.
# Corepack walks that same path. A pin only in some other directory does not apply.
package_manager_applies() {
  local dir="${1:-.}"
  local manifest
  while true; do
    if [[ "$dir" == "." || -z "$dir" ]]; then
      manifest="package.json"
      dir="."
    else
      manifest="${dir}/package.json"
    fi
    if pnpm_package_manager_spec "$manifest" >/dev/null; then
      return 0
    fi
    if [[ "$dir" == "." ]]; then
      return 1
    fi
    if [[ "$dir" == */* ]]; then
      dir="${dir%/*}"
    else
      dir="."
    fi
  done
}

main() {
  local git_root requirements lockfile dir tool corepack_pnpm=""

  if [[ -n "${CLAUDE_ENV_FILE:-}" ]]; then
    seed_blocking_shims
    persist_shim_path "$CLAUDE_ENV_FILE"
  fi

  if git_root=$(git rev-parse --show-toplevel 2>/dev/null); then
    cd "$git_root"
  fi

  collect_lockfiles
  requirements=$(find_files 'requirements*.txt' 'requirements*.in')

  if [[ ${#lockfiles[@]} -eq 0 && -z "$requirements" ]]; then
    echo "error: no pnpm-lock.yaml, uv.lock, poetry.lock, or requirements file found; refusing to install without a frozen lockfile" >&2
    exit 1
  fi

  if first_lock pnpm-lock.yaml >/dev/null; then
    if pnpm_is_corepack_shim; then
      corepack_pnpm=1
    elif ! real_tool pnpm \
      && command -v corepack >/dev/null \
      && pnpm_package_manager_declared; then
      mkdir -p "$SAFE_CHAIN_BIN"
      corepack enable --install-directory "$SAFE_CHAIN_BIN" pnpm
      export PATH="${SAFE_CHAIN_BIN}:${PATH}"
      corepack_pnpm=1
    fi

    if ! real_tool pnpm; then
      echo "error: pnpm is required on PATH before Safe Chain can wrap it" >&2
      exit 1
    fi

    # Corepack's shim uses a default release when the working directory and its
    # ancestors declare no packageManager. Do not run that default.
    if [[ -n "$corepack_pnpm" ]]; then
      for lockfile in ${lockfiles[@]+"${lockfiles[@]}"}; do
        [[ "${lockfile##*/}" == pnpm-lock.yaml ]] || continue
        if ! package_manager_applies "$(dirname "$lockfile")"; then
          echo "error: ${lockfile} has no packageManager in its directory or an ancestor; refusing to run Corepack's default pnpm" >&2
          exit 1
        fi
      done
    fi
  fi

  installer=$(mktemp)
  trap 'rm -f "$installer"' EXIT

  curl -fsSL "$SAFE_CHAIN_INSTALLER_URL" -o "$installer"
  echo "${SAFE_CHAIN_INSTALLER_SHA256}  ${installer}" | sha256sum -c -

  # NVM auto-selects from the current directory when sourced. Run outside the
  # repository so .nvmrc cannot break the installer's optional legacy scan.
  (
    cd /
    sh "$installer" --ci
  )

  export PATH="${SAFE_CHAIN_SHIMS}:${SAFE_CHAIN_BIN}:${PATH}"

  persist_shim_path "${HOME}/.profile"
  persist_shim_path "${HOME}/.bashrc"
  persist_shim_path "${HOME}/.zshrc"

  if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "$SAFE_CHAIN_SHIMS" >> "$GITHUB_PATH"
    printf '%s\n' "$SAFE_CHAIN_BIN" >> "$GITHUB_PATH"
  fi

  # Do not pipx-install uv or poetry. A top-level pin would still leave their dependencies
  # unpinned, and this bootstrap must not download a package manager from PyPI.
  for tool in uv poetry; do
    if ! lockfile=$(first_lock "${tool}.lock"); then
      continue
    fi
    if ! real_tool "$tool"; then
      echo "error: ${tool} is required on PATH to install from ${lockfile}" >&2
      exit 1
    fi
  done

  if [[ ${#lockfiles[@]} -eq 0 ]]; then
    pip safe-chain-verify
  fi

  for lockfile in ${lockfiles[@]+"${lockfiles[@]}"}; do
    dir=$(dirname "$lockfile")
    case "${lockfile##*/}" in
      pnpm-lock.yaml)
        # Run in the lockfile directory so Corepack reads the pin that applies there.
        (
          cd "$dir"
          pnpm safe-chain-verify
          pnpm install --frozen-lockfile
        )
        ;;
      uv.lock)
        uv safe-chain-verify
        (cd "$dir" && uv sync --locked)
        ;;
      poetry.lock)
        poetry safe-chain-verify
        (cd "$dir" && poetry sync)
        ;;
    esac
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
