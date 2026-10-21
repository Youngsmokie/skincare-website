/**
 * VIVISKINCARE — Order Processing System
 * Java-based order management with inventory tracking and analytics.
 */

import java.util.*;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.stream.Collectors;

public class OrderProcessor {

    // ── Enums ──

    public enum OrderStatus {
        PENDING("pending"),
        CONFIRMED("confirmed"),
        SHIPPED("shipped"),
        DELIVERED("delivered"),
        CANCELLED("cancelled");

        private final String value;

        OrderStatus(String value) {
            this.value = value;
        }

        public String value() {
            return value;
        }

        public static OrderStatus fromValue(String v) {
            for (OrderStatus s : values()) {
                if (s.value.equals(v)) return s;
            }
            return PENDING;
        }
    }

    public enum ProductCategory {
        CLEANSER("cleanser"),
        SERUM("serum"),
        MOISTURIZER("moisturizer"),
        SET("set");

        private final String value;

        ProductCategory(String value) {
            this.value = value;
        }
    }

    // ── Models ──

    public static class Product {
        public final String id;
        public final String name;
        public final String sku;
        public final double price;
        public int stock;
        public final String category;

        public Product(String id, String name, String sku, double price, int stock, String category) {
            this.id = id;
            this.name = name;
            this.sku = sku;
            this.price = price;
            this.stock = stock;
            this.category = category;
        }
    }

    public static class OrderItem {
        public final String productId;
        public final String name;
        public final double price;
        public final int qty;

        public OrderItem(String productId, String name, double price, int qty) {
            this.productId = productId;
            this.name = name;
            this.price = price;
            this.qty = qty;
        }

        public double subtotal() {
            return price * qty;
        }
    }

    public static class Order {
        public final String id;
        public final String trackingNumber;
        public final List<OrderItem> items;
        public final double total;
        public OrderStatus status;
        public final String customerName;
        public final String email;
        public final LocalDateTime date;

        public Order(String id, String trackingNumber, List<OrderItem> items, double total, String customerName, String email) {
            this.id = id;
            this.trackingNumber = trackingNumber;
            this.items = items;
            this.total = total;
            this.status = OrderStatus.CONFIRMED;
            this.customerName = customerName;
            this.email = email;
            this.date = LocalDateTime.now();
        }
    }

    // ── Order Processor ──

    private final Map<String, Product> inventory = new LinkedHashMap<>();
    private final List<Order> orders = new ArrayList<>();
    private int nextOrderNumber = 1;
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");

    public void addProduct(Product p) {
        inventory.put(p.id, p);
    }

    public synchronized Order createOrder(String customerName, String email, List<OrderItem> requested) {
        List<OrderItem> accepted = new ArrayList<>();
        for (OrderItem it : requested) {
            Product p = inventory.get(it.productId);
            if (p != null) {
                int taken = Math.min(p.stock, it.qty);
                if (taken > 0) {
                    p.stock -= taken;
                    accepted.add(new OrderItem(it.productId, p.name, p.price, taken));
                }
            }
        }
        if (accepted.isEmpty()) {
            throw new IllegalStateException("No items available for this order");
        }
        double total = accepted.stream().mapToDouble(OrderItem::subtotal).sum();
        String id = "ORD-" + String.format("%06d", nextOrderNumber++);
        String tracking = generateTrackingNumber();
        Order order = new Order(id, tracking, accepted, total, customerName, email);
        orders.add(order);
        return order;
    }

    public static String generateTrackingNumber() {
        final String CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        Random r = new Random();
        StringBuilder sb = new StringBuilder("VIVI-");
        for (int i = 0; i < 4; i++) sb.append(CHARS.charAt(r.nextInt(CHARS.length())));
        sb.append('-');
        for (int i = 0; i < 4; i++) sb.append(CHARS.charAt(r.nextInt(CHARS.length())));
        return sb.toString();
    }

    public Optional<Order> findById(String idOrTracking) {
        String q = idOrTracking.toUpperCase();
        return orders.stream()
                .filter(o -> o.id.toUpperCase().equals(q) || o.trackingNumber.toUpperCase().equals(q))
                .findFirst();
    }

    public List<Order> ordersFor(String email) {
        return orders.stream()
                .filter(o -> o.email.equalsIgnoreCase(email))
                .collect(Collectors.toList());
    }

    public boolean updateStatus(String id, OrderStatus status) {
        Optional<Order> o = findById(id);
        o.ifPresent(order -> order.status = status);
        return o.isPresent();
    }

    // ── Analytics ──

    public double revenue() {
        return orders.stream().mapToDouble(o -> o.total).sum();
    }

    public long orderCount() {
        return orders.size();
    }

    public List<Product> lowStock(int threshold) {
        return inventory.values().stream()
                .filter(p -> p.stock <= threshold)
                .collect(Collectors.toList());
    }

    public Map<String, Long> categoryBreakdown() {
        return orders.stream()
                .flatMap(o -> o.items.stream())
                .collect(Collectors.groupingBy(i -> i.productId, Collectors.counting()));
    }

    // ── Demo entry point ──

    public static void main(String[] args) {
        OrderProcessor proc = new OrderProcessor();
        proc.addProduct(new Product("p1", "Gentle Renewal Cleanser", "VIVI-CLN-001", 34, 150, ProductCategory.CLEANSER.value));
        proc.addProduct(new Product("p2", "Radiance Vitamin C Serum", "VIVI-SRM-001", 58, 85, ProductCategory.SERUM.value));

        Order order = proc.createOrder(
                "Jerry D.",
                "jerry@example.com",
                Arrays.asList(new OrderItem("p1", "Gentle Renewal Cleanser", 34, 2))
        );

        System.out.println("Order created: " + order.id + " / " + order.trackingNumber + " / $" + order.total);
        System.out.println("Revenue: $" + proc.revenue());
        System.out.println("Orders: " + proc.orderCount());
        proc.updateStatus(order.id, OrderStatus.SHIPPED);
        System.out.println("Status now: " + order.status.value());
    }
}
