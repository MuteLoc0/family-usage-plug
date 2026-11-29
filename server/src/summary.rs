use std::collections::BTreeMap;

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::{
    cycle::{self, Cycle},
    db::{Error, Result, add_tokens, utc},
    pricing::{Pool, PricingConfig, Tokens},
};

#[derive(Deserialize, Serialize)]
pub struct ModelUsage {
    model_name: String,
    pricing_profile_key: String,
    input_per_1m: f64,
    cache_read_per_1m: f64,
    output_per_1m: f64,
    input_tokens: i64,
    cache_read_tokens: i64,
    output_tokens: i64,
    cost_usd: f64,
    cost_cny: f64,
}

#[derive(Deserialize, Serialize)]
pub struct MemberSummary {
    pub member_id: String,
    pub display_name: String,
    pub cost_usd: f64,
    pub cost_cny: f64,
    client_reported_cost_usd: f64,
    pub benchmark_pct: f64,
    pub normalized_share_pct: Option<f64>,
    pub relative_share_pct: f64,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub event_count: i64,
    last_active_at: Option<String>,
    last_sync_at: String,
    pub by_model: Vec<ModelUsage>,
}

#[derive(Deserialize, Serialize)]
pub struct PoolSummary {
    pub pool_id: Pool,
    pub pool_label: String,
    pub cycle_id: Option<i64>,
    pub last_reset_at: Option<String>,
    pub next_reset_at: Option<String>,
    reset_confidence: u8,
    reset_reporters: i64,
    pub benchmark_usd: f64,
    official_remaining_fraction: Option<f64>,
    pub official_consumed_pct: Option<f64>,
    official_snapshot_at: Option<String>,
    pub tracked_cost_usd: f64,
    pub tracked_cost_cny: f64,
    pub tracked_benchmark_pct: f64,
    pub unattributed_pct: Option<f64>,
    pub unattributed_cost_usd: Option<f64>,
    pub unattributed_cost_cny: Option<f64>,
    implied_full_usd: Option<f64>,
    total_input_tokens: i64,
    total_cache_read_tokens: i64,
    total_output_tokens: i64,
    pub members: Vec<MemberSummary>,
    pub by_model: Vec<ModelUsage>,
}

impl PoolSummary {
    fn empty(pool: Pool, pricing: &PricingConfig) -> Self {
        Self {
            pool_id: pool,
            pool_label: pool.label().into(),
            cycle_id: None,
            last_reset_at: None,
            next_reset_at: None,
            reset_confidence: 0,
            reset_reporters: 0,
            benchmark_usd: pricing.weekly_quota_usd.get(pool),
            official_remaining_fraction: None,
            official_consumed_pct: None,
            official_snapshot_at: None,
            tracked_cost_usd: 0.0,
            tracked_cost_cny: 0.0,
            tracked_benchmark_pct: 0.0,
            unattributed_pct: None,
            unattributed_cost_usd: None,
            unattributed_cost_cny: None,
            implied_full_usd: None,
            total_input_tokens: 0,
            total_cache_read_tokens: 0,
            total_output_tokens: 0,
            members: Vec::new(),
            by_model: Vec::new(),
        }
    }
}

#[derive(Serialize)]
pub struct FamilySummary {
    generated_at: String,
    usd_to_cny: f64,
    pools: BTreeMap<&'static str, PoolSummary>,
    overall: Overall,
}

#[derive(Serialize)]
struct Overall {
    tracked_cost_usd: f64,
    tracked_cost_cny: f64,
    combined_benchmark_usd: f64,
    combined_benchmark_pct: f64,
    members: Vec<OverallMember>,
}

#[derive(Serialize)]
struct OverallMember {
    member_id: String,
    display_name: String,
    total_cost_usd: f64,
    total_cost_cny: f64,
    relative_share_pct: f64,
    last_active_at: Option<String>,
    last_sync_at: String,
    by_pool: BTreeMap<&'static str, MemberPool>,
}

#[derive(Serialize)]
struct MemberPool {
    cost_usd: f64,
    cost_cny: f64,
    benchmark_pct: f64,
    normalized_share_pct: Option<f64>,
    relative_share_pct: f64,
}

