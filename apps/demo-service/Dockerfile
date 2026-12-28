FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY --chown=node:node package.json ./
COPY --chown=node:node dist ./dist

USER node

EXPOSE 3000

CMD ["node", "dist/server.js"]
