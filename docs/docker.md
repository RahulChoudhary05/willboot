# willboot in Docker

A laptop's `node_modules` can't tell you whether a Linux image will work, because native files differ per system. So run
willboot inside the build, on the files that will really be used:

```dockerfile
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
RUN npx --yes willboot@0.1.0 server.js
CMD ["node", "server.js"]
```

The build stops if the app can't load. With several stages, put the willboot line in the **last** stage, after the
`COPY --from=...` lines. Files that were forgotten in such a copy are one of the things it finds.

Put `node_modules` in `.dockerignore`. Otherwise `COPY . .` replaces the fresh Linux install with the one from your
laptop.

`--target linux-x64-musl` on a laptop checks the JavaScript imports for that system. If `node_modules` was installed for
another system, willboot says that it did not check the native files.
