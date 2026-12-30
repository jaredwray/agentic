#!/bin/sh
# Safe Chain shim for one package manager, installed under each manager's name.
#
# The shim Safe Chain generates drops its own directory from PATH before it runs the command, so a
# package script that starts another install skips Safe Chain. This one leaves PATH alone. Safe Chain
# then finds this file again when it starts the real command, and that call runs the real command.
# Copied into the target repo as scripts/safe-chain-shim.sh; setup-cloud-environment.sh installs it.

# Trim trailing slashes. The result is in _rtrim_out.
_rtrim_slashes() {
	_rtrim_out=$1
	while [ "$_rtrim_out" != "/" ] && [ "${_rtrim_out%/}" != "$_rtrim_out" ]; do
		_rtrim_out=${_rtrim_out%/}
	done
}

# Drop this shim directory from one PATH value.
remove_shim_from_path() {
	case "$0" in
		*/*) _dir=${0%/*} ;;
		*) _dir=. ;;
	esac
	_safe_chain_phys=$(CDPATH= cd -- "$_dir" 2>/dev/null && pwd -P)
	_rtrim_slashes "$_dir"
	_dir_trimmed=$_rtrim_out
	_newpath=""
	_rest="$PATH:"
	while [ -n "$_rest" ]; do
		_entry=${_rest%%:*}
		_rest=${_rest#*:}
		_rtrim_slashes "$_entry"
		_trimmed=$_rtrim_out
		if [ -n "$_safe_chain_phys" ] && [ "$_trimmed" = "$_safe_chain_phys" ]; then
			continue
		fi
		case "$_dir_trimmed" in
			/*) [ "$_trimmed" = "$_dir_trimmed" ] && continue ;;
		esac
		_newpath="${_newpath}${_entry}:"
	done
	echo "${_newpath%:}"
}

# The parent is the Safe Chain program.
parent_is_safe_chain() {
	_ppid=${PPID:-}
	if [ -z "$_ppid" ]; then
		return 1
	fi
	if [ -d /proc ]; then
		_exe=""
		if command -v readlink >/dev/null 2>&1; then
			_exe=$(readlink "/proc/${_ppid}/exe" 2>/dev/null || true)
		elif [ -x /usr/bin/readlink ]; then
			_exe=$(/usr/bin/readlink "/proc/${_ppid}/exe" 2>/dev/null || true)
		fi
		case "$_exe" in
			*/safe-chain|*/safe-chain" (deleted)")
				return 0
				;;
		esac
		return 1
	fi
	_comm=$(ps -p "$_ppid" -o comm= 2>/dev/null || true)
	_comm=${_comm#"${_comm%%[![:space:]]*}"}
	_comm=${_comm%"${_comm##*[![:space:]]}"}
	case "$_comm" in
		safe-chain|*/safe-chain)
			return 0
			;;
	esac
	return 1
}

# Find the real command. Do not return this shim.
real_command() {
	PATH=$(remove_shim_from_path) command -v "$1"
}

case "$0" in
	*/*) _cmd=${0##*/} ;;
	*) _cmd=$0 ;;
esac

if parent_is_safe_chain; then
	original_cmd=$(real_command "$_cmd")
	if [ -z "$original_cmd" ]; then
		printf 'Error: Could not find original %s\n' "$_cmd" >&2
		exit 1
	fi
	exec "$original_cmd" "$@"
fi

if command -v safe-chain >/dev/null 2>&1; then
	# yao-pkg reads PKG_EXECPATH and can treat the command name as a script.
	unset PKG_EXECPATH
	exec safe-chain "$_cmd" "$@"
fi

printf 'Warning: safe-chain is not available. %s will run without it.\n' "$_cmd" >&2
original_cmd=$(real_command "$_cmd")
if [ -n "$original_cmd" ]; then
	exec "$original_cmd" "$@"
fi
printf 'Error: Could not find original %s\n' "$_cmd" >&2
exit 1
