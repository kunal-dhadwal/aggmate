import { ObjectId } from "mongodb";
import { type Shape, castShape } from "../../../src/field.js";
import { demoTables } from "./schema.js";

type Doc = Record<string, any>;

const FIRST = ["Asha", "Ravi", "Meera", "Kabir", "Neha", "Arjun", "Diya", "Vikram", "Sara", "Imran"];
const LAST = ["Sharma", "Patel", "Khan", "Iyer", "Das", "Singh", "Nair", "Gupta"];
const CITIES = ["Delhi", "Mumbai", "Pune", "Jaipur", "Bengaluru"];
const TREE: Record<string, Record<string, string[]>> = {
  Electronics: { Audio: ["Headphones", "Speaker"], Computers: ["Keyboard", "Mouse", "Charger"] },
  Home: { Kitchen: ["Kettle", "Pan", "Knife Set", "Mug"], Books: ["Novel", "Cookbook", "Atlas"] },
  Outdoor: { Sports: ["Cricket Bat", "Football", "Yoga Mat"] },
};

/** The same made-up shop on every visit: 200 users, 2000 orders. */
export function demoData(): Record<string, Doc[]> {
  let state = 42;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const one = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
  let serial = 0;
  const id = () => new ObjectId(`65920080a1b2c3${(++serial).toString(16).padStart(10, "0")}`);
  const day = () => new Date(Date.UTC(2026, int(0, 11), int(1, 28), int(0, 23), int(0, 59)));
  const make = (table: keyof typeof demoTables, rows: Doc[]): Doc[] =>
    rows.map((row) => castShape(demoTables[table].shape as unknown as Shape, { _id: id(), ...row }));

  const users = make("users", Array.from({ length: 200 }, (_, i) => {
    const first = one(FIRST);
    const createdAt = day();
    return {
      name: `${first} ${one(LAST)}`, email: `${first.toLowerCase()}${i + 1}@example.com`, role: i % 25 ? "customer" : "admin",
      address: { city: one(CITIES), ...(i % 3 ? { pincode: String(int(110001, 560099)) } : {}) }, createdAt, updatedAt: createdAt,
    };
  }));
  const top = make("categories", Object.keys(TREE).map((title) => ({ title })));
  const sub = make("categories", top.flatMap((c) => Object.keys(TREE[c.title]!).map((title) => ({ title, parentId: c._id }))));
  const titles = Object.assign({}, ...Object.values(TREE)) as Record<string, string[]>;
  const products = make("products", sub.flatMap((c) =>
    titles[c.title]!.map((title) => ({ title, price: int(2, 60) * 50, stock: int(0, 80), categoryId: c._id }))));
  const orders = make("orders", Array.from({ length: 2000 }, () => {
    const items = [...new Set(Array.from({ length: int(1, 3) }, () => one(products)))]
      .map((p) => ({ productId: p._id, qty: int(1, 4), price: p.price }));
    return {
      userId: one(users)._id, status: one(["paid", "paid", "paid", "pending", "cancelled"]), items,
      total: items.reduce((sum, i) => sum + i.qty * i.price, 0), createdAt: day(),
    };
  }));
  const receipts = make("receipts", orders.filter((o) => o.status === "paid")
    .map((o, i) => ({ orderId: o._id, no: `R-${1001 + i}`, amount: o.total })));
  const reviews = make("reviews", Array.from({ length: 300 }, () => {
    const stars = int(1, 5);
    return { productId: one(products)._id, userId: one(users)._id, stars, text: ["Bad", "Poor", "Okay", "Good", "Great"][stars - 1]! };
  }));
  return { users, categories: [...top, ...sub], products, orders, receipts, reviews };
}
