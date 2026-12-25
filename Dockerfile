FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run build:prod && npm prune --omit=dev
EXPOSE 3000
CMD ["npm", "run", "start:prod"]
