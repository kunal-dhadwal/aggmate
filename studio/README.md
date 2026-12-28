# aggmate-studio

A page for your [aggmate](../README.md) database, made from its schema:

- **Database**: a diagram of how collections connect, every field with its rules, the primary key, each index and why
  it exists (or that it is missing), and which joins are possible.
- **Playground**: write a query with the same suggestions as in VS Code, run it, and see the data, the time, what
  aggmate optimized, which features the query uses, which others there are, and what would make it faster.

aggmate itself needs no change; the studio only reads the `db` you already have.

## Use it with your database

Build both packages in the repository:

```sh
npm install
npm run build
npm pack
cd studio
npm install
npm run build
npm pack
```

Then install both `.tgz` files in your app, and add it to Express:

```ts
import { studioHandler } from "aggmate-studio";

app.use("/studio", studioHandler(db));          // open /studio/
```

Without Express, `await studio(db, { port: 4000 })` starts it on its own.

## Who can open it

Everyone who can open the page can read all collections of the schema. So:

- `studio(db)` listens on this computer only.
- `studioHandler(db)` is as reachable as the app you add it to. Pass `authorize` if others can reach that app; with
  `NODE_ENV=production` it does not start without it:

```ts
studioHandler(db, { authorize: (req) => isAdmin(req) });
```

Queries can only read. Your code runs in the browser and just the finished pipeline is sent; the server refuses stages
that write, server-side JavaScript and collections outside the schema. Results stop at 500 documents and 10 seconds
(`maxDocs`, `maxTimeMS`).

## The demo without a server

`npm run build:demo` writes `dist-demo/`, a static site with example data. It has no MongoDB: queries run in the
browser with [mingo](https://github.com/kofrasa/mingo), so its times say nothing about MongoDB, and a few features
that need the real server are marked as unavailable. `.github/workflows/demo.yml` publishes it to GitHub Pages.

## Development

```sh
npm run dev         # the demo, with reload
npm test            # needs the parent package built once
npm run typecheck
```
