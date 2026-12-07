ARG SWEBENCH_IMAGE=node-base
FROM node:24-bookworm-slim AS node-base

FROM node-base AS worker
WORKDIR /opt/shrimp
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src/app/tools/handlers.ts src/app/tools/registry.ts ./src/app/tools/
COPY src/eval/checkout.ts src/eval/worker.ts ./src/eval/

FROM ${SWEBENCH_IMAGE} AS swebench
USER root
WORKDIR /opt/shrimp
COPY --from=worker /opt/shrimp/ ./
COPY --from=worker /usr/local/bin/node ./bin/node

# Point editable installs that refer to /testbed at the worker's checkout.
RUN if [ ! -d /testbed ] || [ ! -x /opt/miniconda3/envs/testbed/bin/python ]; then \
        echo 'Set SWEBENCH_IMAGE to a SWE-bench instance image with /testbed and a testbed Conda environment.' >&2; \
        exit 1; \
    fi \
    && useradd --create-home --user-group --shell /bin/bash shrimp \
    && install -d -o shrimp -g shrimp /workspace \
    && rm -rf /testbed \
    && ln -s /workspace /testbed
ENV HOME=/home/shrimp
ENV PATH="/opt/shrimp/bin:/opt/miniconda3/envs/testbed/bin:${PATH}"
USER shrimp
WORKDIR /workspace
# Older Git versions read safe.directory from the global config.
RUN git config --global --add safe.directory /tmp/shrimp-base.git \
    && node --version \
    && python --version

FROM node-base AS standalone
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash git python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=worker /opt/shrimp/ /opt/shrimp/
RUN install -d -o node -g node /workspace
USER node
WORKDIR /workspace
