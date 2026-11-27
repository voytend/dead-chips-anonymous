# Minimal image for Dead Chips Anonymous
FROM node:18-alpine

WORKDIR /app

# native better-sqlite3 build deps (alpine)
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server ./server
COPY public ./public

# persistent sqlite
ENV POKER_DATA_DIR=/data
VOLUME /data
ENV PORT=3000
EXPOSE 3000

USER node
CMD ["node", "server/index.js"]
