use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Deserialize;

use crate::{
    db::{self, Error, Result},
    pricing::{Pool, PricingConfig},
};

const WEEK: i64 = 7 * 86_400_000;
const COLUMNS: &str = "cycle_id, pool_id, last_reset_at_ms, next_reset_at_ms, reset_confidence,
    official_remaining_fraction, official_snapshot_at_ms, benchmark_usd, archived_at_ms,
    archive_json_path, archive_md_path";

pub struct Cycle {
    pub id: i64,
    pub pool: Pool,
    pub last: i64,
    pub next: i64,
    pub confidence: u8,
    pub remaining: Option<f64>,
    pub observed: Option<i64>,
    pub budget: f64,
    pub archived_at: Option<i64>,
    pub json_path: Option<String>,
    pub md_path: Option<String>,
}

impl Cycle {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        let pool: String = row.get(1)?;
        let pool = Pool::parse(&pool).ok_or(rusqlite::Error::InvalidQuery)?;
        Ok(Self {
            id: row.get(0)?,
            pool,
            last: row.get(2)?,
            next: row.get(3)?,
            confidence: row.get(4)?,
            remaining: row.get(5)?,
            observed: row.get(6)?,
            budget: row.get(7)?,
            archived_at: row.get(8)?,
            json_path: row.get(9)?,
            md_path: row.get(10)?,
        })
    }
}

pub fn active(db: &Connection, pool: Pool) -> Result<Option<Cycle>> {
    Ok(db
        .query_row(
            &format!(
                "SELECT {COLUMNS} FROM weekly_cycles WHERE pool_id = ?1 AND status = 'active'"
            ),
            [pool.id()],
            Cycle::read,
        )
        .optional()?)
}

pub fn find(db: &Connection, id: i64) -> Result<Cycle> {
    db.query_row(
        &format!("SELECT {COLUMNS} FROM weekly_cycles WHERE cycle_id = ?1"),
        [id],
        Cycle::read,
    )
    .optional()?
    .ok_or(Error::NotFound)
}

