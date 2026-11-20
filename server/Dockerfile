# Chromium з Debian для PDF (шлях /usr/bin/chromium — типовий у src/pdf.js); DejaVu і Liberation — для кирилиці.
# Секрети задаються змінними середовища на Render і в образ не потрапляють.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-dejavu-core fonts-liberation ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY sql ./sql

# Render передає порт у змінній PORT.
USER node
EXPOSE 4000
CMD ["node","src/index.js"]
