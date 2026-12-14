-- Phone at checkout + subscriber pause log. Applied to D1 capella-orders on 2026-12-14.
ALTER TABLE orders ADD COLUMN customer_phone TEXT;
CREATE TABLE IF NOT EXISTS subscription_pauses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stripe_subscription_id TEXT NOT NULL,
  customer_email TEXT,
  weeks INTEGER NOT NULL CHECK (weeks IN (0,1,2)), -- 0 = resumed early
  resumes_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
