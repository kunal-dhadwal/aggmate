# aggmate and aggmate-studio: user guide

## Goal and scope

MongoDB aggregations get long, a misspelled field silently returns nothing, and a badly ordered pipeline becomes slow
as data grows. These two packages were made to fix that:

| Package | What it is for | Where it runs |
| --- | --- | --- |
| **aggmate** | Write short, type-checked queries; joins are found and pipelines optimized for you | In your app's code |
| **aggmate-studio** | See the schema as a diagram, and try and measure queries | In your browser, connected to your app |

aggmate works without the studio. The studio needs a database defined with aggmate.

**In scope:** aggregations, joins, reports, everyday reads and writes, indexes for joins, schema documentation.

**Not in scope:** Mongoose hooks, virtuals and plugins. If you need those, keep Mongoose and use aggmate only for
aggregations. The studio is a tool for developers, not an admin panel: it cannot change data.

## 1. Install

Build both packages once in this folder:

```sh
npm install
npm run build
npm pack
cd studio
npm install
npm run build
npm pack
```

Then, in your own app (replace `path/to` with the location of this folder):

```sh
npm install path/to/aggmate-0.1.0.tgz path/to/studio/aggmate-studio-0.1.0.tgz mongodb
```

You need MongoDB 5.0 or newer. The current `mongodb` driver needs Node 20.19 or newer; on older Node install `mongodb@6`,
but not for production, because it has an [unfixed security advisory](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c).

## 2. Describe your tables

```ts
// db.ts
import { defineDb, t, table } from "aggmate";

export const db = defineDb({
  users: table({ name: t.string(), email: t.string().unique(), city: t.string() }, { timestamps: true }),
  products: table({ title: t.string(), price: t.number() }),
  orders: table({
    userId: t.ref("users"),                       // t.ref() is what makes joins automatic
    status: t.enum("pending", "paid", "cancelled").default("pending"),
    items: t.array(t.object({ productId: t.ref("products"), qty: t.number(), price: t.number() })),
    total: t.number(),
    createdAt: t.date().default(() => new Date()),
  }),
  receipts: table({ orderId: t.ref("orders"), no: t.string(), amount: t.number() }),
});

await db.connect("mongodb://localhost:27017", { dbName: "shop" });
await db.createIndexes();                         // creates an index for every t.ref()
```

`_id` is added for you. Already using Mongoose? Replace `connect` with `db.use(mongoose.connection.db)` and install
exactly the `mongodb` version that Mongoose uses (`npm ls mongodb` shows it); with another version TypeScript rejects the call.

## 3. Write queries with aggmate

A query starts with `db.<table>.agg()`, and `await ... .run()` returns the data. The editor suggests every table, field
and method. The examples below leave out `await` and `.run()`, which the studio's playground does not need.

### Filter, sort and choose fields

Use it for lists and search screens. `when` adds a filter only if the value is set.

```ts
const city = "Pune";
db.users.agg()
  .when(city, (q, c) => q.match({ city: c }))
  .match({ name: { like: "a" } })
  .sort("-createdAt")                             // "-" means newest or largest first
  .skipLimit({ skip: 0, limit: 10 })
  .pick("name", "email")
```

Operators: `eq ne gt gte lt lte between in nin like startsWith exists`, plus `or` and `and`.

### Join tables

Use it when one screen needs data from several tables. No `localField` or `foreignField` is needed.

```ts
// One by one: an order with its user and receipts
db.orders.agg().join("users", { as: "user" }).join("receipts").limit(10)
```

```ts
// Nested: users, their 3 largest paid orders, and the receipts of each order
db.users.agg()
  .join("orders", (o) => o.match({ status: "paid" }).sort("-total").limit(3).join("receipts"))
  .limit(10)
  .pick("name", "orders.total", "orders.receipts.no")
```

### Group and report

Use it for dashboards: totals, averages, sales per month.

```ts
db.orders.agg()
  .group("createdAt:month", (g) => ({ orders: g.count(), sales: g.sum("total"), paid: g.count({ status: "paid" }) }))
  .sort("createdAt")
```

```ts
// Best-selling products: a list becomes rows, is grouped, then joined
db.orders.agg()
  .unwind("items")
  .group("items.productId", (g) => ({ sold: g.sum("items.qty") }))
  .sort("-sold")
  .limit(5)
  .join("products")
```

