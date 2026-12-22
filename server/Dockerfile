FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src/application.ts src/contracts.ts src/http.ts src/main.ts src/mcp.ts src/staging.ts src/chatgpt.ts src/hosted.ts src/owner.ts ./src/
COPY src/access/index.ts src/access/resource.ts src/access/authorization.ts src/access/signin.ts src/access/links.ts src/access/grants.ts src/access/review-page.ts ./src/access/
COPY src/domain/index.ts ./src/domain/
COPY src/policy/index.ts src/policy/captures.ts src/policy/drafts.ts src/policy/reports.ts src/policy/quota.ts ./src/policy/
COPY src/store/index.ts ./src/store/
USER node
STOPSIGNAL SIGTERM
ENTRYPOINT []
CMD ["node", "src/main.ts"]
