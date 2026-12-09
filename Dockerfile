FROM node:22-alpine
WORKDIR /app

# better-sqlite3 needs these to build its native binding on Alpine
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm install

COPY . .

ENV NODE_ENV=production
EXPOSE 3000

CMD ["npm", "start"]
