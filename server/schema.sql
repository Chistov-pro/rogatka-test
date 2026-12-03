CREATE TABLE orders (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    phone text NOT NULL,
    customer_name text,
    product text NOT NULL,
    size_mm integer NOT NULL CHECK (size_mm IN (95, 105)),
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    consent_version text NOT NULL,
    phone_key text NOT NULL,
    duplicate_key text NOT NULL,
    mail_state text NOT NULL DEFAULT 'pending' CHECK (mail_state IN ('pending', 'sent', 'review')),
    telegram_state text NOT NULL DEFAULT 'pending' CHECK (telegram_state IN ('pending', 'sent', 'review'))
);
CREATE INDEX orders_duplicate_lookup ON orders (duplicate_key, created_at DESC);
CREATE INDEX orders_phone_lookup ON orders (phone_key, created_at DESC);
CREATE INDEX orders_created_lookup ON orders (created_at);
