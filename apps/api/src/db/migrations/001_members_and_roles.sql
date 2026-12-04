-- profiles.id is the stable UUID referenced by all personal media tables.
-- Identity is the verified issuer + subject; email is intentionally not persisted.
CREATE TABLE profiles (
  id UUID PRIMARY KEY,
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  subject TEXT NOT NULL CHECK (length(subject) > 0),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (issuer, subject)
);

-- A durable one-shot marker and row lock serialize concurrent host bootstraps.
-- Keep this row when deleting profiles; deletion never reopens promotion.
CREATE TABLE bootstrap_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
  completed_at TIMESTAMPTZ
);
INSERT INTO bootstrap_state (singleton) VALUES (TRUE);
