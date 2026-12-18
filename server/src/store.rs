//! The SQLite file. Schema, file name and statements are those of the original Bun server, so the
//! two can take turns on the same `sync.db` (the schema is frozen: add, don't change).

use crate::json::{Change, push_str};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PAGE: i64 = 1000;
const FUTURE: i64 = 5_000; // a fast clock must not win forever

pub const SCHEMA: &str = "PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS rec(space TEXT, id TEXT, t INTEGER, seq INTEGER, data TEXT, PRIMARY KEY(space,id));
CREATE INDEX IF NOT EXISTS rec_seq ON rec(space,seq);
CREATE TABLE IF NOT EXISTS space(id TEXT PRIMARY KEY, seq INTEGER NOT NULL);";

pub struct Store {
    db: Connection,
    max_spaces: i64,
    max_rows: i64,
}

pub type Result<T> = rusqlite::Result<T>;

/// An integer column. Both servers only ever write integers, but read leniently what SQLite may hand back.
fn int(v: Value) -> Result<i64> {
    match v {
        Value::Integer(i) => Ok(i),
        Value::Real(f) if f.trunc() == f && f.is_finite() => Ok(f as i64),
        Value::Null => Ok(0),
        _ => Err(rusqlite::Error::InvalidColumnType(0, "integer".into(), rusqlite::types::Type::Text)),
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl Store {
    pub fn open(path: &str, max_spaces: i64, max_rows: i64) -> Result<Store> {
        let db = Connection::open(path)?;
        db.execute_batch(SCHEMA)?;
        Ok(Store { db, max_spaces, max_rows })
    }

    /// The space's sequence number, or `None` if the server does not know the space.
    pub fn seq(&self, space: &str) -> Result<Option<i64>> {
        self.db
            .prepare_cached("SELECT seq FROM space WHERE id=?")?
            .query_row([space], |r| r.get::<_, Value>(0))
            .optional()?
            .map(int)
            .transpose()
    }

    /// Creates the space unless the server is full. Checking the limit and creating are one transaction.
    pub fn create(&mut self, space: &str) -> Result<bool> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let has = tx.prepare_cached("SELECT 1 FROM space WHERE id=?")?.exists([space])?;
        if !has {
            let n: i64 = tx.prepare_cached("SELECT count(*) n FROM space")?.query_row([], |r| r.get(0))?;
            if n >= self.max_spaces {
                return Ok(false);
            }
            tx.prepare_cached("INSERT OR IGNORE INTO space VALUES(?,0)")?.execute([space])?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// Stores the changes that are newer than what the space has (last write wins), as one transaction.
    /// Returns whether anything changed, and how many new records were refused because the space is full (MAX_ROWS).
    pub fn write(&mut self, space: &str, changes: &[Change]) -> Result<(bool, i64)> {
        let max_rows = self.max_rows;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (changed, full) = {
            let mut seq = int(tx.prepare_cached("SELECT seq FROM space WHERE id=?")?.query_row([space], |r| r.get(0))?)?;
            let mut total: i64 = tx.prepare_cached("SELECT count(*) n FROM rec WHERE space=?")?.query_row([space], |r| r.get(0))?;
            let (start, cap) = (seq, now_ms() + FUTURE);
            let mut full = 0;
            let mut has = tx.prepare_cached("SELECT t FROM rec WHERE space=? AND id=?")?;
            let mut put = tx.prepare_cached(
                "INSERT INTO rec VALUES(?,?,?,?,?) ON CONFLICT(space,id) DO UPDATE SET t=excluded.t,seq=excluded.seq,data=excluded.data",
            )?;
            for c in changes {
                let old = has.query_row(params![space, c.id], |r| r.get::<_, Value>(0)).optional()?.map(int).transpose()?;
                let t = c.t.min(cap);
                match old {
                    Some(old) if old >= t => continue,
                    None if total >= max_rows => {
                        full += 1;
                        continue;
                    }
                    _ => {}
                }
                if old.is_none() {
                    total += 1;
                }
                seq += 1;
                put.execute(params![space, c.id, t, seq, c.data])?;
            }
            if seq != start {
                tx.prepare_cached("UPDATE space SET seq=? WHERE id=?")?.execute(params![seq, space])?;
            }
            (seq != start, full)
        };
        tx.commit()?;
        Ok((changed, full))
    }

    /// The response to a sync request: up to one page of records after `since`, as JSON.
    /// `full`: new records of this request the space had no room for (reported only when there were some).
    pub fn page(&self, space: &str, since: i64, full: i64) -> Result<String> {
        let mut out = String::from("{\"changes\":[");
        let mut last = None;
        let mut q = self.db.prepare_cached("SELECT id,t,seq,data FROM rec WHERE space=? AND seq>? ORDER BY seq LIMIT ?")?;
        let mut rows = q.query(params![space, since, PAGE])?;
        while let Some(r) = rows.next()? {
            let (id, t, seq, data): (String, Value, Value, String) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
            let (t, seq) = (int(t)?, int(seq)?);
            if last.is_some() {
                out.push(',');
            }
            out.push_str("{\"id\":");
            push_str(&mut out, &id);
            out.push_str(&format!(",\"t\":{t},\"seq\":{seq},\"data\":"));
            push_str(&mut out, &data);
            out.push('}');
            last = Some(seq);
        }
        let seq = self.seq(space)?.unwrap_or(0);
        let last = last.unwrap_or(since.min(seq));
        out.push_str(&format!("],\"seq\":{last},\"more\":{}", last < seq));
        if full > 0 {
            out.push_str(&format!(",\"full\":{full}"));
        }
        out.push('}');
        Ok(out)
    }
}
