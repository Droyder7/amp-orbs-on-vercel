FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux coreutils && rm -rf /var/lib/apt/lists/*
ENV AMP_SKIP_UPDATE_CHECK=1
WORKDIR /app
COPY vercel.json ./vercel.json
COPY provider/package.json provider/package-lock.json ./provider/
WORKDIR /app/provider
RUN npm ci --omit=dev --include=optional --ignore-scripts && node ./node_modules/@ampcode/cli/install.cjs && ./node_modules/.bin/amp --version
COPY provider/dispatch.mjs ./dispatch.mjs
COPY provider/redu ./redu
COPY provider/northflank ./northflank
RUN chmod 755 northflank/start northflank/dispatch && sh -n northflank/start && sh -n northflank/dispatch && node --test redu/test/pilot.test.mjs northflank/test.mjs
USER node
CMD ["/app/provider/northflank/start"]
