FROM node:24-alpine
WORKDIR /app
COPY dist/tag.mjs gateway.example.json ./
ENV TAG_CONFIG=/config/gateway.json TAG_LOG_DIR=/data
VOLUME ["/config", "/data"]
EXPOSE 8787
CMD ["node", "tag.mjs", "serve"]
