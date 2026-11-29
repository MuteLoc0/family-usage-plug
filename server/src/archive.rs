use std::{
    fmt::Write,
    fs,
    path::{Path, PathBuf},
};

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::{
    cycle,
    db::{self, Result, utc},
    pricing::{Pool, PricingConfig},
    summary::{self, PoolSummary},
};

#[derive(Deserialize, Serialize)]
pub struct Detail {
    #[serde(flatten)]
    pool: PoolSummary,
    status: String,
    archived_at: Option<String>,
    archive_json_path: String,
    archive_md_path: String,
}

#[derive(Deserialize, Serialize)]
struct StoredArchive {
    // Freeze the closing exchange rate and pricing table for subsequent offline events.
    pricing: PricingConfig,
    detail: Detail,
}

#[derive(Serialize)]
pub struct HistoryEntry {
    cycle_id: i64,
    pool_id: Pool,
    pool_label: &'static str,
    last_reset_at: String,
    next_reset_at: String,
    archived_at: Option<String>,
    benchmark_usd: f64,
    official_consumed_pct: Option<f64>,
    tracked_cost_usd: f64,
    tracked_cost_cny: f64,
    tracked_benchmark_pct: f64,
    unattributed_pct: Option<f64>,
    unattributed_cost_usd: Option<f64>,
    unattributed_cost_cny: Option<f64>,
    member_count: usize,
    archive_json_path: String,
    archive_md_path: String,
}

#[derive(Serialize)]
pub struct Export {
    cycle_id: i64,
    json_path: String,
    markdown_path: String,
    markdown: String,
}

pub fn list(
    db: &Connection,
    pool: Option<Pool>,
    limit: i64,
    pricing: &PricingConfig,
) -> Result<Vec<HistoryEntry>> {
    let mut stmt = db.prepare_cached(
        "SELECT cycle_id FROM weekly_cycles WHERE status = 'archived' AND (?1 IS NULL OR pool_id = ?1)
         ORDER BY last_reset_at_ms DESC, cycle_id DESC LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![pool.map(Pool::id), limit])?;
    let mut cycles = Vec::new();
    while let Some(row) = rows.next()? {
        let id = row.get(0)?;
        let detail = detail(db, id, pricing)?;
        let summary = detail.pool;
        cycles.push(HistoryEntry {
            cycle_id: id,
            pool_id: summary.pool_id,
            pool_label: summary.pool_id.label(),
            last_reset_at: summary.last_reset_at.unwrap(),
            next_reset_at: summary.next_reset_at.unwrap(),
            archived_at: detail.archived_at,
            benchmark_usd: summary.benchmark_usd,
            official_consumed_pct: summary.official_consumed_pct,
            tracked_cost_usd: summary.tracked_cost_usd,
            tracked_cost_cny: summary.tracked_cost_cny,
            tracked_benchmark_pct: summary.tracked_benchmark_pct,
            unattributed_pct: summary.unattributed_pct,
            unattributed_cost_usd: summary.unattributed_cost_usd,
            unattributed_cost_cny: summary.unattributed_cost_cny,
            member_count: summary.members.len(),
            archive_json_path: detail.archive_json_path,
            archive_md_path: detail.archive_md_path,
        });
    }
    Ok(cycles)
}

pub fn detail(db: &Connection, id: i64, pricing: &PricingConfig) -> Result<Detail> {
    let cycle = cycle::find(db, id)?;
    if cycle.archived_at.is_none() {
        return Err(db::Error::NotFound);
    }
    if let Some(stored) = stored(db, id)? {
        let mut detail = stored.detail;
        if let Some(path) = cycle.json_path {
            detail.archive_json_path = path;
        }
        if let Some(path) = cycle.md_path {
            detail.archive_md_path = path;
        }
        return Ok(detail);
    }
    Ok(Detail {
        pool: summary::for_cycle(db, &cycle, pricing)?,
        status: "archived".into(),
        archived_at: cycle.archived_at.map(utc),
        archive_json_path: cycle.json_path.unwrap_or_default(),
        archive_md_path: cycle.md_path.unwrap_or_default(),
    })
}

pub fn refresh(
    db: &Connection,
    data_dir: &Path,
    id: i64,
    pricing: &PricingConfig,
    now: i64,
) -> Result<()> {
    let cycle = cycle::find(db, id)?;
    let prior = stored(db, id)?;
    let pricing = prior.as_ref().map_or(pricing, |stored| &stored.pricing);
    let pool = summary::for_cycle(db, &cycle, pricing)?;
    let detail = queue(db, data_dir, &cycle, pool, now)?;
    db.execute(
        "DELETE FROM cycle_member_archives WHERE cycle_id = ?1",
        [id],
    )?;
    let mut insert = db.prepare_cached(
        "INSERT INTO cycle_member_archives VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
    )?;
    for member in &detail.pool.members {
        insert.execute(params![
            id,
            member.member_id,
            member.display_name,
            member.cost_usd,
            member.cost_cny,
            member.benchmark_pct,
            member.normalized_share_pct,
            member.relative_share_pct,
            member.input_tokens,
            member.cache_read_tokens,
            member.output_tokens,
            member.event_count,
            serde_json::to_string(&member.by_model)?
        ])?;
    }
    db::set_config(
        db,
        &format!("archived_cycle:{id}"),
        &StoredArchive {
            pricing: pricing.clone(),
            detail,
        },
        now,
    )
}