pub fn family(db: &Connection, pricing: &PricingConfig, now: i64) -> Result<FamilySummary> {
    let mut pools = BTreeMap::new();
    for pool in Pool::ALL {
        let entry = match cycle::active(db, pool)? {
            Some(cycle) => for_cycle(db, &cycle, pricing)?,
            None => PoolSummary::empty(pool, pricing),
        };
        pools.insert(pool.id(), entry);
    }

    let tracked_cost_usd = finite(pools.values().map(|pool| pool.tracked_cost_usd).sum())?;
    let tracked_cost_cny = convert(tracked_cost_usd, pricing.usd_to_cny)?;
    let combined_benchmark_usd = finite(
        pools
            .values()
            .filter(|pool| pool.cycle_id.is_some())
            .map(|pool| pool.benchmark_usd)
            .sum(),
    )?;
    let combined_benchmark_pct = percent(tracked_cost_usd, combined_benchmark_usd)?;

    let mut members = BTreeMap::new();
    for (&pool_id, pool) in &pools {
        for member in &pool.members {
            let entry = members
                .entry(&member.member_id)
                .or_insert_with(|| OverallMember {
                    member_id: member.member_id.clone(),
                    display_name: member.display_name.clone(),
                    total_cost_usd: 0.0,
                    total_cost_cny: 0.0,
                    relative_share_pct: 0.0,
                    last_active_at: None,
                    last_sync_at: member.last_sync_at.clone(),
                    by_pool: BTreeMap::new(),
                });
            entry.total_cost_usd += member.cost_usd;
            if let Some(active) = &member.last_active_at
                && entry
                    .last_active_at
                    .as_ref()
                    .is_none_or(|old| utc_before(old, active))
            {
                entry.last_active_at = Some(active.clone());
            }
            if utc_before(&entry.last_sync_at, &member.last_sync_at) {
                entry.last_sync_at.clone_from(&member.last_sync_at);
            }
            entry.by_pool.insert(
                pool_id,
                MemberPool {
                    cost_usd: member.cost_usd,
                    cost_cny: member.cost_cny,
                    benchmark_pct: member.benchmark_pct,
                    normalized_share_pct: member.normalized_share_pct,
                    relative_share_pct: member.relative_share_pct,
                },
            );
        }
    }
    let mut members: Vec<_> = members.into_values().collect();
    for member in &mut members {
        member.total_cost_cny = convert(member.total_cost_usd, pricing.usd_to_cny)?;
        member.relative_share_pct = percent(member.total_cost_usd, tracked_cost_usd)?;
    }
    members.sort_by(|a, b| {
        b.total_cost_usd
            .total_cmp(&a.total_cost_usd)
            .then_with(|| a.member_id.cmp(&b.member_id))
    });

    Ok(FamilySummary {
        generated_at: utc(now),
        usd_to_cny: pricing.usd_to_cny,
        pools,
        overall: Overall {
            tracked_cost_usd,
            tracked_cost_cny,
            combined_benchmark_usd,
            combined_benchmark_pct,
            members,
        },
    })
}

