FROM node:20-alpine

WORKDIR /app

COPY package.json pnpm-lock.yaml* ./
RUN corepack enable && pnpm install

COPY . .
RUN pnpm build

ENV NODE_ENV=production
EXPOSE 8787

CMD ["pnpm", "start"]
