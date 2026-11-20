# Образ API ReportGen для Render (Docker, безкоштовний план). Chromium із пакетів Debian — для генерації PDF
# (шлях /usr/bin/chromium використовується за замовчуванням у src/pdf.js); шрифти DejaVu і Liberation — для кирилиці.
# Секрети в образ не потрапляють: їх задають змінними середовища на Render (див. render.yaml і README).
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

# Запуск без прав root. Render передає порт у змінній PORT (src/index.js її читає).
USER node
EXPOSE 4000
CMD ["node","src/index.js"]
