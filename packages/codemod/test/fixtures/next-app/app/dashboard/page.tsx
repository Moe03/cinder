"use client";
import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import { onUser, watchOpenOrders, type Order } from "../../lib/orders";

export default function Dashboard() {
  const [user, setUser] = useState<User | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  useEffect(() => onUser(setUser), []);
  useEffect(() => (user ? watchOpenOrders(user.uid, setOrders) : undefined), [user]);
  return (
    <ul>
      {orders.map((o) => (
        <li key={o.id}>
          {o.id}: {o.total}
        </li>
      ))}
    </ul>
  );
}
