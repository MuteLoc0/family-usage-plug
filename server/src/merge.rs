use std::{collections::BTreeSet, error::Error, path::PathBuf, time::Duration};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

use crate::{archive, db};

#[derive(Debug, Serialize)]
struct Plan {
    device_events: i64,
    move_events: i64,
    duplicate_events: i64,
    conflicting_events: i64,
    affected_cycles: BTreeSet<i64>,
    already_merged: bool,
}

pub fn run() -> Result<(), Box<dyn Error + Send + Sync>> {
    let mut apply = false;
    let mut data_dir = None;
    let mut device = None;
    let mut account = None;
    let mut expected = None;
    let mut args = std::env::args().skip(2);
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--apply" => apply = true,
            "--data-dir" => data_dir = args.next().map(PathBuf::from),
            "--device-id" => device = args.next(),
            "--account-id" => account = args.next(),
            "--expect-events" => {
                expected = Some(args.next().ok_or("missing event count")?.parse::<i64>()?)
            }
            _ => return Err(format!("unknown merge option {flag}").into()),
        }
    }
    let data_dir = data_dir.ok_or("--data-dir is required")?.canonicalize()?;
    let device = device.ok_or("--device-id is required")?;
    let account = account.ok_or("--account-id is required")?;
    let expected = expected
        .filter(|n| *n >= 0)
        .ok_or("--expect-events must be nonnegative")?;
    if !device.starts_with("dev_") || !db::is_email_member(&account) {
        return Err("provide a device member and an account email hash".into());
    }

    let flags = if apply {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let mut conn = Connection::open_with_flags(data_dir.join("family_usage.sqlite3"), flags)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let tx = conn.transaction_with_behavior(if apply {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    let member_source = |id: &str| {
        tx.query_row(
            "SELECT identity_source FROM members WHERE member_id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
    };
    if member_source(&account)?.as_deref() != Some("account_email_hash") {
        return Err("target email account is absent from the database".into());
    }

    let cycles = tx
        .prepare(
            "SELECT cycle_id FROM usage_events WHERE member_id = ?1
         UNION SELECT cycle_id FROM cycle_reset_reports WHERE member_id = ?1",
        )?
        .query_map([&device], |row| row.get(0))?
        .collect::<rusqlite::Result<BTreeSet<i64>>>()?;
    let (device_events, duplicate_events, conflicting_events) = tx.query_row(
        "SELECT count(*), count(a.member_id), coalesce(sum(CASE WHEN a.member_id IS NOT NULL AND (
           a.cycle_id != d.cycle_id OR a.pool_id != d.pool_id OR a.occurred_at_ms != d.occurred_at_ms
           OR a.model_name != d.model_name OR a.pricing_profile_key != d.pricing_profile_key
           OR a.input_tokens != d.input_tokens OR a.cache_read_tokens != d.cache_read_tokens
           OR a.output_tokens != d.output_tokens OR abs(a.client_cost_usd - d.client_cost_usd) > 0.000000001
         ) THEN 1 ELSE 0 END), 0)
         FROM usage_events d LEFT JOIN usage_events a ON a.member_id = ?2
           AND a.conv_id_hash = d.conv_id_hash AND a.step_index = d.step_index
         WHERE d.member_id = ?1",
        params![device, account], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
    )?;
    let source = member_source(&device)?;
    let plan = Plan {
        device_events,
        move_events: device_events - duplicate_events,
        duplicate_events: duplicate_events - conflicting_events,
        conflicting_events,
        affected_cycles: cycles,
        already_merged: source.is_none(),
    };

    if source.is_none() {
        let av = tx
            .query_row(
                "SELECT value_json FROM server_config WHERE key = ?1",
                [format!("merged_member:{device}")],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if av.as_deref() != Some(serde_json::to_string(&(account.as_str(), expected))?.as_str())
            || !plan.affected_cycles.is_empty()
        {
            return Err("device member is absent, with no matching completed migration".into());
        }
    } else if source.as_deref() != Some("device_id") {
        return Err("source member was not created by the device fallback".into());
    }

    println!("{}", serde_json::to_string(&plan)?);
    if !plan.already_merged && (device_events != expected || conflicting_events != 0) {
        return Err("event count changed or conflicting events need review".into());
    }
    if !apply || plan.already_merged {
        return Ok(());
    }

    tx.execute(
        "DELETE FROM usage_events AS d WHERE d.member_id = ?1 AND EXISTS (
      SELECT 1 FROM usage_events AS a WHERE a.member_id = ?2
        AND a.conv_id_hash = d.conv_id_hash AND a.step_index = d.step_index
    )",
        params![device, account],
    )?;
    tx.execute(
        "UPDATE usage_events SET member_id = ?2 WHERE member_id = ?1",
        params![device, account],
    )?;
    tx.execute(
        "INSERT INTO cycle_reset_reports
           SELECT cycle_id, ?2, last_reset_at_ms, next_reset_at_ms, confidence, reported_at_ms
           FROM cycle_reset_reports WHERE member_id = ?1
         ON CONFLICT(cycle_id, member_id) DO UPDATE SET last_reset_at_ms = excluded.last_reset_at_ms,
           next_reset_at_ms = excluded.next_reset_at_ms, confidence = excluded.confidence,
           reported_at_ms = excluded.reported_at_ms
         WHERE excluded.reported_at_ms > cycle_reset_reports.reported_at_ms",
        params![device, account],
    )?;
    tx.execute(
        "DELETE FROM cycle_reset_reports WHERE member_id = ?1",
        [&device],
    )?;
    tx.execute("DELETE FROM members WHERE member_id = ?1", [&device])?;

    let now = db::now_ms();
    let pricing = db::pricing(&tx)?;
    for id in plan.affected_cycles {
        if crate::cycle::find(&tx, id)?.archived_at.is_some() {
            archive::refresh(&tx, &data_dir, id, &pricing, now)?;
        }
    }
    db::set_config(
        &tx,
        &format!("merged_member:{device}"),
        &(account, expected),
        now,
    )?;
    tx.commit()?;
    archive::flush_pending(&conn)?;
    Ok(())
}
