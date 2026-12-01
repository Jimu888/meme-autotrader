FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV DASHBOARD_HOST=0.0.0.0 DASHBOARD_PORT=8787 DATA_DIR=/app/data ENV_FILE=/app/data/.env
EXPOSE 8787
VOLUME ["/app/data"]
CMD ["node", "dashboard/server.mjs"]
