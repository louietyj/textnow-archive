-- The journal is the source of truth: append-only, never updated or deleted.
-- Everything else is a projection of it (src/project.ts) and can be rebuilt by replaying it.
CREATE TABLE journal (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  kind        TEXT NOT NULL,            -- notif | har | ccpa | retract
  import_id   TEXT,                     -- groups the parts of one import; NULL for notif
  part        INTEGER,
  payload     TEXT NOT NULL,            -- JSON, as received
  sha256      TEXT NOT NULL UNIQUE      -- re-sending the same entry is a no-op
);

-- One row per real message, however many sources saw it.
CREATE TABLE messages (
  id            TEXT PRIMARY KEY,       -- TextNow's message id when known, else m_<hash>
  tn_id         TEXT UNIQUE,
  contact       TEXT NOT NULL,          -- E.164, short code, email, or name:<title> until resolved
  contact_name  TEXT,
  direction     INTEGER,                -- 1 in, 2 out, NULL unknown
  sent_at       TEXT NOT NULL,          -- ISO 8601 UTC
  body          TEXT NOT NULL,
  message_type  INTEGER,
  deleted       INTEGER NOT NULL DEFAULT 0,
  authoritative INTEGER NOT NULL DEFAULT 0, -- 1 once a HAR or data package has seen it
  exact_key     TEXT                    -- contact|sent_at|body, to match rows that carry no id
);
CREATE INDEX messages_contact_time ON messages (contact, sent_at);
CREATE INDEX messages_exact_key ON messages (exact_key);

-- Every journal entry that saw a message: provenance survives dedupe.
CREATE TABLE sightings (
  message_id  TEXT NOT NULL,
  journal_seq INTEGER NOT NULL,
  source      TEXT NOT NULL,            -- notif | har | ccpa
  import_id   TEXT,
  PRIMARY KEY (message_id, journal_seq)
);
CREATE INDEX sightings_seq ON sightings (journal_seq);

-- What an import proves complete: no message in [from_at, to_at] is missing for the scope.
CREATE TABLE coverage (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope       TEXT NOT NULL,            -- '*' for every conversation, else a contact
  from_at     TEXT,                     -- NULL: from the start of the conversation
  to_at       TEXT NOT NULL,
  journal_seq INTEGER NOT NULL,
  import_id   TEXT NOT NULL,
  basis       TEXT NOT NULL
);
CREATE INDEX coverage_scope ON coverage (scope);

CREATE TABLE conversations (
  contact      TEXT PRIMARY KEY,
  name         TEXT,
  last_at      TEXT,
  last_body    TEXT
);
CREATE INDEX conversations_name ON conversations (name);

CREATE TABLE retracted (
  import_id   TEXT PRIMARY KEY,
  journal_seq INTEGER NOT NULL
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  body, contact_name, contact, content='messages', content_rowid='rowid'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, body, contact_name, contact)
  VALUES (new.rowid, new.body, new.contact_name, new.contact);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body, contact_name, contact)
  VALUES ('delete', old.rowid, old.body, old.contact_name, old.contact);
END;
CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body, contact_name, contact)
  VALUES ('delete', old.rowid, old.body, old.contact_name, old.contact);
  INSERT INTO messages_fts (rowid, body, contact_name, contact)
  VALUES (new.rowid, new.body, new.contact_name, new.contact);
END;
