# Wishtunnel token bot — build context is the repo root.
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY apps/bot/bot.mjs ./

USER node
CMD ["node", "bot.mjs"]
