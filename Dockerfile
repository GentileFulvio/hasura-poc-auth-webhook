# Auth-hook image. No npm install: the hook uses only Node built-ins, and
# Node 24 runs TypeScript directly via native type stripping.
FROM node:24-alpine
WORKDIR /app

# package.json is copied only so Node sees "type": "module".
COPY package.json ./
COPY src/hook.ts src/index.ts ./src/

ENV PORT=8090
EXPOSE 8090
CMD ["node", "src/index.ts"]
