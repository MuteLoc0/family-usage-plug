use std::{
    collections::BTreeSet,
    fmt, fs, io,
    path::{Path, PathBuf},
};

use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{
    archive, cycle,
    pricing::{Pool, PricingConfig, Tokens},
};

const SCHEMA: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS server_config (
    key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, identity_source TEXT NOT NULL,
    last_device_id TEXT, last_client_kind TEXT, tier_name TEXT, first_seen_at_ms INTEGER NOT NULL,
    last_sync_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS weekly_cycles (
    cycle_id INTEGER PRIMARY KEY AUTOINCREMENT, pool_id TEXT NOT NULL, status TEXT NOT NULL,
    last_reset_at_ms INTEGER NOT NULL, next_reset_at_ms INTEGER NOT NULL, reset_confidence INTEGER NOT NULL,
    official_remaining_fraction REAL, official_snapshot_at_ms INTEGER, benchmark_usd REAL NOT NULL,
    created_at_ms INTEGER NOT NULL, archived_at_ms INTEGER, archive_json_path TEXT, archive_md_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_cycles_pool_status ON weekly_cycles(pool_id, status);
CREATE INDEX IF NOT EXISTS idx_cycles_pool_range ON weekly_cycles(pool_id, last_reset_at_ms, next_reset_at_ms);
CREATE TABLE IF NOT EXISTS cycle_reset_reports (
    cycle_id INTEGER NOT NULL, member_id TEXT NOT NULL, last_reset_at_ms INTEGER NOT NULL,
    next_reset_at_ms INTEGER NOT NULL, confidence INTEGER NOT NULL, reported_at_ms INTEGER NOT NULL,
    PRIMARY KEY (cycle_id, member_id)
);
CREATE TABLE IF NOT EXISTS usage_events (
    member_id TEXT NOT NULL, conv_id_hash TEXT NOT NULL, step_index INTEGER NOT NULL,
    cycle_id INTEGER NOT NULL, pool_id TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL, model_name TEXT NOT NULL,
    pricing_profile_key TEXT NOT NULL, input_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL, client_cost_usd REAL NOT NULL, updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (member_id, conv_id_hash, step_index)
);
CREATE INDEX IF NOT EXISTS idx_events_cycle_member ON usage_events(cycle_id, member_id);
CREATE TABLE IF NOT EXISTS cycle_member_archives (
    cycle_id INTEGER NOT NULL, member_id TEXT NOT NULL, display_name TEXT NOT NULL,
    cost_usd REAL NOT NULL, cost_cny REAL NOT NULL, benchmark_pct REAL NOT NULL, normalized_share_pct REAL,
    relative_share_pct REAL NOT NULL, input_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL, event_count INTEGER NOT NULL, by_model_json TEXT NOT NULL,
    PRIMARY KEY (cycle_id, member_id)
);";

#[derive(Debug)]
pub enum Error {
    Invalid(String),
    NotFound,
    Internal(Box<dyn std::error::Error + Send + Sync>),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => f.write_str(message),
            Self::NotFound => f.write_str("Cycle not found"),
            Self::Internal(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Internal(Box::new(error))
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Internal(Box::new(error))
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::Internal(Box::new(error))
    }
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn utc(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

pub fn parse_utc(value: &str) -> Result<i64> {
    if value.ends_with('Z')
        && let Ok(date) = DateTime::parse_from_rfc3339(value)
        && (1..=9999).contains(&date.year())
    {
        return Ok(date.timestamp_millis());
    }
    Err(Error::Invalid(
        "timestamps must be RFC3339 UTC strings ending in Z".into(),
    ))
}

pub struct Store {
    pub db: Connection,
    pub data_dir: PathBuf,
}

impl Store {
    pub fn open(data_dir: &Path, seed: &PricingConfig) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let data_dir = fs::canonicalize(data_dir)?;
        let db = Connection::open(data_dir.join("family_usage.sqlite3"))?;
        db.execute_batch(SCHEMA)?;
        db.execute(
            "INSERT OR IGNORE INTO server_config VALUES ('pricing_config', ?1, ?2)",
            params![serde_json::to_string(seed)?, now_ms()],
        )?;
        let store = Self { db, data_dir };
        if let Err(error) = archive::flush_pending(&store.db) {
            eprintln!("Could not resume pending archive exports: {error}");
        }
        Ok(store)
    }

    pub fn pricing(&self) -> Result<PricingConfig> {
        pricing(&self.db)
    }
}

pub fn pricing(db: &Connection) -> Result<PricingConfig> {
    get_config(db, "pricing_config")?.ok_or_else(|| rusqlite::Error::QueryReturnedNoRows.into())
}

pub fn get_config<T: DeserializeOwned>(db: &Connection, key: &str) -> Result<Option<T>> {
    let raw: Option<String> = db
        .prepare_cached("SELECT value_json FROM server_config WHERE key = ?1")?
        .query_row([key], |row| row.get(0))
        .optional()?;
    Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

pub fn set_config(db: &Connection, key: &str, value: &impl Serialize, now: i64) -> Result<()> {
    db.execute(
        "INSERT INTO server_config VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms",
        params![key, serde_json::to_string(value)?, now],
    )?;
    Ok(())
}

#[derive(Deserialize)]
pub struct SyncInput {
    client_utc: String,
    #[serde(rename = "client_version")]
    _client_version: String,
    #[serde(rename = "sync_reason")]
    _sync_reason: Option<SyncReason>,
    #[serde(rename = "client_pricing_version")]
    _client_pricing_version: u64,
    member: Member,
    quota_snapshots: Vec<Value>,
    events: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SyncReason {
    Startup,
    Interval,
    Manual,
    Cli,
}

pub fn is_email_member(id: &str) -> bool {
    id.strip_prefix("usr_").is_some_and(|hash| {
        hash.len() == 16
            && hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

#[derive(Deserialize)]
struct Member {
    member_id: String,
    display_name: String,
    identity_source: String,
    device_id: Option<String>,
    client_kind: Option<String>,
    tier_name: Option<String>,
}

impl Member {
    fn store(&self, db: &Connection, now: i64) -> Result<()> {
        validate_id(&self.member_id, "member_id")?;
        if self.identity_source != "account_email_hash" || !is_email_member(&self.member_id) {
            return Err(Error::Invalid("sync requires an account email hash".into()));
        }
        if let Some(device) = &self.device_id {
            validate_id(device, "device_id")?;
        }
        validate_metadata(
            [
                Some(self.display_name.as_str()),
                Some(self.identity_source.as_str()),
                self.client_kind.as_deref(),
                self.tier_name.as_deref(),
            ]
            .into_iter()
            .flatten(),
        )?;
        db.execute(
            "INSERT INTO members VALUES (?1, coalesce(nullif(?2, ''), ?1), ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(member_id) DO UPDATE SET
                display_name = coalesce(nullif(?2, ''), members.display_name),
                identity_source = excluded.identity_source, last_device_id = excluded.last_device_id,
                last_client_kind = excluded.last_client_kind,
                tier_name = coalesce(nullif(excluded.tier_name, ''), members.tier_name),
                last_sync_at_ms = excluded.last_sync_at_ms",
            params![
                self.member_id, self.display_name, self.identity_source, self.device_id,
                self.client_kind, self.tier_name, now
            ],
        )?;
        Ok(())
    }
}

#[derive(Deserialize)]
struct Event {
    conv_id_hash: String,
    step_index: i64,
    occurred_at: String,
    model_name: String,
    input_tokens: i64,
    cache_read_tokens: i64,
    output_tokens: i64,
    client_cost_usd: f64,
}

impl Event {
    fn validate(&self) -> Result<i64> {
        validate_id(&self.conv_id_hash, "conv_id_hash")?;
        validate_metadata([self.model_name.as_str()])?;
        if [
            self.step_index,
            self.input_tokens,
            self.cache_read_tokens,
            self.output_tokens,
        ]
        .into_iter()
        .any(|value| value < 0)
        {
            return Err(Error::Invalid(
                "step_index and token counts must be non-negative integers".into(),
            ));
        }
        if !self.client_cost_usd.is_finite() || self.client_cost_usd < 0.0 {
            return Err(Error::Invalid(
                "client_cost_usd must be finite and non-negative".into(),
            ));
        }
        parse_utc(&self.occurred_at)
    }
}

fn validate_id(value: &str, field: &str) -> Result<()> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err(Error::Invalid(format!(
            "{field} must be an opaque identifier"
        )));
    }
    Ok(())
}

pub fn validate_metadata<'a>(values: impl IntoIterator<Item = &'a str>) -> Result<()> {
    for value in values {
        if value.as_bytes().windows(3).any(|part| {
            part[0].is_ascii_alphanumeric() && part[1] == b'@' && part[2].is_ascii_alphanumeric()
        }) {
            return Err(Error::Invalid(
                "raw email addresses are not accepted".into(),
            ));
        }
    }
    Ok(())
}

#[derive(Default, Serialize)]
pub struct Ingest {
    received_events: usize,
    inserted_events: usize,
    updated_events: usize,
    archived_cycle_events: usize,
    out_of_range_events: usize,
}

fn weekly(value: &Value) -> Result<Option<Pool>> {
    let pool = value
        .get("pool_id")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Invalid("pool_id must be a string".into()))?;
    Ok(Pool::parse(pool))
}

pub fn ingest(
    db: &Connection,
    data_dir: &Path,
    input: SyncInput,
    pricing: &PricingConfig,
    now: i64,
) -> Result<Ingest> {
    parse_utc(&input.client_utc)?;
    input.member.store(db, now)?;
    let member = &input.member.member_id;
    let mut archives = BTreeSet::new();
    for value in input.quota_snapshots {
        if let Some(pool) = weekly(&value)? {
            let snapshot =
                serde_json::from_value(value).map_err(|error| Error::Invalid(error.to_string()))?;
            if let Some(closing) = cycle::apply_snapshot(db, pool, snapshot, member, pricing, now)?
            {
                archives.insert(closing);
            }
        }
    }

    let actives = [
        cycle::active(db, Pool::Gemini)?,
        cycle::active(db, Pool::ClaudeGpt)?,
    ];
    let mut stats = Ingest {
        received_events: input.events.len(),
        ..Ingest::default()
    };
    for value in input.events {
        let Some(pool) = weekly(&value)? else {
            continue;
        };
        let event: Event =
            serde_json::from_value(value).map_err(|error| Error::Invalid(error.to_string()))?;
        let occurred = event.validate()?;
        let active = actives[pool as usize].as_ref();
        let Some((cycle_id, archived)) =
            cycle::route(db, pool, active, occurred, pricing.tolerance_ms())?
        else {
            stats.out_of_range_events += 1;
            continue;
        };
        if archived {
            stats.archived_cycle_events += 1;
        }

        let profile = pricing.resolve(&event.model_name);
        let old_cycle: Option<i64> = db.prepare_cached(
            "SELECT cycle_id FROM usage_events WHERE member_id = ?1 AND conv_id_hash = ?2 AND step_index = ?3",
        )?.query_row(params![member, event.conv_id_hash, event.step_index], |row| row.get(0)).optional()?;
        let changed = db.prepare_cached(
            "INSERT INTO usage_events VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(member_id, conv_id_hash, step_index) DO UPDATE SET
                cycle_id = excluded.cycle_id, pool_id = excluded.pool_id, occurred_at_ms = excluded.occurred_at_ms,
                model_name = excluded.model_name, pricing_profile_key = excluded.pricing_profile_key,
                input_tokens = excluded.input_tokens, cache_read_tokens = excluded.cache_read_tokens,
                output_tokens = excluded.output_tokens, client_cost_usd = excluded.client_cost_usd,
                updated_at_ms = excluded.updated_at_ms
             WHERE usage_events.cycle_id != excluded.cycle_id
                OR usage_events.pool_id != excluded.pool_id
                OR usage_events.occurred_at_ms != excluded.occurred_at_ms
                OR usage_events.model_name != excluded.model_name
                OR usage_events.input_tokens != excluded.input_tokens
                OR usage_events.cache_read_tokens != excluded.cache_read_tokens
                OR usage_events.output_tokens != excluded.output_tokens
                OR usage_events.client_cost_usd != excluded.client_cost_usd",
        )?.execute(params![
            member, event.conv_id_hash, event.step_index, cycle_id, pool.id(), occurred,
            event.model_name, profile.key, event.input_tokens, event.cache_read_tokens,
            event.output_tokens, event.client_cost_usd, now
        ])?;

        if changed != 0 {
            if let Some(old) = old_cycle {
                stats.updated_events += 1;
                if old != cycle_id && cycle::find(db, old)?.archived_at.is_some() {
                    archives.insert(old);
                }
            } else {
                stats.inserted_events += 1;
            }
            if archived {
                archives.insert(cycle_id);
            }
        }
    }
    for id in archives {
        archive::refresh(db, data_dir, id, pricing, now)?;
    }
    Ok(stats)
}

pub fn add_tokens(total: &mut Tokens, extra: Tokens) -> Result<()> {
    let sum = |a: i64, b: i64| {
        a.checked_add(b)
            .ok_or_else(|| Error::Invalid("token total exceeds SQLite integer range".into()))
    };
    total.input = sum(total.input, extra.input)?;
    total.cache_read = sum(total.cache_read, extra.cache_read)?;
    total.output = sum(total.output, extra.output)?;
    Ok(())
}