### Several results at once

Use it when a page needs a list and its numbers together; it is one trip to the database.

```ts
db.orders.agg().facet({
  byStatus: (q) => q.countBy("status"),
  ranges: (q) => q.bucket("total", [0, 5000, 10000, 50000]),
  newest: (q) => q.sort("-createdAt").limit(3),
})
```

### Calculate

`set` adds calculated fields. `window` compares rows: ranks, running totals, moving averages.

```ts
db.orders.agg()
  .set((e) => ({ withTax: e.round(e.multiply("total", 1.18), 2) }))
  .window({ by: "userId", sort: "createdAt" }, (w) => ({ spentSoFar: w.sum("total", "running") }))
  .limit(10)
```

### Pages and cache

```ts
db.orders.agg().sort("-createdAt", "_id").paginate({ page: 1, limit: 10 })   // data and totals
```

```ts
db.orders.agg().countBy("status").cache(30)       // kept in this process's memory for 30 seconds
```

### More features

| Use it when you need | Method |
| --- | --- |
| Equal-sized ranges | `bucketAuto("total", 5)` |
| Two tables in one list | `union("oldOrders")` |
| A join without `t.ref()` | `joinOn("old", { local: "code", foreign: "code" })` |
| Categories inside categories | `ancestors()`, `descendants()` |
| Missing days in a chart | `densify(...)`, `fill(...)` |
| Text search, nearby places | `search("red shoes")`, `near("location", [lng, lat])` |
| Random records | `sample(5)` |
| A report stored in a table | `saveTo("report", { mode: "upsert" })`; mode `replaceAll` deletes what was there |
| Any other MongoDB stage | `raw({ $sortByCount: "$city" })`; fields are not checked after it |
| To see the pipeline, or what is slow | `toPipeline()`, `explain()` |

The [README](README.md) lists all options.

### Read and write

```ts
const user = await db.users.insert({ name: "Asha", email: "asha@example.com", city: "Pune" });
await db.users.findById(user._id);
await db.users.updateById(user._id, { set: { city: "Delhi" } });
await db.users.deleteById(user._id);
```

Inserts are checked against the schema, and defaults and timestamps are filled in. There are also `insertMany`,
`findOne`, `updateMany` and `deleteMany`.

### What is optimized for you

Filters, sorts and limits run before joins where possible, joins read only the fields you use, and unused joins are
removed. With 5,000 users, 25,000 orders and 25,000 receipts, counting users through a nested join took 3 ms instead of
2333 ms. Simple queries gain little, because MongoDB already optimizes those itself.

## 4. Use aggmate-studio

Add it to an Express app and open `http://localhost:3000/studio/`:

```ts
import express from "express";
import { studioHandler } from "aggmate-studio";
import { db } from "./db.js";

const app = express();
app.use("/studio", studioHandler(db));
app.listen(3000, "127.0.0.1");
```

Without Express, `await studio(db, { port: 4000 })` starts it on its own.

| Page | Use it to | What you see |
| --- | --- | --- |
| **Database** | Explain the schema to a new team member, or find a missing index | Diagram of connections, fields and rules, primary keys, why each index exists, possible joins |
| **Playground** | Build a query before putting it in your code, or find out why it is slow | Suggestions, data, time, what was optimized, features used and not used, recommendations |

In the playground, write a query and press **Ctrl+Enter**. **Pipeline** shows what you wrote next to what was sent, and
**Measure the difference** times both.

Whoever can open the studio can read all data in these tables. In production it does not start without a check of
your own, for example `studioHandler(db, { authorize: (req) => isAdmin(req) })`.

## 5. Try it now

With MongoDB running on this computer, in the `sample-app` folder:

```sh
npm install
npm run seed
npm start
```

`npm run seed` resets the example database `aggmate_sample` and touches no other. Open `http://localhost:3000/studio/`
and paste any query from section 3 up to "Pages and cache".

## Good to know

- **Input from users:** write `match({ email: { eq: input } })`. Without `eq`, someone could send an operator instead of
  a value.
- **Cache:** changes made by another program show up only after the time runs out.
- **Newer MongoDB:** `densify` needs 5.1, `fill` needs 5.3, and medians need 7.0.
- **Version 0.1.0:** the automated tests pass (93 for aggmate, 8 for the studio), but neither package has been proven in
  production yet.
