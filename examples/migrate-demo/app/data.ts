// The demo app's data model and seed. Synthetic data only.
//
//   users/{u0000..}          profile, visits counter, lastSeen, nested prefs map
//   products/{p000..}        category, price, tags array, dims map, a GeoPoint for some
//   accounts/{a000..}        balance; transfers move money between two accounts in a transaction
//   counters/{c00..}         plain increments; the load generator counts every acknowledged one
//   orders/{id}              user (string + reference), items array of maps, total, status history
//   orders/{id}/events/{id}  subcollection: created / status change events
//   settings/app             one config document: map, bytes, timestamp, null

import type { Firestore } from "firebase-admin/firestore";
import { FieldValue, GeoPoint, Timestamp } from "firebase-admin/firestore";

export const USERS = 500;
export const PRODUCTS = 300;
export const ACCOUNTS = 1000;
export const COUNTERS = 20;
export const SEED_ORDERS = 400;
export const START_BALANCE = 1000;
export const TOTAL_BALANCE = ACCOUNTS * START_BALANCE;
export const CATEGORIES = ["books", "games", "garden", "kitchen", "music", "office", "sports", "toys"];

/** Every collection id, as the backfill and verify need them (subcollections included). `ops` holds the
 *  operator's sentinel document, written straight to Firestore to measure the live copy. */
export const COLLECTION_IDS = ["users", "products", "accounts", "counters", "orders", "events", "settings", "ops"];
/** Root collections in the order their reads are switched to Postgres (least critical first). */
export const READ_SWITCH_ORDER = ["settings", "products", "counters", "users", "accounts", "orders"];

export const userId = (i: number) => `u${String(i).padStart(4, "0")}`;
export const productId = (i: number) => `p${String(i).padStart(3, "0")}`;
export const accountId = (i: number) => `a${String(i).padStart(3, "0")}`;
export const counterId = (i: number) => `c${String(i).padStart(2, "0")}`;

/** Deterministic pseudo-random numbers, so every run seeds the same data. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export async function seed(db: Firestore): Promise<number> {
  const r = rng(42);
  const writer = db.bulkWriter();
  let n = 0;
  const base = Timestamp.fromDate(new Date("2025-06-01T00:00:00Z"));
  for (let i = 0; i < USERS; i++) {
    writer.set(db.doc(`users/${userId(i)}`), {
      name: `User ${i}`,
      email: `user${i}@example.com`,
      visits: 0,
      createdAt: new Timestamp(base.seconds + i * 3600, 0),
      lastSeen: null,
      prefs: { lang: i % 3 === 0 ? "de" : "en", newsletter: i % 2 === 0, theme: { dark: i % 5 === 0 } },
    });
    n++;
  }
  for (let i = 0; i < PRODUCTS; i++) {
    const p: Record<string, unknown> = {
      name: `Product ${i}`,
      category: CATEGORIES[i % CATEGORIES.length],
      price: Math.round(r() * 10000) / 100,
      stock: Math.floor(r() * 500),
      tags: ["new", "sale", "eco", "gift"].filter(() => r() < 0.4),
      dims: { w: Math.round(r() * 100), h: Math.round(r() * 100), unit: "cm" },
    };
    if (i % 10 === 0) p.warehouse = new GeoPoint(48 + r(), 11 + r());
    writer.set(db.doc(`products/${productId(i)}`), p);
    n++;
  }
  for (let i = 0; i < ACCOUNTS; i++) {
    writer.set(db.doc(`accounts/${accountId(i)}`), { owner: userId(i), balance: START_BALANCE, transfers: 0 });
    n++;
  }
  for (let i = 0; i < COUNTERS; i++) {
    writer.set(db.doc(`counters/${counterId(i)}`), { value: 0 });
    n++;
  }
  for (let i = 0; i < SEED_ORDERS; i++) {
    const u = userId(Math.floor(r() * USERS));
    const items = [{ sku: productId(Math.floor(r() * PRODUCTS)), qty: 1 + Math.floor(r() * 3) }];
    const id = `seed${String(i).padStart(4, "0")}`;
    const at = new Timestamp(base.seconds + 86400 + i * 600, 0);
    writer.set(db.doc(`orders/${id}`), {
      user: u,
      userRef: db.doc(`users/${u}`),
      items,
      total: items[0].qty * 10,
      status: "delivered",
      history: ["new", "shipped", "delivered"],
      createdAt: at,
    });
    writer.set(db.doc(`orders/${id}/events/e1`), { type: "created", at });
    writer.set(db.doc(`orders/${id}/events/e2`), { type: "delivered", at: new Timestamp(at.seconds + 7200, 0) });
    n += 3;
  }
  writer.set(db.doc("settings/app"), {
    theme: "light",
    features: { checkout: true, reviews: false, limits: { maxCart: 20 } },
    banner: null,
    icon: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    updatedAt: FieldValue.serverTimestamp(),
  });
  n++;
  await writer.close();
  return n;
}
