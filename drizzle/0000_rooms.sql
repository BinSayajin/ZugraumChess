CREATE TABLE rooms (
  id TEXT PRIMARY KEY NOT NULL,
  host_hash TEXT NOT NULL,
  invite_hash TEXT NOT NULL,
  guest_hash TEXT,
  moves TEXT NOT NULL DEFAULT '[]',
  outcome TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
