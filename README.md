# aggmate

MongoDB models with short aggregations. You describe your tables once; field names, joins, operators and
result types are then suggested by the editor, and the pipeline is optimized before it is sent.

```ts
const rows = await db.users.agg()
  .match({ role: "customer", age: { gte: 18 } })
  .join("orders", (o) => o.match({ status: "paid" }).join("receipts"))   // nested join
  .sort("-createdAt")
  .skipLimit({ skip: 0, limit: 10 })
  .pick("name", "orders.total", "orders.receipts.no")                    // only these fields
  .run();
// rows: { name: string; orders: { total: number; receipts: { no: string }[] }[] }[]
```

**[Try the live demo](https://kunal-dhadwal.github.io/aggmate/)**: no sign-up and no database, it runs in your browser.

![The playground: a query, its result, and what was optimized](docs/playground.png)

## What is in this repository

| Folder | What it is |
| --- | --- |
| [`src/`](src) | **aggmate**, the library: short queries, automatic joins, optimized pipelines |
| [`studio/`](studio) | **aggmate-studio**, a web page that draws the schema and runs queries |
| [`sample-app/`](sample-app) | A small Express app that uses both with a real MongoDB |

Start with the [user guide](GUIDE.md): the goal, every main feature with an example, and how to use both packages.

The studio draws the schema and explains every index:

![The database page: collections and how they connect](docs/database.png)

While you type, it suggests only what is possible with your schema:

![Suggestions for tables that can be joined](docs/suggestions.png)

## Run it on your computer

The demo needs only Node 20 or newer, no database. It uses made-up data and runs entirely in the browser.

```sh
npm install
npm run build
cd studio
npm install
npm run dev
```

To see it with a real MongoDB, follow the [sample app](sample-app).

## Setup in your own project

Build the package here with `npm install`, `npm run build` and `npm pack`, then install the file in your project:

```sh
npm install path/to/aggmate-0.1.0.tgz mongodb
```

Needs MongoDB server 5.0+ and the `mongodb` driver 6, 7 or 8.

> Prefer driver 7.9 or newer (needs Node 20.19+). Driver 6 has a published advisory without a fix in the 6.x line
> ([GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c), about `mongodb+srv://` validation).

> Known server problem: on MongoDB 8.3.16, `rank()` and `denseRank()` give equal values different ranks when a later
> `.sort()` adds a tie-breaker (window sort `-total`, then `.sort("-total", "code")`). Plain pipelines do the same, and
> 7.0.24 is correct. On 8.3, sort by the window's own keys only.

```ts
import { defineDb, t, table } from "aggmate";

export const db = defineDb({
  users: table(
    { name: t.string(), email: t.string().unique(), age: t.number().optional() },
    { timestamps: true },                       // createdAt, updatedAt
  ),
  orders: table({
    userId: t.ref("users"),                     // <- joins are found from refs
    status: t.enum("pending", "paid").default("pending"),
    total: t.number(),
    items: t.array(t.object({ productId: t.ref("products"), qty: t.number() })),
  }),
  products: table({ title: t.string(), price: t.number() }),
  receipts: table({ orderId: t.ref("orders"), no: t.string() }),
});

await db.connect("mongodb://localhost:27017", { dbName: "shop" });
await db.createIndexes();                       // once per deploy; indexes every ref
```

`_id` is added for you. Field types: `string number boolean date objectId enum array object ref any`, each with
`.optional() .nullable() .default(v) .unique() .index()`. Table options: `timestamps`, `collection` (real collection
name), `indexes` (e.g. `[{ fields: ["status", "-createdAt"] }]`).

Already on mongoose? `db.use(mongoose.connection.db)` shares its connection. Install exactly the
`mongodb` version that mongoose uses (`npm ls mongodb` shows it); with another version TypeScript rejects the call.

## Aggregation

| Short form | Meaning |
| --- | --- |
| `.match({ total: { gte: 100 } })` | filter |
| `.when(search, (q, s) => q.match({ name: { like: s } }))` | only when `search` is set |
| `.join("orders")` | related documents, in either direction of the ref |
| `.sort("-createdAt", "name")` | `-` is descending |
| `.skip(n)` `.limit(n)` `.skipLimit({ skip, limit })` | |
| `.pick("name", "orders.total")` / `.omit("email")` | choose fields; `_id` only if picked |
| `.unwind("items", { index: "pos" })` | one row per list element |
| `.group("status", (g) => ({ sum: g.sum("total") }))` | also `avg min max count first last list unique` |
| `.group("createdAt:month", ..., { timezone: "Asia/Kolkata" })` | by `year month week day hour`; UTC by default |
| `.group(["status", "userId"], ...)` / `.group(null, ...)` | several keys / one total |
| `.set((e) => ({ profit: e.subtract("price", "cost") }))` | computed fields |
| `.bucket("total", [0, 100, 500], build, { other: "more" })` / `.bucketAuto("total", 5)` | ranges |
| `.countBy("city")` | values with counts, most frequent first |
| `.facet({ a: (q) => ..., b: (q) => ... })` | several results from one query |
| `.union("oldOrders", (o) => ...)` | append another table |
| `.joinOn("legacy", { local: "code", foreign: "code" })` | join without a `t.ref()` |
| `.ancestors()` / `.descendants()` | trees, along a `t.ref()` to the same table; unordered, each with its `depth` |
| `.window({ by: "userId", sort: "createdAt" }, (w) => ({ soFar: w.sum("total", "running") }))` | ranks, running totals, moving averages |
| `.densify("day", { step: 1, unit: "day" })` / `.fill({ fields: { sales: { value: 0 } } })` | fill gaps (MongoDB 5.1 / 5.3+) |
| `.replaceRoot("address")` / `.sample(5)` | embedded object as document / random documents |
| `.search("red shoes")` | text search in `t.string().text()` fields, adds `score` |
| `.near("location", [lng, lat], { maxMeters: 5000 })` | nearest first for `t.point()`, adds `distance` |
| `.raw({ $bucketAuto: ... })` | any Mongo stage |

Finish with `.run()`, `.first()`, `.count()`, `.paginate({ page, limit })` (data and totals), `.stream()`,
`.toPipeline()` (just look at it), `.explain()` or `.saveTo("report", { mode: "replaceAll" })`, which stores the result in
another table (`upsert` updates it instead).

**In a group:** `count sum avg min max first last list unique stdDev top`, and `median percentile` (MongoDB 7+).
`count`, `sum` and `avg` take a filter, `g.count({ status: "paid" })`; `sum` and `avg` also a calculation,
`g.sum((e) => e.multiply("price", "qty"))`.

**Calculations (`e`):** `add subtract multiply divide mod round abs largest smallest concat upper lower trim substring
startOf dateText dateAdd dateDiff if switch ifNull size sumOf filter field value raw`. A string is a field name; write
fixed text as `e.value("text")`.

**Only through `.raw()`:** `$redact`, Atlas `$search` and `$vectorSearch`, and rarely used operators. Fields are not
checked after `.raw()`; `e.raw`, `g.raw` and `w.raw` do the same for a single value.

**Filter operators:** `eq ne gt gte lt lte between in nin exists like startsWith regex size all elemMatch not`, plus
`or`, `and`, `nor` with a list of filters. `{ status: ["a", "b"] }` means "one of". Strings are converted to ObjectId,
Date or number where the schema says so.

### Joins

```ts
// One by one: several tables on the same level
db.orders.agg().join("users", { as: "user" }).join("receipts").join("products");

// Nested: each callback can filter, sort, limit, pick and join again
db.users.agg().join("orders", (o) => o.sort("-total").limit(3).join("receipts"));
```

A ref to the other table gives one document or `null`; the opposite direction gives a list. Options: `as` (field name),
`one: true` (first match only), `required: true` (drop rows without a match), `via` (when two tables are linked more
than once; the editor lists the choices).

## Reading and writing

```ts
await db.users.insert({ name: "Asha", email: "a@x.io" });     // validated, defaults filled in
await db.users.find({ age: { gt: 18 } }).sort("name").run();
await db.users.findById(id);
await db.users.updateById(id, { set: { name: "A" }, inc: { age: 1 } });  // also unset, push, pull
await db.users.deleteOne({ email: "a@x.io" });
```

Also `insertMany findOne updateOne updateMany deleteById deleteMany count describe`. Writes accept `{ session }`.

## Speed

- **Indexes.** `db.createIndexes()` covers every ref. This matters most for joins.
- **Reordering.** Filters run before joins; sort and limit run before joins when they do not need the joined data.
- **Less data.** Joins read only the fields that a later `pick` or `group` needs, and joins nobody reads are removed.
- **Cheap totals.** `.count()` and `.paginate()` skip joins that cannot change the count.
- **`.explain()`** lists used indexes and warns about full scans.
- **`.cache(30)`** keeps a result in memory for 30 seconds.
- **`defineDb(tables, { slowMs: 200 })`** logs slow queries.

Measured with 5,000 users, 25,000 orders and 25,000 receipts on MongoDB 7.0:

| Query | Pipeline as written | aggmate |
| --- | --- | --- |
| join 20 users with orders: without / with ref index | 206 ms | 6 ms |
| order -> user, sort, limit 20 | 1814 ms | 20 ms |
| unused join | 441 ms | 19 ms |
| count with nested join | 2333 ms | 3 ms |
| user -> orders, sort, limit 20 | 6 ms | 5 ms |
| 3 tables nested, filter, limit 20 | 15 ms | 15 ms |

The last two show that MongoDB already does some of this by itself.

## Good to know

- **Untrusted input:** `match({ email: req.body.email })` would accept an object such as `{ "gt": "" }`. Write
  `match({ email: { eq: req.body.email } })`; `eq` only accepts a value of the field's type.
- **Cache:** writes through this library invalidate it. Writes by other processes, or by `db.x.collection` directly,
  are seen only after the time runs out.
- **Paging:** when sorting by a non-unique field add `_id`, e.g. `.sort("-createdAt", "_id")`, so rows do not repeat.

## Development

`npm test`, `npm run typecheck`, `npm run example`, `npm run build`. The first test run downloads a MongoDB binary.

## License

[MIT](LICENSE)