pub fn for_cycle(db: &Connection, cycle: &Cycle, pricing: &PricingConfig) -> Result<PoolSummary> {
    let mut summary = PoolSummary::empty(cycle.pool, pricing);
    summary.cycle_id = Some(cycle.id);
    summary.last_reset_at = Some(utc(cycle.last));
    summary.next_reset_at = Some(utc(cycle.next));
    summary.reset_confidence = cycle.confidence;
    summary.reset_reporters = db
        .prepare_cached("SELECT COUNT(*) FROM cycle_reset_reports WHERE cycle_id = ?1")?
        .query_row([cycle.id], |row| row.get(0))?;
    summary.benchmark_usd = cycle.budget;
    summary.official_remaining_fraction = cycle.remaining;
    summary.official_consumed_pct = cycle.remaining.map(|remaining| (1.0 - remaining) * 100.0);
    summary.official_snapshot_at = cycle.observed.map(utc);

    // Events can arrive while the client's last quota snapshot is several weeks old.
    // Once a gap is known, events in that gap belong to neither weekly summary.
    let end = cycle.archived_at.map(|_| cycle.next);
    let mut stmt = db.prepare_cached(
        "SELECT member_id, display_name, last_sync_at_ms FROM members WHERE member_id IN (
             SELECT member_id FROM cycle_reset_reports WHERE cycle_id = ?1
             UNION SELECT member_id FROM usage_events WHERE cycle_id = ?1
                    AND (?2 IS NULL OR occurred_at_ms < ?2)
         )",
    )?;
    let mut members = BTreeMap::new();
    let mut rows = stmt.query(params![cycle.id, end])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let member = MemberSummary {
            member_id: id.clone(),
            display_name: row.get(1)?,
            last_sync_at: utc(row.get(2)?),
            cost_usd: 0.0,
            cost_cny: 0.0,
            client_reported_cost_usd: 0.0,
            benchmark_pct: 0.0,
            normalized_share_pct: None,
            relative_share_pct: 0.0,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            event_count: 0,
            last_active_at: None,
            by_model: Vec::new(),
        };
        members.insert(id, member);
    }

    let mut models = BTreeMap::<String, Tokens>::new();
    let mut stmt = db.prepare_cached(
        "SELECT member_id, model_name, sum(input_tokens), sum(cache_read_tokens), sum(output_tokens),
                sum(client_cost_usd), count(*), max(occurred_at_ms)
         FROM usage_events WHERE cycle_id = ?1 AND (?2 IS NULL OR occurred_at_ms < ?2)
         GROUP BY member_id, model_name",
    )?;
    let mut rows = stmt.query(params![cycle.id, end])?;
    while let Some(row) = rows.next()? {
        let member_id: String = row.get(0)?;
        let name: String = row.get(1)?;
        let tokens = Tokens {
            input: row.get(2)?,
            cache_read: row.get(3)?,
            output: row.get(4)?,
        };
        let member = members
            .get_mut(&member_id)
            .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
        let latest = utc(row.get(7)?);
        if member
            .last_active_at
            .as_ref()
            .is_none_or(|old| utc_before(old, &latest))
        {
            member.last_active_at = Some(latest);
        }
        member.event_count += row.get::<_, i64>(6)?;
        member.client_reported_cost_usd =
            finite(member.client_reported_cost_usd + row.get::<_, f64>(5)?)?;
        let mut total = Tokens {
            input: member.input_tokens,
            cache_read: member.cache_read_tokens,
            output: member.output_tokens,
        };
        add_tokens(&mut total, tokens)?;
        member.input_tokens = total.input;
        member.cache_read_tokens = total.cache_read;
        member.output_tokens = total.output;

        let line = model_usage(pricing, name.clone(), tokens)?;
        member.cost_usd = finite(member.cost_usd + line.cost_usd)?;
        member.by_model.push(line);
        add_tokens(models.entry(name).or_default(), tokens)?;
    }

    let mut totals = Tokens::default();
    for (name, tokens) in models {
        add_tokens(&mut totals, tokens)?;
        summary.by_model.push(model_usage(pricing, name, tokens)?);
    }
    summary.total_input_tokens = totals.input;
    summary.total_cache_read_tokens = totals.cache_read;
    summary.total_output_tokens = totals.output;
    let tracked = finite(members.values().map(|member| member.cost_usd).sum())?;
    summary.tracked_cost_usd = tracked;
    summary.tracked_cost_cny = convert(tracked, pricing.usd_to_cny)?;
    summary.tracked_benchmark_pct = percent(tracked, cycle.budget)?;

    if let Some(official) = summary.official_consumed_pct {
        let unattributed = (official - summary.tracked_benchmark_pct).max(0.0);
        let unattributed_usd = (unattributed / 100.0) * cycle.budget;
        summary.unattributed_pct = Some(unattributed);
        summary.unattributed_cost_usd = Some(unattributed_usd);
        summary.unattributed_cost_cny = Some(convert(unattributed_usd, pricing.usd_to_cny)?);
        if official > 0.5 && tracked > 0.0 {
            summary.implied_full_usd = Some(finite(tracked / (official / 100.0))?);
        }
    }

    for mut member in members.into_values() {
        member.cost_cny = convert(member.cost_usd, pricing.usd_to_cny)?;
        member.benchmark_pct = percent(member.cost_usd, cycle.budget)?;
        member.relative_share_pct = percent(member.cost_usd, tracked)?;
        if tracked > 0.0 {
            member.normalized_share_pct = summary
                .official_consumed_pct
                .map(|official| (member.cost_usd / tracked) * official);
        }
        summary.members.push(member);
    }
    summary.members.sort_by(|a, b| {
        b.cost_usd
            .total_cmp(&a.cost_usd)
            .then_with(|| a.member_id.cmp(&b.member_id))
    });
    Ok(summary)
}

fn model_usage(pricing: &PricingConfig, name: String, tokens: Tokens) -> Result<ModelUsage> {
    let profile = pricing.resolve(&name);
    let cost_usd = finite(profile.usd(tokens))?;
    Ok(ModelUsage {
        model_name: name,
        pricing_profile_key: profile.key.clone(),
        input_per_1m: profile.input_per_1m,
        cache_read_per_1m: profile.cache_read_per_1m,
        output_per_1m: profile.output_per_1m,
        input_tokens: tokens.input,
        cache_read_tokens: tokens.cache_read,
        output_tokens: tokens.output,
        cost_usd,
        cost_cny: convert(cost_usd, pricing.usd_to_cny)?,
    })
}

fn percent(value: f64, divisor: f64) -> Result<f64> {
    if divisor == 0.0 {
        Ok(0.0)
    } else {
        finite((value / divisor) * 100.0)
    }
}

fn convert(usd: f64, rate: f64) -> Result<f64> {
    finite(usd * rate)
}

fn finite(value: f64) -> Result<f64> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(Error::Invalid(
            "usage totals exceed supported numeric range".into(),
        ))
    }
}

fn utc_before(a: &str, b: &str) -> bool {
    a.trim_end_matches('Z') < b.trim_end_matches('Z')
}
