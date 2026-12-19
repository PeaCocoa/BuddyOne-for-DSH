# The bridge as a standalone gateway (cloud sandbox / plain server).
#
#   docker build -t dsh-workbuddy-bridge-go .
#   docker run -d --name wb-bridge -p 37321:37321 -v wb-state:/state \
#     -e WORKBUDDY_BRIDGE_GO_HOME=/state dsh-workbuddy-bridge-go serve
#   docker exec wb-bridge node bin/wb-bridge.mjs login
#
# The endpoint binds 127.0.0.1 inside the container; publish it through a
# reverse proxy on the host, not directly.

FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY lib ./lib
COPY bin ./bin
COPY cordis.patch.yml README.md ./

ENV WORKBUDDY_BRIDGE_GO_HOME=/state
ENV NODE_ENV=production

RUN mkdir -p /state && chown -R node:node /state /app
USER node
VOLUME ["/state"]
EXPOSE 37321

CMD ["node", "bin/wb-bridge.mjs", "serve"]
