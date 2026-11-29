use std::{
    net::SocketAddr,
    sync::{Arc, Mutex, RwLock},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        ConnectInfo, DefaultBodyLimit, Path, Query, Request, State as ExtractState,
        rejection::JsonRejection,
    },
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::{Choice, ConstantTimeEq};

use crate::{
    archive,
    config::RuntimeConfig,
    db::{self, Error, Result, Store, SyncInput, now_ms, utc},
    pricing::{BudgetUpdate, ConfigPatch, Pool, PricingConfig, PricingUpdate},
    summary::{self, FamilySummary},
};

pub struct StateInner {
    store: Mutex<Store>,
    cache: RwLock<CachedSummary>,
    token: String,
}

#[derive(Clone)]
pub struct State(Arc<StateInner>);

struct CachedSummary {
    pricing: PricingConfig,
    bytes: Bytes,
}

#[derive(Serialize)]
struct SummaryResponse {
    server_utc: String,
    pricing_config: PricingConfig,
    summary: FamilySummary,
}

impl CachedSummary {
    fn build(response: &SummaryResponse) -> Result<Self> {
        Ok(Self {
            pricing: response.pricing_config.clone(),
            bytes: serde_json::to_vec(response)?.into(),
        })
    }
}

impl State {
    pub fn open(config: &RuntimeConfig) -> Result<Self> {
        let store = Store::open(&config.data_dir, &config.pricing)?;
        let response = make_summary(&store.db, store.pricing()?, now_ms())?;
        let cache = CachedSummary::build(&response)?;
        Ok(Self(Arc::new(StateInner {
            store: Mutex::new(store),
            cache: RwLock::new(cache),
            token: config.token.clone(),
        })))
    }

    async fn with_store<T: Send + 'static>(
        self,
        work: impl FnOnce(&mut Store, &RwLock<CachedSummary>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        tokio::task::spawn_blocking(move || {
            let mut store = self.0.store.lock().unwrap();
            work(&mut store, &self.0.cache)
        })
        .await
        .map_err(|error| Error::Internal(Box::new(error)))?
    }
}

pub fn router(state: State) -> Router {
    let config_writes = Router::new()
        .route("/config", put(update_config))
        .route("/config/pricing", put(update_pricing))
        .route("/config/quota-budget", put(update_budget))
        .route_layer(middleware::from_fn(require_local_config_write));
    let api = Router::new()
        .route("/sync", post(sync))
        .route("/summary", get(hot_summary))
        .route("/config", get(get_config))
        .merge(config_writes)
        .route("/history", get(history))
        .route("/history/{cycle_id}", get(history_detail))
        .route("/history/{cycle_id}/export", post(export_history))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(DefaultBodyLimit::disable())
        .layer(middleware::from_fn_with_state(state.clone(), authenticate));
    Router::new()
        .route("/", get(|| async { Html(include_str!("dashboard.html")) }))
        .route("/health", get(health))
        .nest("/api/v1", api)
        .with_state(state)
}

async fn require_local_config_write(request: Request, next: Next) -> Response {
    if is_direct_loopback(&request) {
        next.run(request).await
    } else {
        (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "forbidden",
                "message": "Pricing and quota benchmarks can only be modified locally on the server host",
            })),
        )
            .into_response()
    }
}

fn is_direct_loopback(request: &Request) -> bool {
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|ConnectInfo(peer)| peer.ip().to_canonical().is_loopback())
        && ![
            "x-forwarded-for",
            "forwarded",
            "x-real-ip",
            "cf-connecting-ip",
            "true-client-ip",
        ]
        .iter()
        .any(|header| request.headers().contains_key(*header))
}

