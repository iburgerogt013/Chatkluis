# Kluis-doorgeefluik (Chatkluis + Notitiekluis), zonder afhankelijkheden.
FROM node:22-alpine
WORKDIR /srv
COPY app ./app
COPY server ./server
ENV PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["node", "server/server.js"]
