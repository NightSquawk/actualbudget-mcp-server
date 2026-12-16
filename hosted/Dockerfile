FROM node:24
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY hosted ./hosted
RUN node hosted/prepare-sdk.mjs
USER node
CMD ["node","hosted/server.mjs"]
