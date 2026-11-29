CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE profile_categories (
  profile_id TEXT NOT NULL,
  category_id TEXT NOT NULL
);
