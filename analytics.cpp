/**
 * VIVISKINCARE — Performance Analytics Engine
 * High-performance C++ utility for real-time analytics, metrics computation,
 * and data aggregation for the VIVISKINCARE platform.
 */

#include <iostream>
#include <string>
#include <vector>
#include <map>
#include <unordered_map>
#include <algorithm>
#include <numeric>
#include <cmath>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <functional>
#include <memory>
#include <cassert>

namespace vivikincare {

// ── Core metrics types ──

struct Product {
    std::string id;
    std::string name;
    double price = 0.0;
    long stock = 0;
    std::string category;
};

struct OrderItem {
    std::string product_id;
    std::string name;
    double price = 0.0;
    long qty = 1;

    double subtotal() const { return price * qty; }
};

struct Order {
    std::string id;
    std::string tracking_number;
    std::vector<OrderItem> items;
    double total = 0.0;
    std::string status;
    std::string customer_name;
    std::string email;
    std::chrono::system_clock::time_point created_at = std::chrono::system_clock::now();
};

// ── Analytics engine ──

class AnalyticsEngine {
public:
    void add_order(const Order& order) {
        orders_.push_back(order);
    }

    double total_revenue() const {
        return std::accumulate(orders_.begin(), orders_.end(), 0.0,
                               [](double acc, const Order& o) { return acc + o.total; });
    }

    size_t order_count() const {
        return orders_.size();
    }

    double average_order_value() const {
        return orders_.empty() ? 0.0 : total_revenue() / static_cast<double>(orders_.size());
    }

    // Top N products by quantity sold.
    std::vector<std::pair<std::string, long>> top_products(size_t n) const {
        std::unordered_map<std::string, long> qty;
        for (const auto& o : orders_) {
            for (const auto& it : o.items) {
                qty[it.product_id] += it.qty;
            }
        }
        std::vector<std::pair<std::string, long>> ranked(qty.begin(), qty.end());
        std::sort(ranked.begin(), ranked.end(),
                  [](const auto& a, const auto& b) { return a.second > b.second; });
        if (ranked.size() > n) ranked.resize(n);
        return ranked;
    }

    // Revenue grouped by category.
    std::map<std::string, double> revenue_by_category(
        const std::unordered_map<std::string, Product>& catalog) const {
        std::map<std::string, double> out;
        for (const auto& o : orders_) {
            for (const auto& it : o.items) {
                auto found = catalog.find(it.product_id);
                std::string cat = (found != catalog.end()) ? found->second.category : "unknown";
                out[cat] += it.subtotal();
            }
        }
        return out;
    }

    // Moving average of revenue over a fixed window of orders.
    std::vector<double> revenue_moving_average(size_t window) const {
        std::vector<double> result;
        if (window == 0 || orders_.empty()) return result;
        std::vector<double> totals;
        totals.reserve(orders_.size());
        for (const auto& o : orders_) totals.push_back(o.total);

        double running = std::accumulate(totals.begin(),
                                         totals.begin() + std::min(window, totals.size()), 0.0);
        result.push_back(running / static_cast<double>(std::min(window, totals.size())));
        for (size_t i = window; i < totals.size(); ++i) {
            running += totals[i] - totals[i - window];
            result.push_back(running / static_cast<double>(window));
        }
        return result;
    }

    std::string summarize(const std::unordered_map<std::string, Product>& catalog) const {
        std::ostringstream out;
        out << "=== VIVISKINCARE Analytics ===\n";
        out << "Orders:          " << order_count() << "\n";
        out << "Total revenue:   $" << std::fixed << std::setprecision(2) << total_revenue() << "\n";
        out << "Avg order value: $" << std::fixed << std::setprecision(2) << average_order_value() << "\n";
        for (const auto& [cat, rev] : revenue_by_category(catalog)) {
            out << "  " << cat << ": $" << std::fixed << std::setprecision(2) << rev << "\n";
        }
        return out.str();
    }

private:
    std::vector<Order> orders_;
};

} // namespace vivikincare

// ── Demo ──

int main() {
    using namespace vivikincare;

    std::unordered_map<std::string, Product> catalog = {
        {"p1", {"p1", "Gentle Renewal Cleanser", 34.0, 150, "cleanser"}},
        {"p2", {"p2", "Radiance Vitamin C Serum", 58.0, 85, "serum"}},
        {"p3", {"p3", "Deep Hydration Moisturizer", 46.0, 120, "moisturizer"}},
    };

    AnalyticsEngine engine;

    Order o1;
    o1.id = "ORD-000001";
    o1.tracking_number = "VIVI-AB12-CD34";
    o1.items = {{"p1", "Gentle Renewal Cleanser", 34.0, 2}, {"p2", "Radiance Vitamin C Serum", 58.0, 1}};
    o1.total = std::accumulate(o1.items.begin(), o1.items.end(), 0.0,
                               [](double a, const OrderItem& it) { return a + it.subtotal(); });
    o1.status = "confirmed";
    o1.customer_name = "Jerry D.";
    o1.email = "jerry@example.com";
    engine.add_order(o1);

    Order o2;
    o2.id = "ORD-000002";
    o2.tracking_number = "VIVI-EF56-GH78";
    o2.items = {{"p3", "Deep Hydration Moisturizer", 46.0, 1}};
    o2.total = 46.0;
    o2.status = "confirmed";
    o2.customer_name = "Sarah M.";
    o2.email = "sarah@example.com";
    engine.add_order(o2);

    std::cout << engine.summarize(catalog);
    std::cout << "\nTop products:\n";
    for (const auto& [id, qty] : engine.top_products(3)) {
        std::cout << "  " << id << ": " << qty << " sold\n";
    }
    return 0;
}