async fn authenticate(
    ExtractState(state): ExtractState<State>,
    request: Request,
    next: Next,
) -> Response {
    let provided = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, token)| token.as_bytes());

    if provided.is_some_and(|token| bool::from(token_matches(state.0.token.as_bytes(), token))) {
        let mut response = next.run(request).await;
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("no-store"),
        );
        response
    } else {
        (
            StatusCode::UNAUTHORIZED,
            [
                (header::WWW_AUTHENTICATE, "Bearer"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            Json(json!({ "error": "unauthorized", "message": "Invalid or missing group token" })),
        )
            .into_response()
    }
}

fn token_matches(expected: &[u8], provided: &[u8]) -> Choice {
    let mut matches = expected.len().ct_eq(&provided.len());
    for (index, expected) in expected.iter().enumerate() {
        matches &= expected.ct_eq(&provided.get(index).copied().unwrap_or_default());
    }
    matches
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let (status, code, message) = match self {
            Self::Invalid(message) => (StatusCode::BAD_REQUEST, "bad_request", message),
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found", self.to_string()),
            Self::Internal(error) => {
                eprintln!("Request failed: {error}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "Internal server error".into(),
                )
            }
        };
        (status, Json(json!({ "error": code, "message": message }))).into_response()
    }
}

fn payload<T>(body: std::result::Result<Json<T>, JsonRejection>) -> Result<T> {
    body.map(|Json(data)| data)
        .map_err(|error| Error::Invalid(error.body_text()))
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({
        "status": "ok",
        "service": "agy-family-usage-server",
        "version": env!("CARGO_PKG_VERSION"),
        "utc_now": utc(now_ms()),
    }))
}

async fn hot_summary(ExtractState(state): ExtractState<State>) -> impl IntoResponse {
    let bytes = state.0.cache.read().unwrap().bytes.clone();
    ([(header::CONTENT_TYPE, "application/json")], bytes)
}

async fn get_config(ExtractState(state): ExtractState<State>) -> Json<serde_json::Value> {
    let pricing = state.0.cache.read().unwrap().pricing.clone();
    Json(json!({ "server_utc": utc(now_ms()), "pricing_config": pricing }))
}

fn make_summary(
    db: &rusqlite::Connection,
    pricing: PricingConfig,
    now: i64,
) -> Result<SummaryResponse> {
    let summary = summary::family(db, &pricing, now)?;
    Ok(SummaryResponse {
        server_utc: utc(now),
        pricing_config: pricing,
        summary,
    })
}

#[derive(Serialize)]
struct SyncResponse {
    #[serde(flatten)]
    response: SummaryResponse,
    ingest: db::Ingest,
}

async fn sync(
    ExtractState(state): ExtractState<State>,
    input: std::result::Result<Json<SyncInput>, JsonRejection>,
) -> Result<Json<SyncResponse>> {
    let input = payload(input)?;
    state
        .with_store(move |store, cache| {
            let now = now_ms();
            let tx = store.db.transaction()?;
            let pricing = db::pricing(&tx)?;
            let ingest = db::ingest(&tx, &store.data_dir, input, &pricing, now)?;
            let response = make_summary(&tx, pricing, now)?;
            let cached = CachedSummary::build(&response)?;
            tx.commit()?;
            *cache.write().unwrap() = cached;
            archive::flush_pending(&store.db)?;
            Ok(Json(SyncResponse { response, ingest }))
        })
        .await
}

async fn update_pricing(
    ExtractState(state): ExtractState<State>,
    body: std::result::Result<Json<PricingUpdate>, JsonRejection>,
) -> Result<Json<SummaryResponse>> {
    let update = payload(body)?;
    apply_config(
        state,
        ConfigPatch {
            usd_to_cny: update.usd_to_cny,
            models: Some(update.models),
            ..ConfigPatch::default()
        },
    )
    .await
}

async fn update_budget(
    ExtractState(state): ExtractState<State>,
    body: std::result::Result<Json<BudgetUpdate>, JsonRejection>,
) -> Result<Json<SummaryResponse>> {
    let update = payload(body)?;
    apply_config(
        state,
        ConfigPatch {
            weekly_quota_usd: Some(update.weekly_quota_usd),
            plan_hint: update.plan_hint,
            ..ConfigPatch::default()
        },
    )
    .await
}

async fn update_config(
    ExtractState(state): ExtractState<State>,
    body: std::result::Result<Json<ConfigPatch>, JsonRejection>,
) -> Result<Json<SummaryResponse>> {
    apply_config(state, payload(body)?).await
}

