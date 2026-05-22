FROM node:18-alpine

# Installeer de vereiste tools die better-sqlite3 eist
RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package.json ./

# Schone installatie van de database en dependencies
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

# NIEUW: Vertel Docker om het start-commando uit package.json te gebruiken
CMD ["npm", "start"]
