FROM oven/bun:1.4.5-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY tsconfig.json ./
COPY spec/openapi.yaml ./spec/
COPY drizzle ./drizzle
COPY src ./src
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
