# Custody API image. The repo-root Dockerfile stays the nvme-sentinel test runner.
# No secrets, no .env, no vault data. OPENVAULT_HOME is a volume.
# Bind stays 127.0.0.1. OPENVAULT_ALLOW_PUBLIC_BIND is intentionally unset.
# Follow-up, not this image: INTERNAL_WRITERS_URL and the 10.128.0.3
# services allowlist are hardcoded in OpenMW. Do not change them here.

FROM python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS build

COPY --from=ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb /uv /uvx /bin/

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/opt/openvault/.venv

WORKDIR /src
COPY pyproject.toml README.md ./
COPY nvme_sentinel ./nvme_sentinel
COPY Profiler/pyproject.toml Profiler/README.md ./Profiler/
COPY Profiler/nvme_profiler ./Profiler/nvme_profiler
COPY OpenMW/pyproject.toml OpenMW/uv.lock OpenMW/README.md ./OpenMW/
COPY OpenMW/openmw ./OpenMW/openmw

WORKDIR /src/OpenMW
RUN uv sync --frozen --no-dev --no-editable --no-cache

FROM python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS runtime

RUN groupadd --gid 10001 openvault \
    && useradd --uid 10001 --gid 10001 --home-dir /home/openvault --create-home --shell /usr/sbin/nologin openvault \
    && mkdir -p /var/lib/openvault \
    && chown openvault:openvault /var/lib/openvault

COPY --from=build --chown=openvault:openvault /opt/openvault/.venv /opt/openvault/.venv

# Vault files (keys.db, admin_token, master.key) are created here at runtime.
# The directory is empty in the image. Mount it. Do not bake a copy.
ENV OPENVAULT_HOME=/var/lib/openvault \
    OPENVAULT_API_PORT=5000 \
    OPENVAULT_PORT=5000 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH=/opt/openvault/.venv/bin:/usr/local/bin:/usr/bin:/bin

VOLUME ["/var/lib/openvault"]

USER openvault
WORKDIR /home/openvault

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["/opt/openvault/.venv/bin/python", "-c", "import os, urllib.request; port=os.environ.get('OPENVAULT_API_PORT') or '5000'; urllib.request.urlopen('http://127.0.0.1:%s/api/healthz' % port, timeout=4).read()"]

# Default host is the private bind. Do not pass 0.0.0.0 or set OPENVAULT_ALLOW_PUBLIC_BIND.
CMD ["/opt/openvault/.venv/bin/openmw", "console", "--host", "127.0.0.1", "--no-open-browser"]
