FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 FAUCET_DATA_DIR=/var/lib/faucet
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs ./
COPY public/ ./public/
RUN mkdir -p /var/lib/faucet
EXPOSE 8080
CMD ["node", "server.mjs"]
