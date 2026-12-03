FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Cloud Run injects PORT; server.js reads process.env.PORT
CMD ["node", "server.js"]
