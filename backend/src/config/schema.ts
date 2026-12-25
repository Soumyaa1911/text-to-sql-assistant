export const DATABASE_SCHEMA = `
You are working with a MySQL database named olist_db.

The database contains three tables:

1. customers
- customer_id TEXT
- customer_unique_id TEXT
- customer_zip_code_prefix TEXT
- customer_city TEXT
- customer_state TEXT

2. orders
- order_id TEXT
- customer_id TEXT
- order_status TEXT
- order_purchase_timestamp TEXT
- order_approved_at TEXT
- order_delivered_carrier_date TEXT
- order_estimated_delivery_date TEXT

3. order_items
- order_id TEXT
- order_item_id INT
- product_id TEXT
- seller_id TEXT
- shipping_limit_date TEXT
- price DOUBLE
- freight_value DOUBLE

Table relationships:

- customers.customer_id = orders.customer_id
- orders.order_id = order_items.order_id

Use these exact table and column names when generating SQL.
`;