#!/bin/sh
# Bench's start command on Railway, in front of every process that signs:
#
#   sh scripts/start-with-key-files.sh npm start
#   sh scripts/start-with-key-files.sh npm run settle-sales
#   sh scripts/start-with-key-files.sh npm run open-tokens
#
# Bench loads its keys only from files, by path (BENCH_PAYER_KEYPAIR_PATH,
# APPROVAL_SIGNER_KEYPAIR_PATH, METADATA_UPLOADER_KEYPAIR_PATH, and Turnkey's
# TURNKEY_API_PRIVATE_KEY_PATH for the server, TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH
# for the jobs), never from a variable: a variable is copied into every child
# process. Railway hands secrets over only as variables (a sealed one is
# hidden from its dashboard, not from the process). So on Railway each key is
# a sealed variable holding the key file's text: a Solana keypair file's JSON
# array of 64 numbers (BENCH_PAYER_KEYPAIR, APPROVAL_SIGNER_KEYPAIR,
# METADATA_UPLOADER_KEYPAIR), or a Turnkey API private key's 64 hex digits
# (TURNKEY_API_PRIVATE_KEY, the server's; TURNKEY_SCRIPT_API_PRIVATE_KEY, the
# jobs'). Each is checked for its own form, and this script, for each one
# that is set:
#
#   1. writes it into a file in a new folder only this user can read (folder
#      0700; the file is made 0400, never anything wider), under /dev/shm when
#      there is one, so the key stays in memory;
#   2. sets the matching *_PATH to that file;
#   3. removes the variable;
#
# and then replaces itself with the command (exec), so the command and its
# children get only the paths, and the umask they started with. Every variable is checked before any file is
# written, so a refusal leaves no file behind. It prints nothing but its
# refusals, which name a variable and never quote it, and it writes with the
# shell's built-in printf, so a key never appears in a process's arguments.
# The app checks the keys themselves at start-up (instrumentation.ts:
# server-keys-start.ts).
#
# docs/connections-and-approvals.md, section 5 (Server secrets);
# docs/docs-index.md, step 20 (Go-live).

set -eu

KEYPAIR_VARIABLES="BENCH_PAYER_KEYPAIR APPROVAL_SIGNER_KEYPAIR METADATA_UPLOADER_KEYPAIR"
HEX_KEY_VARIABLES="TURNKEY_API_PRIVATE_KEY TURNKEY_SCRIPT_API_PRIVATE_KEY"
KEY_VARIABLES="$KEYPAIR_VARIABLES $HEX_KEY_VARIABLES"

# Whether the variable named $1 holds a Turnkey key's hex, not a keypair's array.
is_hex_variable() {
  case " $HEX_KEY_VARIABLES " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

refuse() {
  printf 'start-with-key-files: %s\n' "$1" >&2
  exit 1
}

# The variable's text, without the spaces and line ends around it (a pasted
# value often ends in one), in $key_text.
read_key_text() {
  eval "key_text=\$$1"
  key_text="${key_text#"${key_text%%[![:space:]]*}"}"
  key_text="${key_text%"${key_text##*[![:space:]]}"}"
}

[ "$#" -gt 0 ] || refuse "no command to start"
command_umask=$(umask)

for name in $KEY_VARIABLES; do
  eval "is_set=\${$name+set}"
  [ "$is_set" = set ] || continue
  eval "path_set=\${${name}_PATH+set}"
  if [ "$path_set" = set ]; then
    refuse "$name and ${name}_PATH are both set: set only $name"
  fi
  read_key_text "$name"
  [ -n "$key_text" ] || refuse "$name is empty"
  if is_hex_variable "$name"; then
    case "$key_text" in
      *[!0-9a-fA-F]*) refuse "$name doesn't hold a Turnkey API private key (64 hex digits)" ;;
    esac
    [ "${#key_text}" -eq 64 ] ||
      refuse "$name doesn't hold a Turnkey API private key (64 hex digits)"
  else
    case "$key_text" in
      \[*\]) ;;
      *) refuse "$name doesn't hold a keypair file's text (a JSON array of 64 numbers)" ;;
    esac
  fi
done

key_dir=""
for name in $KEY_VARIABLES; do
  eval "is_set=\${$name+set}"
  [ "$is_set" = set ] || continue
  if [ -z "$key_dir" ]; then
    if [ -d /dev/shm ] && [ -w /dev/shm ]; then
      base=/dev/shm
    else
      base="${TMPDIR:-/tmp}"
    fi
    key_dir=$(mktemp -d "$base/bench-keys.XXXXXXXX") ||
      refuse "can't make a private folder under $base"
    chmod 700 "$key_dir"
  fi
  read_key_text "$name"
  if is_hex_variable "$name"; then
    file="$key_dir/$name.hex"
  else
    file="$key_dir/$name.json"
  fi
  umask 377
  printf '%s' "$key_text" >"$file" || refuse "can't write $name into its file"
  umask "$command_umask"
  key_text=""
  unset "$name"
  export "${name}_PATH=$file"
done

unset key_text is_set path_set key_dir base file name command_umask
exec "$@"
