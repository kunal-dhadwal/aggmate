// Fills the "aggmate_sample" database with demo data. Running it again starts from scratch.
import { connect, db } from "./db.js";

// Small repeatable random generator: every run creates the same names, prices and orders.
let state = 42;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let x = Math.imul(state ^ (state >>> 15), 1 | state);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
const one = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;

const FIRST = ["Asha", "Ravi", "Meera", "Kabir", "Neha", "Arjun", "Diya", "Vikram", "Sara", "Imran"];
const LAST = ["Sharma", "Patel", "Khan", "Iyer", "Das", "Singh", "Nair", "Gupta"];
const CITIES = ["Delhi", "Mumbai", "Pune", "Jaipur", "Bengaluru"];
const PRODUCTS: Record<string, string[]> = {
  Electronics: ["Headphones", "Keyboard", "Mouse", "Charger", "Speaker"],
  Books: ["Novel", "Cookbook", "Atlas", "Dictionary"],
  Kitchen: ["Kettle", "Pan", "Knife Set", "Mug"],
  Sports: ["Cricket Bat", "Football", "Yoga Mat"],
};

await connect();
try {
  await Promise.all([
    db.users.deleteMany({}), db.categories.deleteMany({}), db.products.deleteMany({}),
    db.orders.deleteMany({}), db.receipts.deleteMany({}), db.reviews.deleteMany({}),
  ]);
  await db.createIndexes();

  const users = await db.users.insertMany(
    Array.from({ length: 200 }, (_, i) => {
      const first = one(FIRST);
      return { name: `${first} ${one(LAST)}`, email: `${first.toLowerCase()}${i + 1}@example.com`, city: one(CITIES) };
    }),
  );
  const categories = await db.categories.insertMany(Object.keys(PRODUCTS).map((title) => ({ title })));
  const products = await db.products.insertMany(
    categories.flatMap((c) => PRODUCTS[c.title]!.map((title) => ({ title, price: int(2, 60) * 50, categoryId: c._id }))),
  );
  const orders = await db.orders.insertMany(
    Array.from({ length: 2000 }, () => {
      const chosen = new Set(Array.from({ length: int(1, 3) }, () => one(products)));
      const items = [...chosen].map((p) => ({ productId: p._id, qty: int(1, 4), price: p.price }));
      return {
        userId: one(users)._id,
        status: one(["paid", "paid", "paid", "pending", "cancelled"] as const),
        items,
        total: items.reduce((sum, i) => sum + i.qty * i.price, 0),
        createdAt: new Date(Date.UTC(2026, int(0, 11), int(1, 28), int(0, 23))),
      };
    }),
  );
  const receipts = await db.receipts.insertMany(
    orders.filter((o) => o.status === "paid").map((o, i) => ({ orderId: o._id, no: `R-${1001 + i}`, amount: o.total })),
  );
  const reviews = await db.reviews.insertMany(
    Array.from({ length: 300 }, () => {
      const stars = int(1, 5);
      return { productId: one(products)._id, userId: one(users)._id, stars, text: ["Bad", "Poor", "Okay", "Good", "Great"][stars - 1]! };
    }),
  );
  console.log("Database aggmate_sample is ready:", {
    users: users.length, categories: categories.length, products: products.length,
    orders: orders.length, receipts: receipts.length, reviews: reviews.length,
  });
} finally {
  await db.close();
}
