-- Run once on capella-orders before deploying the four-week pause Worker.
CREATE TABLE subscription_pauses_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT,stripe_subscription_id TEXT NOT NULL,customer_email TEXT,weeks INTEGER NOT NULL CHECK (weeks IN (0,1,2,3,4)),resumes_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
INSERT INTO subscription_pauses_v2 (id,stripe_subscription_id,customer_email,weeks,resumes_at,created_at) SELECT id,stripe_subscription_id,customer_email,weeks,resumes_at,created_at FROM subscription_pauses;
DROP TABLE subscription_pauses;
ALTER TABLE subscription_pauses_v2 RENAME TO subscription_pauses;