#[derive(Deserialize)]
pub struct Snapshot {
    observed_at: String,
    remaining_fraction: Option<f64>,
    next_reset_at: Option<String>,
    last_reset_at: Option<String>,
    #[serde(rename = "reset_source")]
    _reset_source: ResetSource,
    reset_confidence: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ResetSource {
    TransitionAnchor,
    #[serde(rename = "next_reset_minus_7d")]
    NextResetMinus7d,
    ServerAuthoritative,
    Unknown,
}

struct Report {
    last: i64,
    next: i64,
    confidence: u8,
    observed: i64,
    remaining: Option<f64>,
    provisional: bool,
}

impl Report {
    fn store(&self, db: &Connection, cycle_id: i64, member: &str) -> Result<()> {
        db.execute(
            "INSERT INTO cycle_reset_reports VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(cycle_id, member_id) DO UPDATE SET last_reset_at_ms = excluded.last_reset_at_ms,
                 next_reset_at_ms = excluded.next_reset_at_ms, confidence = excluded.confidence,
                 reported_at_ms = excluded.reported_at_ms
             WHERE excluded.reported_at_ms >= cycle_reset_reports.reported_at_ms",
            params![cycle_id, member, self.last, self.next, self.confidence, self.observed],
        )?;
        Ok(())
    }
}

pub fn apply_snapshot(
    db: &Connection,
    pool: Pool,
    snapshot: Snapshot,
    member: &str,
    pricing: &PricingConfig,
    now: i64,
) -> Result<Option<i64>> {
    if snapshot.reset_confidence > 3 {
        return Err(Error::Invalid(
            "reset_confidence must be between 0 and 3".into(),
        ));
    }
    let remaining = snapshot.remaining_fraction;
    if remaining.is_some_and(|value| !(0.0..=1.0).contains(&value)) {
        return Err(Error::Invalid(
            "remaining_fraction must be between 0 and 1".into(),
        ));
    }
    let observed = db::parse_utc(&snapshot.observed_at)?;
    let explicit_next = snapshot
        .next_reset_at
        .as_deref()
        .map(db::parse_utc)
        .transpose()?;
    let reported_last = snapshot
        .last_reset_at
        .as_deref()
        .map(db::parse_utc)
        .transpose()?;
    let cycle = active(db, pool)?;
    let confidence = snapshot.reset_confidence;
    let jumped = confidence >= 2
        && cycle.as_ref().is_some_and(|cycle| {
            matches!(
                (remaining, cycle.remaining, cycle.observed),
                (Some(new), Some(old), Some(at))
                    if observed > at
                        && (new - old >= 0.15 - f64::EPSILON
                            || (new >= 1.0 - 1e-6 && old <= 0.95 + f64::EPSILON))
            )
        });

    let estimated = explicit_next.is_none()
        && (jumped || cycle.is_none() && remaining == Some(1.0) && confidence == 3);
    let next = explicit_next.or_else(|| {
        if estimated {
            Some(observed + WEEK)
        } else {
            reported_last.map(|last| last + WEEK)
        }
    });
    let Some(next) = next else {
        if let Some(cycle) = cycle {
            update_official(db, cycle.id, observed, remaining)?;
        }
        return Ok(None);
    };
    let mut report = Report {
        last: reported_last.unwrap_or(next - WEEK),
        next,
        confidence,
        observed,
        remaining,
        provisional: estimated,
    };

    let Some(current) = cycle else {
        open(db, pool, next - WEEK, &report, member, pricing, now)?;
        return Ok(None);
    };
    let tolerance = pricing.tolerance_ms();
    let previous_end: Option<i64> = db
        .query_row(
            "SELECT next_reset_at_ms FROM weekly_cycles WHERE pool_id = ?1 AND status = 'archived'
         AND cycle_id < ?2 ORDER BY cycle_id DESC LIMIT 1",
            params![pool.id(), current.id],
            |row| row.get(0),
        )
        .optional()?;
    let provisional_key = format!("cycle_provisional:{}", current.id);
    let was_provisional = db::get_config::<bool>(db, &provisional_key)?.unwrap_or(false);
    let confirmed = was_provisional
        && explicit_next
            .is_some_and(|next| next > current.last && next <= current.next + tolerance)
        && previous_end.is_none_or(|end| next > end + tolerance);

    if confirmed && !jumped {
        // Provisional estimates do not vote against the first real resetTime.
        db.execute(
            "DELETE FROM cycle_reset_reports WHERE cycle_id = ?1",
            [current.id],
        )?;
        db.execute(
            "DELETE FROM server_config WHERE key = ?1",
            [&provisional_key],
        )?;
    } else if next > current.next + tolerance || jumped {
        let mut inferred_start = next - WEEK;
        let mut mid_cycle_refill = false;
        if jumped && inferred_start <= current.last {
            if let Some(exp) = explicit_next
                .filter(|&exp| exp > observed + tolerance && exp <= current.next + tolerance)
            {
                // A mid-cycle quota refill keeps the upcoming weekly deadline unchanged.
                let anchor = reported_last
                    .filter(|&last| last > current.last && last <= observed && last < exp)
                    .unwrap_or(observed);
                inferred_start = anchor;
                report.last = anchor;
                report.next = exp;
                report.provisional = false;
                mid_cycle_refill = true;
            } else {
                // A transition can arrive with the prior resetTime still attached.
                inferred_start = observed;
                report.last = observed;
                report.next = observed + WEEK;
                report.provisional = true;
            }
        }
        let (end, start) = if mid_cycle_refill || inferred_start < current.next - tolerance {
            (inferred_start, inferred_start)
        } else if inferred_start <= current.next + WEEK {
            (current.next, current.next)
        } else {
            (current.next, inferred_start)
        };

        if end < current.last || report.next <= start {
            return Err(Error::Invalid(
                "reset report would create an invalid cycle window".into(),
            ));
        }
        db.execute(
            "UPDATE weekly_cycles SET status = 'archived', next_reset_at_ms = ?1, archived_at_ms = ?2
             WHERE cycle_id = ?3",
            params![end, now, current.id],
        )?;
        db.execute(
            "DELETE FROM server_config WHERE key = ?1",
            [&provisional_key],
        )?;
        let new_id = open(db, pool, start, &report, member, pricing, now)?;
        db.execute(
            "UPDATE usage_events SET cycle_id = ?1 WHERE cycle_id = ?2 AND occurred_at_ms >= ?3",
            params![new_id, current.id, start],
        )?;
        return Ok(Some(current.id));
    } else if (next - current.next).abs() > tolerance || observed < current.last {
        return Ok(None);
    }

    report.store(db, current.id, member)?;
    let (next, confidence) = consensus(db, current.id)?;
    let last = if previous_end == Some(current.last) {
        current.last
    } else {
        next - WEEK
    };
    if next > last {
        db.execute(
            "UPDATE weekly_cycles SET last_reset_at_ms = ?1, next_reset_at_ms = ?2, reset_confidence = ?3
             WHERE cycle_id = ?4",
            params![last, next, confidence, current.id],
        )?;
    }
    update_official(db, current.id, observed, remaining)?;
    Ok(None)
}

fn open(
    db: &Connection,
    pool: Pool,
    last: i64,
    report: &Report,
    member: &str,
    pricing: &PricingConfig,
    now: i64,
) -> Result<i64> {
    db.execute(
        "INSERT INTO weekly_cycles
         (pool_id, status, last_reset_at_ms, next_reset_at_ms, reset_confidence,
          official_remaining_fraction, official_snapshot_at_ms, benchmark_usd, created_at_ms)
         VALUES (?1, 'active', ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            pool.id(),
            last,
            report.next,
            report.confidence,
            report.remaining,
            report.remaining.map(|_| report.observed),
            pricing.weekly_quota_usd.get(pool),
            now
        ],
    )?;
    let id = db.last_insert_rowid();
    report.store(db, id, member)?;
    if report.provisional {
        db::set_config(db, &format!("cycle_provisional:{id}"), &true, now)?;
    }
    Ok(id)
}

fn consensus(db: &Connection, id: i64) -> Result<(i64, u8)> {
    let mut stmt = db.prepare_cached(
        "SELECT next_reset_at_ms, confidence FROM cycle_reset_reports
         WHERE cycle_id = ?1 ORDER BY rowid",
    )?;
    let reports = stmt
        .query_map([id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, u8>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let anchors: Vec<_> = reports
        .iter()
        .filter_map(|&(next, confidence)| (confidence == 3).then_some(next))
        .collect();
    if !anchors.is_empty() {
        return Ok((median(anchors), 3));
    }
    let strong: Vec<_> = reports
        .iter()
        .filter_map(|&(next, confidence)| (confidence >= 2).then_some(next))
        .collect();
    if strong.len() >= 2 {
        return Ok((median(strong), 2));
    }
    Ok(reports[0])
}

fn median(mut values: Vec<i64>) -> i64 {
    values.sort_unstable();
    let high = values.len() / 2;
    if values.len().is_multiple_of(2) {
        let low = values[high - 1];
        low + (values[high] - low) / 2
    } else {
        values[high]
    }
}

fn update_official(
    db: &Connection,
    cycle_id: i64,
    observed: i64,
    remaining: Option<f64>,
) -> Result<()> {
    if let Some(remaining) = remaining {
        db.execute(
            "UPDATE weekly_cycles SET official_snapshot_at_ms = ?1, official_remaining_fraction = ?2
             WHERE cycle_id = ?3 AND (official_snapshot_at_ms IS NULL OR official_snapshot_at_ms <= ?1)",
            params![observed, remaining, cycle_id],
        )?;
    }
    Ok(())
}

pub fn route(
    db: &Connection,
    pool: Pool,
    active: Option<&Cycle>,
    occurred: i64,
    tolerance: i64,
) -> Result<Option<(i64, bool)>> {
    if let Some(active) = active
        && occurred >= active.last
    {
        return Ok(Some((active.id, false)));
    }

    let archived = db
        .prepare_cached(
            "SELECT cycle_id FROM weekly_cycles WHERE pool_id = ?1 AND status = 'archived'
         AND last_reset_at_ms <= ?2 AND next_reset_at_ms > ?3
         ORDER BY last_reset_at_ms DESC, cycle_id DESC LIMIT 1",
        )?
        .query_row(params![pool.id(), occurred + tolerance, occurred], |row| {
            row.get(0)
        })
        .optional()?;
    if let Some(id) = archived {
        return Ok(Some((id, true)));
    }
    Ok(active
        .filter(|cycle| occurred >= cycle.last - tolerance)
        .map(|cycle| (cycle.id, false)))
}

#[cfg(test)]
mod tests {
    use super::median;

    #[test]
    fn median_is_order_independent() {
        assert_eq!(median(vec![30, 10, 20]), 20);
        assert_eq!(median(vec![30, 10, 20, 40]), 25);
        assert_eq!(median(vec![130]), 130);
    }
}
