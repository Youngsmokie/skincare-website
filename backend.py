"""
VIVISKINCARE — Backend API & Email Automation
Flask-based REST API for order management, inventory tracking, and email campaigns.
"""

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Optional
import json
import hashlib
import os


# ── Data Models ──

class OrderStatus(Enum):
    PENDING = "pending"
    CONFIRMED = "confirmed"
    SHIPPED = "shipped"
    DELIVERED = "delivered"
    CANCELLED = "cancelled"


class ProductCategory(Enum):
    CLEANSER = "cleanser"
    SERUM = "serum"
    MOISTURIZER = "moisturizer"
    SET = "set"


@dataclass
class Product:
    id: str
    name: str
    sku: str
    price: float
    stock: int
    category: str
    desc: str = ""
    ingredients: list = field(default_factory=list)
    tag: str = ""


@dataclass
class OrderItem:
    product_id: str
    name: str
    price: float
    qty: int


@dataclass
class DeliveryInfo:
    name: str
    email: str
    phone: str
    address: str
    city: str
    region: str
    country: str


@dataclass
class Order:
    id: str
    tracking_number: str
    items: list = field(default_factory=list)
    total: float = 0.0
    status: OrderStatus = OrderStatus.PENDING
    payment_method: str = "Cash on Delivery"
    payment_status: str = "paid"
    delivery: Optional[DeliveryInfo] = None
    date: str = field(default_factory=lambda: datetime.now().isoformat())


@dataclass
class Subscriber:
    email: str
    joined: str = field(default_factory=lambda: datetime.now().isoformat())


# ── In-memory store (demo mode) ──

class Store:
    def __init__(self):
        self.products: list[Product] = []
        self.orders: list[Order] = []
        self.subscribers: list[Subscriber] = []
        self._next_order_number = 1

    def next_order_id(self) -> str:
        oid = "ORD-" + str(self._next_order_number).zfill(6)
        self._next_order_number += 1
        return oid

    def generate_tracking_number(self) -> str:
        import random
        chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        return "VIVI-" + "".join(random.choices(chars, k=4)) + "-" + "".join(random.choices(chars, k=4))

    def seed_defaults(self):
        self.products = [
            Product("p1", "Gentle Renewal Cleanser", "VIVI-CLN-001", 34, 150, ProductCategory.CLEANSER.value,
                    "A pH-balanced gel cleanser with chamomile and green tea.", ["Chamomile", "Green Tea", "Aloe Vera"], "Best Seller"),
            Product("p2", "Radiance Vitamin C Serum", "VIVI-SRM-001", 58, 85, ProductCategory.SERUM.value,
                    "15% L-ascorbic acid with ferulic acid and vitamin E.", ["L-Ascorbic Acid", "Ferulic Acid", "Vitamin E"], "Popular"),
            Product("p3", "Deep Hydration Moisturizer", "VIVI-MST-001", 46, 120, ProductCategory.MOISTURIZER.value,
                    "Squalane, hyaluronic acid, and shea butter for 72-hour moisture.", ["Squalane", "Hyaluronic Acid", "Shea Butter"], "Best Seller"),
        ]


STORE = Store()
STORE.seed_defaults()


# ── Helpers ──

def hash_password(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def serialize_order(order: Order) -> dict:
    return {
        "id": order.id,
        "trackingNumber": order.tracking_number,
        "items": [{"id": i.product_id, "name": i.name, "price": i.price, "qty": i.qty} for i in order.items],
        "total": order.total,
        "status": order.status.value,
        "payment": {"method": order.payment_method},
        "paymentStatus": order.payment_status,
        "delivery": order.delivery and {
            "name": order.delivery.name, "email": order.delivery.email, "phone": order.delivery.phone,
            "address": order.delivery.address, "city": order.delivery.city,
            "region": order.delivery.region, "country": order.delivery.country,
        },
        "date": order.date,
    }


# ── Flask API ──

def run_app():
    """Run the Flask API.

    Note: this is a demonstration module. To launch the live storefront,
    serve index.html/admin.html from the project directory instead.
    """
    try:
        from flask import Flask, request, jsonify  # type: ignore
    except ImportError:
        print("Flask is not installed. This mock backend is for reference only.")
        print("The storefront now runs fully client-side with localStorage.")
        return

    app = Flask(__name__)

    @app.route("/api/orders", methods=["POST"])
    def create_order():
        payload = request.get_json(force=True, silent=True) or {}
        data = payload.get("order", payload)
        if not data.get("items"):
            return jsonify({"error": "Order must include items"}), 400
        items = [OrderItem(i.get("id", ""), i.get("name", ""), float(i.get("price", 0)), int(i.get("qty", 1))) for i in data["items"]]
        delivery = data.get("delivery") or {}
        order = Order(
            id=STORE.next_order_id(),
            tracking_number=STORE.generate_tracking_number(),
            items=items,
            total=round(sum(i.price * i.qty for i in items), 2),
            status=OrderStatus.CONFIRMED,
            payment_method=(data.get("payment") or {}).get("method", "Cash on Delivery"),
            delivery=DeliveryInfo(**{k: delivery.get(k, "") for k in ("name", "email", "phone", "address", "city", "region", "country")}),
        )
        STORE.orders.append(order)
        return jsonify({"order": serialize_order(order)}), 201

    @app.route("/api/orders/<order_id>", methods=["GET"])
    def get_order(order_id):
        for o in STORE.orders:
            if o.id.upper() == order_id.upper() or o.tracking_number.upper() == order_id.upper():
                return jsonify({"order": serialize_order(o)})
        return jsonify({"error": "Order not found"}), 404

    @app.route("/api/subscribe", methods=["POST"])
    def subscribe():
        email = (request.get_json(force=True, silent=True) or {}).get("email", "")
        if "@" not in email:
            return jsonify({"error": "Invalid email"}), 400
        if email not in [s.email for s in STORE.subscribers]:
            STORE.subscribers.append(Subscriber(email))
        return jsonify({"subscribers": len(STORE.subscribers)})

    @app.route("/api/orders", methods=["GET"])
    def list_orders():
        email = request.args.get("email", "").lower()
        orders = [o for o in STORE.orders if o.delivery and o.delivery.email.lower() == email]
        return jsonify({"orders": [serialize_order(o) for o in reversed(orders)]})

    print(" * Mock VIVISKINCARE API running on http://localhost:5000 (reference only)")
    app.run(host="0.0.0.0", port=5000)


if __name__ == "__main__":
    run_app()
