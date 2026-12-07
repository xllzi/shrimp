FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash git python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/shrimp
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src/app/tools/handlers.ts src/app/tools/registry.ts ./src/app/tools/
COPY src/eval/checkout.ts src/eval/worker.ts ./src/eval/
RUN install -d -o node -g node /workspace
USER node
WORKDIR /workspace
