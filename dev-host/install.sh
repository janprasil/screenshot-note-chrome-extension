#!/bin/sh
# Registers the development native host for Chrome. Usage: ./dev-host/install.sh [extension-id]
# Without an ID it uses the ID of the matching build (dist/, dist-staging/, dist-local/) from scripts/environments.mjs.
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
ENVIRONMENT="${SN_EXTENSION_ENV:-production}"
# Same host names as the Mac app environments; the extension build must match (npm run build / build:staging / build:local).
ENV_INFO="$(SN_ENV="$ENVIRONMENT" node --input-type=module -e "
const { ENVIRONMENTS } = await import('$DIR/../scripts/environments.mjs');
const env = Object.hasOwn(ENVIRONMENTS, process.env.SN_ENV) ? ENVIRONMENTS[process.env.SN_ENV] : null;
if (!env) { console.error('SN_EXTENSION_ENV must be production, staging or local'); process.exit(1); }
console.log(env.host + ' ' + env.id);
")"
HOST_NAME="${ENV_INFO% *}"
EXTENSION_ID="${1:-${ENV_INFO#* }}"
# Extension ID is 32 letters a-p, anything else would break the manifest JSON.
case "$EXTENSION_ID" in
  *[!a-p]*) echo "Invalid extension ID: $EXTENSION_ID" >&2; exit 1 ;;
esac
[ "${#EXTENSION_ID}" -eq 32 ] || { echo "Invalid extension ID length: $EXTENSION_ID" >&2; exit 1; }
NODE="$(command -v node)"
TARGET="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"

# Chrome starts hosts with a minimal PATH, so pin the node binary.
cat > "$DIR/run-host.sh" <<SH
#!/bin/sh
exec "$NODE" "$DIR/host.mjs"
SH
chmod +x "$DIR/run-host.sh"

mkdir -p "$TARGET"
cat > "$TARGET/$HOST_NAME.json" <<JSON
{
  "name": "$HOST_NAME",
  "description": "Screenshot Note development bridge",
  "path": "$DIR/run-host.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXTENSION_ID/"]
}
JSON
echo "Installed $TARGET/$HOST_NAME.json"
