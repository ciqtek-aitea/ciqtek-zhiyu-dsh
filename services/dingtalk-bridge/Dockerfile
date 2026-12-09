FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev
COPY src ./src

ENV NODE_ENV=production
ENV DINGTALK_BRIDGE_HEALTH_HOST=0.0.0.0
ENV DINGTALK_BRIDGE_HEALTH_PORT=18791

EXPOSE 18791
CMD ["node", "--no-warnings", "src/server.mjs"]