pub fn export(
    db: &Connection,
    data_dir: &Path,
    id: i64,
    pricing: &PricingConfig,
    now: i64,
) -> Result<Export> {
    let cycle = cycle::find(db, id)?;
    let pool = if cycle.archived_at.is_some() {
        detail(db, id, pricing)?.pool
    } else {
        summary::for_cycle(db, &cycle, pricing)?
    };
    let detail = queue(db, data_dir, &cycle, pool, now)?;
    let markdown = markdown(&detail);
    Ok(Export {
        cycle_id: id,
        json_path: detail.archive_json_path,
        markdown_path: detail.archive_md_path,
        markdown,
    })
}

fn stored(db: &Connection, id: i64) -> Result<Option<StoredArchive>> {
    db::get_config(db, &format!("archived_cycle:{id}"))
}

#[derive(Deserialize, Serialize)]
struct Pending {
    detail: Detail,
    previous_json: Option<String>,
    previous_md: Option<String>,
}

fn queue(
    db: &Connection,
    data_dir: &Path,
    cycle: &cycle::Cycle,
    pool: PoolSummary,
    now: i64,
) -> Result<Detail> {
    let last = pool.last_reset_at.as_deref().unwrap();
    let next = pool.next_reset_at.as_deref().unwrap();
    let filename = format!(
        "{}_{}_to_{}_c{}",
        cycle.pool.id(),
        &last[..10],
        &next[..10],
        cycle.id
    );
    let base = data_dir.join("history").join(filename);
    let detail = Detail {
        pool,
        status: if cycle.archived_at.is_some() {
            "archived"
        } else {
            "active"
        }
        .into(),
        archived_at: cycle.archived_at.map(utc),
        archive_json_path: base.with_extension("json").to_string_lossy().into_owned(),
        archive_md_path: base.with_extension("md").to_string_lossy().into_owned(),
    };
    db.execute(
        "UPDATE weekly_cycles SET archive_json_path = ?1, archive_md_path = ?2 WHERE cycle_id = ?3",
        params![detail.archive_json_path, detail.archive_md_path, cycle.id],
    )?;
    db::set_config(
        db,
        &format!("export_pending:{}", cycle.id),
        &PendingRef {
            detail: &detail,
            previous_json: cycle.json_path.as_deref(),
            previous_md: cycle.md_path.as_deref(),
        },
        now,
    )?;
    Ok(detail)
}

#[derive(Serialize)]
struct PendingRef<'a> {
    detail: &'a Detail,
    previous_json: Option<&'a str>,
    previous_md: Option<&'a str>,
}

pub fn flush_pending(db: &Connection) -> Result<()> {
    let mut stmt = db.prepare_cached(
        "SELECT key FROM server_config WHERE key >= 'export_pending:' AND key < 'export_pending;' ORDER BY key",
    )?;
    let keys = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for key in keys {
        let Some(pending) = db::get_config::<Pending>(db, &key)? else {
            continue;
        };
        let detail = pending.detail;
        let json_path = Path::new(&detail.archive_json_path);
        let md_path = Path::new(&detail.archive_md_path);
        fs::create_dir_all(json_path.parent().unwrap())?;
        let json = serde_json::to_vec_pretty(&detail)?;
        write_atomic(json_path, &json)?;
        write_atomic(md_path, markdown(&detail).as_bytes())?;

        for (old, new) in [
            (pending.previous_json, json_path),
            (pending.previous_md, md_path),
        ] {
            if let Some(old) = old {
                let old = PathBuf::from(old);
                if old != new && old.parent() == new.parent() {
                    match fs::remove_file(old) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error.into()),
                    }
                }
            }
        }
        db.execute("DELETE FROM server_config WHERE key = ?1", [key])?;
    }
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_extension(format!(
        "{}.tmp",
        path.extension().unwrap().to_string_lossy()
    ));
    fs::write(&temporary, bytes)?;
    fs::rename(temporary, path)?;
    Ok(())
}

fn markdown(detail: &Detail) -> String {
    let pool = &detail.pool;
    let optional_pct =
        |value: Option<f64>| value.map_or("—".into(), |value| format!("{value:.2}%"));
    let mut text = format!(
        "# {} 周用量 · #{}\n\n- UTC 周期：`{}` 至 `{}`\n- 官方已用：{}\n- 周基准：${:.2}\n- 已追踪 API 价值：${:.2} / ¥{:.2}\n- 未归因：{}{}\n\n",
        pool.pool_label,
        pool.cycle_id.unwrap(),
        pool.last_reset_at.as_deref().unwrap(),
        pool.next_reset_at.as_deref().unwrap(),
        optional_pct(pool.official_consumed_pct),
        pool.benchmark_usd,
        pool.tracked_cost_usd,
        pool.tracked_cost_cny,
        optional_pct(pool.unattributed_pct),
        pool.unattributed_cost_usd
            .zip(pool.unattributed_cost_cny)
            .map_or(String::new(), |(usd, cny)| format!(
                "（${usd:.2} / ¥{cny:.2}）"
            )),
    );
    if pool.members.is_empty() {
        text.push_str("本周期暂无成员记录。\n");
        return text;
    }
    text.push_str(
        "| 成员 | API USD | API CNY | 周基准占比 | 已追踪占比 | 输入 | 缓存读取 | 输出 | 事件数 |\n\
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n",
    );
    for member in &pool.members {
        let name = member
            .display_name
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('|', "&#124;")
            .replace(['\r', '\n'], " ");
        writeln!(
            text,
            "| {} | ${:.2} | ¥{:.2} | {:.2}% | {} | {} | {} | {} | {} |",
            name,
            member.cost_usd,
            member.cost_cny,
            member.benchmark_pct,
            optional_pct((pool.tracked_cost_usd > 0.0).then_some(member.relative_share_pct)),
            member.input_tokens,
            member.cache_read_tokens,
            member.output_tokens,
            member.event_count,
        )
        .unwrap();
    }
    text
}
