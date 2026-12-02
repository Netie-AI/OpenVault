#!/bin/sh
# Run the deploy image and wait until Docker reports HEALTHCHECK healthy.
# Does not publish :5000. Does not set OPENVAULT_ALLOW_PUBLIC_BIND.
set -eu

IMAGE=${1:?image ref}
NAME=openvault-smoke

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm openvault-smoke-data >/dev/null 2>&1 || true

docker run -d --name "$NAME" \
    --health-interval=5s \
    --health-timeout=5s \
    --health-retries=24 \
    --health-start-period=60s \
    -v openvault-smoke-data:/var/lib/openvault \
    "$IMAGE"

fail() {
    echo "smoke failed: $1" >&2
    docker logs "$NAME" >&2 || true
    docker inspect "$NAME" >&2 || true
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    exit 1
}

status=none
i=0
while [ "$i" -lt 48 ]; do
    status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME")
    running=$(docker inspect --format '{{.State.Running}}' "$NAME")
    echo "health=${status} running=${running}"
    if [ "$status" = "healthy" ]; then
        break
    fi
    if [ "$status" = "unhealthy" ] || [ "$running" != "true" ]; then
        fail "container status=${status} running=${running}"
    fi
    i=$((i + 1))
    sleep 5
done

if [ "$status" != "healthy" ]; then
    fail "timed out waiting for HEALTHCHECK healthy"
fi

if ! docker exec -i "$NAME" /opt/openvault/.venv/bin/python - <<'PY'
import json
import os
import pathlib
import urllib.request

assert os.environ.get("OPENVAULT_ALLOW_PUBLIC_BIND") in (None, "")
assert os.environ["OPENVAULT_HOME"] == "/var/lib/openvault"
assert os.getuid() == 1200
assert os.getgid() == 1200
port = os.environ.get("OPENVAULT_API_PORT") or "5000"
url = "http://127.0.0.1:%s/api/healthz" % port
payload = json.loads(urllib.request.urlopen(url, timeout=4).read())
assert payload.get("status") == "ok", payload
assert payload.get("service") == "openvault", payload

def listeners(path: str) -> list[str]:
    file = pathlib.Path(path)
    if not file.exists():
        return []
    found: list[str] = []
    for line in file.read_text().splitlines()[1:]:
        local = line.split()[1]
        ip, hex_port = local.split(":")
        if int(hex_port, 16) == int(port):
            found.append(ip)
    return found

v4 = listeners("/proc/net/tcp")
v6 = listeners("/proc/net/tcp6")
assert v4, "nothing listening on the API port"
assert all(ip == "0100007F" for ip in v4), v4
assert all(ip == "00000000000000000000000001000000" for ip in v6), v6
print(payload)
PY
then
    fail "in-container health assertions"
fi

bindings=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$NAME")
echo "port_bindings=${bindings}"
if [ "$bindings" != "null" ] && [ "$bindings" != "{}" ]; then
    fail "port published: ${bindings}"
fi

mounts=$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$NAME")
echo "mounts=${mounts}"
case " ${mounts} " in
    *"/var/lib/openvault "*) ;;
    *) fail "vault dir is not a mount" ;;
esac

docker rm -f "$NAME" >/dev/null
echo "smoke healthy"
