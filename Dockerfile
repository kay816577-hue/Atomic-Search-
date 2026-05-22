# 1. Forceer Node.js 18 in plaats van versie 20 of 24
FROM node:18-alpine

# 2. Installeer de vereiste tools die better-sqlite3 eist voor Node 18
RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package.json ./

# 3. Voer de schone installatie uit
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

CMD ["node", "main.js"]