async fn apply_config(state: State, patch: ConfigPatch) -> Result<Json<SummaryResponse>> {
    state.with_store(move |store, cache| {
        let now = now_ms();
        let update_budget = patch.weekly_quota_usd.is_some();
        let tx = store.db.transaction()?;
        let mut pricing = db::pricing(&tx)?;
        pricing.apply(patch, now).map_err(Error::Invalid)?;
        if update_budget {
            for pool in Pool::ALL {
                tx.execute(
                    "UPDATE weekly_cycles SET benchmark_usd = ?1 WHERE pool_id = ?2 AND status = 'active'",
                    rusqlite::params![pricing.weekly_quota_usd.get(pool), pool.id()],
                )?;
            }
        }
        db::set_config(&tx, "pricing_config", &pricing, now)?;
        let response = make_summary(&tx, pricing, now)?;
        let cached = CachedSummary::build(&response)?;
        tx.commit()?;
        *cache.write().unwrap() = cached;
        Ok(Json(response))
    }).await
}

#[derive(Deserialize)]
struct HistoryQuery {
    pool: Option<Pool>,
    limit: Option<i64>,
}

#[derive(Serialize)]
struct HistoryResponse {
    server_utc: String,
    cycles: Vec<archive::HistoryEntry>,
}

async fn history(
    ExtractState(state): ExtractState<State>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<HistoryResponse>> {
    let limit = query.limit.unwrap_or(52);
    if limit < 0 {
        return Err(Error::Invalid("limit must be non-negative".into()));
    }
    state
        .with_store(move |store, _| {
            Ok(Json(HistoryResponse {
                server_utc: utc(now_ms()),
                cycles: archive::list(&store.db, query.pool, limit, &store.pricing()?)?,
            }))
        })
        .await
}

async fn history_detail(
    ExtractState(state): ExtractState<State>,
    Path(id): Path<i64>,
) -> Result<Json<archive::Detail>> {
    state
        .with_store(move |store, _| Ok(Json(archive::detail(&store.db, id, &store.pricing()?)?)))
        .await
}

#[derive(Deserialize)]
struct ExportQuery {
    #[serde(rename = "format")]
    _format: Option<ExportFormat>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExportFormat {
    Json,
    Markdown,
}

async fn export_history(
    ExtractState(state): ExtractState<State>,
    Path(id): Path<i64>,
    Query(_): Query<ExportQuery>,
) -> Result<Json<archive::Export>> {
    state
        .with_store(move |store, _| {
            let tx = store.db.transaction()?;
            let export = archive::export(&tx, &store.data_dir, id, &db::pricing(&tx)?, now_ms())?;
            tx.commit()?;
            archive::flush_pending(&store.db)?;
            Ok(Json(export))
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::HeaderValue};

    #[test]
    fn local_config_writes_require_a_loopback_tcp_peer() {
        let mut request = Request::new(Body::empty());
        assert!(!is_direct_loopback(&request));

        for (addr, allowed) in [
            ("127.0.0.1:1234", true),
            ("[::1]:1234", true),
            ("[::ffff:127.0.0.1]:1234", true),
            ("10.77.0.2:1234", false),
            ("192.168.31.50:1234", false),
            ("[::ffff:10.77.0.2]:1234", false),
        ] {
            request
                .extensions_mut()
                .insert(ConnectInfo(addr.parse::<SocketAddr>().unwrap()));
            assert_eq!(is_direct_loopback(&request), allowed, "{addr}");
        }
    }

    #[test]
    fn local_config_writes_reject_proxy_headers_even_when_empty() {
        let mut request = Request::new(Body::empty());
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1234))));
        for header in [
            "x-forwarded-for",
            "forwarded",
            "x-real-ip",
            "cf-connecting-ip",
            "true-client-ip",
        ] {
            request
                .headers_mut()
                .insert(header, HeaderValue::from_static(""));
            assert!(!is_direct_loopback(&request), "{header}");
            request.headers_mut().remove(header);
        }
    }
}
