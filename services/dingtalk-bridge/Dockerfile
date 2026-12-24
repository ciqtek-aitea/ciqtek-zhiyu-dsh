# Build from repository root so shared relay-gateway modules resolve cleanly:
#   docker build -f services/dingtalk-bridge/Dockerfile .
# Note: services/relay-gateway remains 100% standalone when mounted alone at /app.
FROM node:24-alpine

WORKDIR /app/services/dingtalk-bridge
COPY services/relay-gateway/src/dingtalk-api.mjs /app/services/relay-gateway/src/dingtalk-api.mjs
COPY services/relay-gateway/src/dingtalk-envelope.mjs /app/services/relay-gateway/src/dingtalk-envelope.mjs
COPY services/dingtalk-bridge/package.json services/dingtalk-bridge/package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev
COPY services/dingtalk-bridge/src ./src

ENV NODE_ENV=production
ENV DINGTALK_BRIDGE_HEALTH_HOST=0.0.0.0
ENV DINGTALK_BRIDGE_HEALTH_PORT=18791

EXPOSE 18791
CMD ["node", "--no-warnings", "src/server.mjs"]
