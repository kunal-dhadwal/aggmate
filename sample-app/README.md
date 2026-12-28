# aggmate sample app

An Express API that uses `aggmate` with the MongoDB on this computer.

Build the two packages first (once, from the main folder):

```sh
npm install
npm run build
npm pack
cd studio
npm install
npm run build
npm pack
```

Then here:

```sh
npm install
npm run seed     # creates demo data in the "aggmate_sample" database (and resets it when run again)
npm start        # then open http://localhost:3000
```

`/studio/` shows the schema and a query playground. The start page links to every example; the "pipeline" link next to each one shows the generated aggregation.
Tables are in `src/db.ts`, queries in `src/server.ts`. `MONGO_URI` and `PORT` can be set as environment variables.

After changing the library, run `npm run build && npm pack` in the parent folder and then
`npm install ../aggmate-0.1.0.tgz` here.
