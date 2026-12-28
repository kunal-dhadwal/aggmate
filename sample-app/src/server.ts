import { QueryError, ValidationError } from "aggmate";
import { studioHandler } from "aggmate-studio";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { connect, db } from "./db.js";

const app = express();
// Schema docs and a query playground, for this computer only (the server listens on 127.0.0.1).
app.use("/studio", studioHandler(db));
app.use(express.json());
app.set("json spaces", 2);

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
const pageOf = (req: Request) => ({
  page: Number(text(req.query.page) ?? 1),
  limit: Math.min(Number(text(req.query.limit) ?? 10), 100),
});

/** Sends the result; with ?pipeline=1 sends the generated Mongo pipeline instead. */
async function send(req: Request, res: Response, query: { toPipeline(): unknown; run(): Promise<unknown> }) {
  res.json(req.query.pipeline ? query.toPipeline() : await query.run());
}

app.get("/", async (_req, res) => {
  const user = await db.users.agg().join("orders", { required: true }).pick("_id").first();
  const order = await db.orders.find({ status: "paid" }).pick("_id").first();
  if (!user || !order) return void res.send("No data yet. Run: npm run seed");
  const links: [string, string][] = [
    ["/users?search=asha&city=Delhi&page=1&limit=5", "Filter + pagination"],
    [`/users/${user._id}/orders`, "Nested join: user → orders → receipts"],
    [`/orders/${order._id}`, "All 6 tables: order → user, receipt, products → category, reviews → user"],
    ["/reports/monthly", "Sales per month"],
    ["/reports/top-customers", "Group, then join"],
    ["/reports/best-sellers", "Unwind, group, join"],
    ["/reports/dashboard", "Facet: buckets, counts and newest orders in one query"],
    ["/reports/growth", "Window: running total and change from the previous month"],
  ];
  const rows = links.map(([url, what]) => {
    const pipeline = `${url}${url.includes("?") ? "&" : "?"}pipeline=1`;
    return `<li>${what}<br><a href="${url}">${url}</a> · <a href="${pipeline}">pipeline</a></li>`;
  });
  res.send(`<!doctype html><meta charset="utf-8"><title>aggmate sample</title>
<style>body{font:16px/1.6 system-ui;max-width:760px;margin:40px auto;padding:0 16px}li{margin:14px 0}</style>
<h1>aggmate sample</h1><p><a href="/studio/">Open the studio</a>: schema, indexes and a query playground</p><ul>${rows.join("")}</ul>`);
});

// Filter + pagination
app.get("/users", async (req, res) => {
  const query = db.users.agg()
    .when(text(req.query.search), (q, s) => q.match({ name: { like: s } }))
    .when(text(req.query.city), (q, city) => q.match({ city }))
    .sort("name", "_id")
    .pick("_id", "name", "email", "city");
  res.json(req.query.pipeline ? query.toPipeline() : await query.paginate(pageOf(req)));
});

// Nested join: user -> orders -> receipts
app.get("/users/:id/orders", (req, res) =>
  send(req, res, db.users.agg()
    .match({ _id: req.params.id })
    .join("orders", (o) => o.sort("-createdAt").limit(5).join("receipts", { one: true, as: "receipt" }))
    .pick("name", "orders.total", "orders.status", "orders.createdAt", "orders.receipt.no")));

// All six tables in one query, some side by side and some nested
app.get("/orders/:id", (req, res) =>
  send(req, res, db.orders.agg()
    .match({ _id: req.params.id })
    .join("users", { as: "customer" })
    .join("receipts", { one: true, as: "receipt" })
    .join("products", (p) => p
      .join("categories", { as: "category" })
      .join("reviews", (r) => r.sort("-stars").limit(2).join("users", { as: "by" })))
    .pick(
      "status", "total", "items.qty", "customer.name", "customer.city", "receipt.no",
      "products.title", "products.price", "products.category.title",
      "products.reviews.stars", "products.reviews.text", "products.reviews.by.name",
    )));

app.get("/reports/monthly", (req, res) =>
  send(req, res, db.orders.agg()
    .match({ status: "paid" })
    .group("createdAt:month", (g) => ({ sales: g.sum("total"), orders: g.count(), average: g.avg("total") }))
    .sort("createdAt")
    .cache(30)));

app.get("/reports/top-customers", (req, res) =>
  send(req, res, db.orders.agg()
    .match({ status: "paid" })
    .group("userId", (g) => ({ spent: g.sum("total"), orders: g.count() }))
    .sort("-spent")
    .limit(10)
    .join("users", { as: "user" })
    .pick("spent", "orders", "user.name", "user.city")));

app.get("/reports/best-sellers", (req, res) =>
  send(req, res, db.orders.agg()
    .match({ status: "paid" })
    .unwind("items")
    .group("items.productId", (g) => ({ sold: g.sum("items.qty") }))
    .sort("-sold")
    .limit(5)
    .join("products", { as: "product", one: true })
    .pick("sold", "product.title", "product.price")));

app.get("/reports/dashboard", (req, res) =>
  send(req, res, db.orders.agg().facet({
    byStatus: (q) => q.countBy("status"),
    bySize: (q) => q.bucket("total", [0, 2000, 5000, 10000], (g) => ({ orders: g.count(), paid: g.count({ status: "paid" }) }), { other: "10000+" }),
    newest: (q) => q.sort("-createdAt").limit(3).join("users", { as: "user" }).pick("total", "createdAt", "user.name"),
  })));

app.get("/reports/growth", (req, res) =>
  send(req, res, db.orders.agg()
    .match({ status: "paid" })
    .group("createdAt:month", (g) => ({ sales: g.sum("total") }), { timezone: "Asia/Kolkata" })
    .window({ sort: "createdAt" }, (w) => ({ soFar: w.sum("sales", "running"), previous: w.shift("sales", -1) }))
    .set((e) => ({ growthPercent: e.round(e.multiply(e.divide(e.subtract("sales", "previous"), "previous"), 100), 1) }))
    .sort("createdAt")));

// Create an order: { "userId": "...", "items": [{ "productId": "...", "qty": 2 }] }
app.post("/orders", async (req, res) => {
  const { userId, items } = req.body ?? {};
  const user = await db.users.findById(userId ?? null);
  if (!user) return void res.status(400).json({ error: "Unknown userId" });
  if (!Array.isArray(items) || !items.length) return void res.status(400).json({ error: "items must be a non-empty list" });
  const lines = await Promise.all(
    items.map(async (item) => {
      const product = await db.products.findById(item?.productId ?? null);
      if (!product) throw new QueryError("Unknown productId");
      if (!Number.isInteger(item.qty) || item.qty < 1) throw new QueryError("qty must be a whole number above 0");
      return { productId: product._id, qty: item.qty as number, price: product.price };
    }),
  );
  const total = lines.reduce((sum, l) => sum + l.qty * l.price, 0);
  res.status(201).json(await db.orders.insert({ userId: user._id, items: lines, total }));
});

const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof ValidationError || err instanceof QueryError) return void res.status(400).json({ error: err.message });
  if (err.status >= 400 && err.status < 500) return void res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "Something went wrong" });
};
app.use(onError);

await connect();
const port = Number(process.env.PORT ?? 3000);
app.listen(port, "127.0.0.1", (error) => {
  if (error) throw error;
  console.log(`Open http://localhost:${port}`);
});
