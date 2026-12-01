use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream, UdpSocket},
    path::PathBuf,
    process::{Child, ChildStderr, Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use rusqlite::Connection;
use serde_json::{Value, json};

const TOKEN: &str = "test-group-token";
const BINARY: &str = env!("CARGO_BIN_EXE_agy-family-usage-server");
const START: &str = "2026-11-26T07:00:00Z";
const RESET: &str = "2026-12-03T07:00:00Z";
const SECOND_RESET: &str = "2026-12-10T07:00:00Z";
const BEFORE: &str = "2026-11-28T15:00:00Z";
static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

struct Server {
    dir: PathBuf,
    address: SocketAddr,
    process: Child,
    stderr: BufReader<ChildStderr>,
}

impl Server {
    fn new() -> Self {
        Self::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
    }

    fn bind(bind: SocketAddr) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/integration")
            .join(format!(
                "{}-{}",
                std::process::id(),
                NEXT_DIR.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let (process, address, stderr) = Self::start(&dir, bind, &[]);
        Self {
            dir,
            process,
            stderr,
            address,
        }
    }

    fn start(
        dir: &std::path::Path,
        bind: SocketAddr,
        args: &[&str],
    ) -> (Child, SocketAddr, BufReader<ChildStderr>) {
        let mut command = Command::new(BINARY);
        command
            .arg("--bind")
            .arg(bind.to_string())
            .args(["--token", TOKEN, "--data-dir"])
            .arg(dir)
            .args(args)
            .stderr(Stdio::piped());
        for variable in [
            "FAMILY_USAGE_GEMINI_WEEKLY_USD",
            "FAMILY_USAGE_CLAUDE_WEEKLY_USD",
            "FAMILY_USAGE_USD_TO_CNY",
            "FAMILY_USAGE_RESET_TOLERANCE_SEC",
        ] {
            command.env_remove(variable);
        }
        let mut child = command.spawn().unwrap();
        let mut stderr = BufReader::new(child.stderr.take().unwrap());
        loop {
            let mut line = String::new();
            match stderr.read_line(&mut line) {
                Ok(0) => panic!("server failed to start: {}", child.wait().unwrap()),
                Ok(_) => {}
                Err(error) => {
                    child.kill().ok();
                    child.wait().unwrap();
                    panic!("failed to read server address: {error}");
                }
            }
            if let Some(address) = line.trim().strip_prefix("Listening on ") {
                return (child, address.parse().unwrap(), stderr);
            }
            eprint!("{line}");
        }
    }

    fn restart(&mut self, args: &[&str]) {
        self.stop();
        (self.process, self.address, self.stderr) =
            Self::start(&self.dir, SocketAddr::new(self.address.ip(), 0), args);
    }

    fn stop(&mut self) {
        self.process.kill().ok();
        self.process.wait().unwrap();
    }

    fn request(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (u16, String) {
        self.request_with_headers(method, path, token, body, &[])
    }

    fn request_with_headers(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
        headers: &[(&str, &str)],
    ) -> (u16, String) {
        let mut stream = TcpStream::connect_timeout(&self.address, Duration::from_secs(3)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let body = body.map(|body| body.to_string()).unwrap_or_default();
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: {}\r\n",
            body.len(),
        );
        if let Some(token) = token {
            request.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        if !body.is_empty() {
            request.push_str("Content-Type: application/json\r\n");
        }
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(&body);
        if let Err(error) = stream.write_all(request.as_bytes())
            && !matches!(
                error.kind(),
                std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
            )
        {
            panic!("failed to write request: {error}");
        }
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => raw.extend_from_slice(&chunk[..n]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error)
                    if error.kind() == std::io::ErrorKind::ConnectionReset
                        && has_complete_http_response(&raw) =>
                {
                    break;
                }
                Err(error) => panic!("failed to read response: {error}"),
            }
        }
        let response = String::from_utf8(raw).unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        (
            headers.split_whitespace().nth(1).unwrap().parse().unwrap(),
            body.into(),
        )
    }

    fn json(&self, method: &str, path: &str, body: Option<Value>, expect: u16) -> Value {
        let (status, response) = self.request(method, path, Some(TOKEN), body);
        assert_eq!(status, expect, "{method} {path}: {response}");
        serde_json::from_str(&response).unwrap()
    }

    fn sync(&self, member: &str, snapshots: Vec<Value>, events: Vec<Value>) -> Value {
        self.json(
            "POST",
            "/api/v1/sync",
            Some(upload(member, snapshots, events)),
            200,
        )
    }

    fn summary(&self) -> Value {
        self.json("GET", "/api/v1/summary", None, 200)
    }

    fn db(&self) -> Connection {
        Connection::open(self.dir.join("family_usage.sqlite3")).unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
        fs::remove_dir_all(&self.dir).unwrap();
    }
}

fn has_complete_http_response(raw: &[u8]) -> bool {
    let Some(header_end) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
        return false;
    };
    let Ok(headers) = std::str::from_utf8(&raw[..header_end]) else {
        return false;
    };
    let body = &raw[header_end + 4..];
    for line in headers.lines().skip(1) {
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
            && let Ok(expected) = value.trim().parse::<usize>()
        {
            return body.len() >= expected;
        }
    }
    !headers.is_empty()
}

fn upload(member: &str, snapshots: Vec<Value>, events: Vec<Value>) -> Value {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    member.hash(&mut hash);
    let member_id = format!("usr_{:016x}", hash.finish());
    json!({
        "client_utc": "2026-11-28T15:30:00.000Z",
        "client_version": "0.1.0",
        "sync_reason": "manual",
        "client_pricing_version": 1,
        "member": {
            "member_id": member_id,
            "display_name": member,
            "identity_source": "account_email_hash",
            "device_id": "dev_9f8e7d6c5b4a",
            "client_kind": "ide",
            "tier_name": "Google AI Pro"
        },
        "quota_snapshots": snapshots,
        "events": events
    })
}

fn snapshot(
    pool: &str,
    observed: &str,
    next: Option<&str>,
    remaining: f64,
    confidence: u8,
) -> Value {
    json!({
        "pool_id": pool,
        "observed_at": observed,
        "remaining_fraction": remaining,
        "next_reset_at": next,
        "last_reset_at": null,
        "reset_source": if confidence == 3 { "transition_anchor" } else { "next_reset_minus_7d" },
        "reset_confidence": confidence
    })
}

fn gemini(observed: &str, next: &str, remaining: f64, confidence: u8) -> Value {
    snapshot("gemini", observed, Some(next), remaining, confidence)
}

fn event(step: i64, occurred: &str, output: i64) -> Value {
    json!({
        "conv_id_hash": "c_0123456789abcdef0123",
        "step_index": step,
        "occurred_at": occurred,
        "pool_id": "gemini",
        "model_name": "Gemini 4 Neon",
        "pricing_profile_key": "gpt",
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": output,
        "client_cost_usd": 0.25,
        "client_input_usd": 0,
        "client_cache_read_usd": 0,
        "client_output_usd": 0.25
    })
}

fn pool(response: &Value) -> &Value {
    &response["summary"]["pools"]["gemini"]
}

fn close_to(value: &Value, expected: f64) {
    let value = value.as_f64().unwrap();
    assert!(
        (value - expected).abs() < 1e-9,
        "expected {expected}, got {value}"
    );
}

fn cycle_id(response: &Value) -> i64 {
    pool(response)["cycle_id"].as_i64().unwrap()
}

fn history(server: &Server, id: i64) -> Value {
    server.json("GET", &format!("/api/v1/history/{id}"), None, 200)
}

fn model(key: &str, usd: f64) -> Value {
    json!({
        "key": key,
        "label": "Test model",
        "pool_id": "gemini",
        "patterns": ["neon"],
        "input_per_1m": 3,
        "cache_read_per_1m": 0.15,
        "output_per_1m": usd
    })
}

#[test]
fn auth_health_dashboard_and_empty_summary() {
    let server = Server::new();
    let (health_status, health) = server.request("GET", "/health", None, None);
    assert_eq!(health_status, 200);
    let health: Value = serde_json::from_str(&health).unwrap();
    assert_eq!(health["service"], "agy-family-usage-server");
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));
    assert!(health["utc_now"].as_str().unwrap().ends_with('Z'));
    let (root_status, html) = server.request("GET", "/", None, None);
    assert_eq!(root_status, 200);
    for text in [
        "Antigravity 家庭用量",
        "历史周记录",
        "localStorage",
        "tabular-nums",
        "已追踪占比",
        "单价与周基准仅支持在服务端本机修改，此处仅作只读展示。",
    ] {
        assert!(html.contains(text), "missing {text}");
    }
    for path in [
        "/api/v1/summary",
        "/api/v1/config",
        "/api/v1/history/1",
        "/api/v1/unknown",
    ] {
        let (status, body) = server.request("GET", path, None, None);
        assert_eq!(status, 401, "{path}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({
                "error": "unauthorized",
                "message": "Invalid or missing group token"
            })
        );
    }
    for token in ["wrong", "test-group-tokem", "test-group-token-longer"] {
        assert_eq!(
            server
                .request("GET", "/api/v1/summary", Some(token), None)
                .0,
            401
        );
    }
    let summary = server.summary();
    close_to(&summary["pricing_config"]["usd_to_cny"], 6.66);
    for pool in ["gemini", "claude_gpt"] {
        let pool = &summary["summary"]["pools"][pool];
        assert!(pool["cycle_id"].is_null());
        assert!(pool["next_reset_at"].is_null() && pool["last_reset_at"].is_null());
        assert_eq!(pool["members"], json!([]));
        assert_eq!(pool["by_model"], json!([]));
        close_to(&pool["benchmark_usd"], 120.0);
    }
    let rates = &summary["pricing_config"]["models"];
    assert_eq!(
        rates
            .as_array()
            .unwrap()
            .iter()
            .map(|model| model["key"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "gemini-4-carbon",
            "gemini-4-argon",
            "gemini-4-neon",
            "gemini-4-hydrogen",
            "gemini-3.8-flash",
            "gemini-pro",
            "gemini-flash",
            "claude-opus",
            "claude-sonnet",
            "gpt",
            "default"
        ]
    );
}

#[test]
fn token_is_required_and_dev_flag_offers_explicit_fallback() {
    let result = Command::new(BINARY)
        .env_remove("FAMILY_USAGE_TOKEN")
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(
        String::from_utf8(result.stderr)
            .unwrap()
            .contains("FAMILY_USAGE_TOKEN")
    );
    let server = Server::new();
    let (mut process, address, _stderr) = Server::start(
        &server.dir,
        SocketAddr::new(server.address.ip(), 0),
        &["--token=", "--allow-insecure-dev-token"],
    );
    let mut client = TcpStream::connect(address).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let result = (|| -> std::io::Result<String> {
        write!(
            client,
            "GET /api/v1/config HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer dev-token\r\nConnection: close\r\n\r\n"
        )?;
        let mut reply = String::new();
        client.read_to_string(&mut reply)?;
        Ok(reply)
    })();
    process.kill().unwrap();
    process.wait().unwrap();
    assert!(result.unwrap().starts_with("HTTP/1.1 200"));
}

#[test]
fn duplicate_upserts_are_idempotent_and_dont_store_private_fields() {
    let server = Server::new();
    let quota = gemini(BEFORE, RESET, 0.45, 2);
    let mut event = event(4, BEFORE, 2_400);
    event["input_tokens"] = json!(12_000);
    event["cache_read_tokens"] = json!(180_000);
    event["prompt"] = json!("transcript-private-text");
    event["workspace_path"] = json!("/private/local/path");
    let first = server.sync("Alice", vec![quota.clone()], vec![event.clone()]);
    assert_eq!(first["ingest"]["inserted_events"], 1);
    close_to(&pool(&first)["tracked_cost_usd"], 0.099);
    close_to(&pool(&first)["tracked_cost_cny"], 0.65934);
    let repeated = server.sync("Alice", vec![quota], vec![event.clone()]);
    assert_eq!(repeated["ingest"]["inserted_events"], 0);
    assert_eq!(repeated["ingest"]["updated_events"], 0);
    assert_eq!(pool(&repeated)["members"][0]["event_count"], 1);
    assert_eq!(
        pool(&repeated)["by_model"][0]["pricing_profile_key"],
        "gemini-4-neon"
    );
    close_to(&pool(&repeated)["by_model"][0]["cache_read_per_1m"], 0.15);
    close_to(
        &pool(&repeated)["members"][0]["client_reported_cost_usd"],
        0.25,
    );

    event["output_tokens"] = json!(3_000);
    let updated = server.sync("Alice", vec![], vec![event]);
    assert_eq!(updated["ingest"]["updated_events"], 1);
    close_to(&pool(&updated)["tracked_cost_usd"], 0.108);
    let db = server.db();
    let stored: (i64, String) = db
        .query_row(
            "SELECT COUNT(*), pricing_profile_key FROM usage_events",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored, (1, "gemini-4-neon".into()));
    assert_eq!(
        db.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    let wal = fs::read(server.dir.join("family_usage.sqlite3-wal")).unwrap();
    let wal = String::from_utf8_lossy(&wal);
    assert!(!wal.contains("transcript-private-text") && !wal.contains("/private/local/path"));

    let mut invalid = upload("raw@example.com", vec![], vec![]);
    server.json("POST", "/api/v1/sync", Some(invalid.clone()), 400);
    invalid["member"]["member_id"] = json!("usr_other");
    server.json("POST", "/api/v1/sync", Some(invalid), 400);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM members", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn next_reset_consensus_uses_reporters_and_transition_anchors() {
    let server = Server::new();
    let first = server.sync(
        "Alice",
        vec![
            gemini(BEFORE, RESET, 0.45, 2),
            snapshot("claude_gpt", BEFORE, Some("2026-12-04T10:00:00Z"), 0.8, 2),
        ],
        vec![],
    );
    assert_eq!(pool(&first)["last_reset_at"], START);
    let second = server.sync(
        "Bob",
        vec![gemini(
            "2026-11-28T16:00:00Z",
            "2026-12-03T07:08:00Z",
            0.40,
            2,
        )],
        vec![],
    );
    assert_eq!(pool(&second)["next_reset_at"], "2026-12-03T07:04:00Z");
    assert_eq!(pool(&second)["last_reset_at"], "2026-11-26T07:04:00Z");
    assert_eq!(pool(&second)["reset_reporters"], 2);
    let third = server.sync(
        "Chao",
        vec![gemini(
            "2026-11-28T15:59:00Z",
            "2026-12-03T07:02:00Z",
            0.79,
            3,
        )],
        vec![],
    );
    assert_eq!(pool(&third)["reset_confidence"], 3);
    assert_eq!(pool(&third)["next_reset_at"], "2026-12-03T07:02:00Z");
    close_to(&pool(&third)["official_remaining_fraction"], 0.40);
    let fourth = server.sync(
        "Dan",
        vec![gemini(
            "2026-11-28T16:00:00Z",
            "2026-12-03T07:06:00Z",
            0.39,
            3,
        )],
        vec![],
    );
    assert_eq!(pool(&fourth)["next_reset_at"], "2026-12-03T07:04:00Z");
    assert_eq!(pool(&fourth)["reset_reporters"], 4);
    close_to(&pool(&fourth)["official_remaining_fraction"], 0.39);
    assert_eq!(cycle_id(&fourth), cycle_id(&first));
    assert_eq!(
        fourth["summary"]["pools"]["claude_gpt"]["next_reset_at"],
        "2026-12-04T10:00:00Z"
    );
    // A report exactly at the positive tolerance boundary stays in the same cycle.
    let boundary = server.sync(
        "Eve",
        vec![gemini(
            "2026-11-28T16:01:00Z",
            "2026-12-03T07:14:00Z",
            0.38,
            2,
        )],
        vec![],
    );
    assert_eq!(cycle_id(&boundary), cycle_id(&first));
    assert_eq!(pool(&boundary)["reset_reporters"], 5);
}

#[test]
fn consecutive_cycles_chain_archive_and_route_delayed_events() {
    let server = Server::new();
    let first = server.sync(
        "Alice",
        vec![
            gemini(BEFORE, RESET, 0.27, 2),
            snapshot("claude_gpt", BEFORE, Some("2026-12-04T10:00:00Z"), 0.8, 2),
        ],
        vec![event(1, BEFORE, 1_000_000)],
    );
    let previous_id = cycle_id(&first);
    let new_snapshot = gemini("2026-12-03T12:00:00Z", "2026-12-10T07:07:00Z", 0.95, 3);
    let opened = server.sync(
        "Alice",
        vec![new_snapshot],
        vec![event(2, RESET, 2_000_000)],
    );
    assert_ne!(cycle_id(&opened), previous_id);
    assert_eq!(pool(&opened)["last_reset_at"], RESET);
    assert_eq!(pool(&opened)["next_reset_at"], "2026-12-10T07:07:00Z");
    close_to(&pool(&opened)["tracked_cost_usd"], 30.0);
    assert_eq!(
        opened["summary"]["pools"]["claude_gpt"]["cycle_id"],
        first["summary"]["pools"]["claude_gpt"]["cycle_id"]
    );

    let before = history(&server, previous_id);
    assert_eq!(before["next_reset_at"], pool(&opened)["last_reset_at"]);
    assert_eq!(before["status"], "archived");
    let base = format!("gemini_2026-11-26_to_2026-12-03_c{previous_id}");
    let json_path = server.dir.join("history").join(format!("{base}.json"));
    let md_path = server.dir.join("history").join(format!("{base}.md"));
    assert_eq!(
        before["archive_json_path"].as_str().unwrap(),
        json_path.to_str().unwrap()
    );
    assert_eq!(
        before["archive_md_path"].as_str().unwrap(),
        md_path.to_str().unwrap()
    );
    close_to(&before["tracked_cost_usd"], 15.0);
    assert!(fs::read_to_string(&md_path).unwrap().contains("未归因"));

    let delayed = server.sync(
        "Bob",
        vec![gemini("2026-12-03T12:01:00Z", SECOND_RESET, 0.94, 3)],
        vec![
            event(3, "2026-12-03T06:59:59Z", 3_000_000),
            event(4, "2026-11-01T00:00:00Z", 4_000_000),
        ],
    );
    assert_eq!(delayed["ingest"]["archived_cycle_events"], 1);
    assert_eq!(delayed["ingest"]["out_of_range_events"], 1);
    assert_eq!(pool(&delayed)["last_reset_at"], RESET);
    assert_eq!(pool(&delayed)["next_reset_at"], "2026-12-10T07:03:30Z");
    close_to(&pool(&server.summary())["tracked_cost_usd"], 30.0);
    close_to(&history(&server, previous_id)["tracked_cost_usd"], 60.0);
    let archived_json: Value = serde_json::from_slice(&fs::read(&json_path).unwrap()).unwrap();
    close_to(&archived_json["tracked_cost_usd"], 60.0);
    assert!(fs::read_to_string(&md_path).unwrap().contains("Bob"));
    let frozen: f64 = server
        .db()
        .query_row(
            "SELECT SUM(cost_usd) FROM cycle_member_archives WHERE cycle_id = ?1",
            [previous_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(frozen, 60.0);
    assert_eq!(
        server.json("GET", "/api/v1/history?pool=claude_gpt", None, 200)["cycles"],
        json!([])
    );
    let list = server.json("GET", "/api/v1/history?pool=gemini&limit=1", None, 200);
    assert_eq!(list["cycles"][0]["cycle_id"], previous_id);
    assert_eq!(list["cycles"][0]["member_count"], 2);
}

#[test]
fn early_reset_truncates_archive_and_splits_new_and_existing_events_at_boundary() {
    let server = Server::new();
    let boundary = "2026-11-29T07:00:00Z";
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.42, 2)],
        vec![
            event(1, "2026-11-29T06:59:59Z", 1_000_000),
            event(2, boundary, 2_000_000),
        ],
    );
    let previous_id = cycle_id(&first);
    let reset = server.sync(
        "Alice",
        vec![gemini(
            "2026-11-29T07:02:00Z",
            "2026-12-06T07:00:00Z",
            0.97,
            3,
        )],
        vec![
            event(3, "2026-11-29T06:58:00Z", 3_000_000),
            event(4, "2026-11-29T07:01:00Z", 4_000_000),
        ],
    );
    assert_eq!(reset["ingest"]["archived_cycle_events"], 1);
    assert_eq!(pool(&reset)["last_reset_at"], boundary);
    assert_eq!(pool(&reset)["next_reset_at"], "2026-12-06T07:00:00Z");
    close_to(&pool(&reset)["tracked_cost_usd"], 90.0);
    let archived = history(&server, previous_id);
    assert_eq!(archived["next_reset_at"], boundary);
    assert_eq!(archived["last_reset_at"], START);
    close_to(&archived["tracked_cost_usd"], 60.0);
    let archived_path = archived["archive_json_path"].as_str().unwrap();
    assert!(archived_path.contains("gemini_2026-11-26_to_2026-11-29"));
    assert!(std::path::Path::new(archived_path).is_file());
    let refined = server.sync(
        "Bob",
        vec![gemini(
            "2026-11-29T08:00:00Z",
            "2026-12-06T07:04:00Z",
            0.96,
            3,
        )],
        vec![],
    );
    assert_eq!(pool(&refined)["last_reset_at"], boundary);
    assert_eq!(pool(&refined)["next_reset_at"], "2026-12-06T07:02:00Z");
}

#[test]
fn a_multi_week_gap_starts_a_full_week_and_ignores_gap_events() {
    let server = Server::new();
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.6, 2)],
        vec![event(1, "2026-12-05T07:00:00Z", 1_000_000)],
    );
    let response = server.sync(
        "Alice",
        vec![gemini(
            "2026-12-20T09:00:00Z",
            "2026-12-24T07:00:00Z",
            0.9,
            2,
        )],
        vec![
            event(1, "2026-12-05T07:00:00Z", 1_000_000),
            event(2, "2026-12-19T07:00:00Z", 2_000_000),
        ],
    );
    assert_eq!(response["ingest"]["out_of_range_events"], 1);
    assert_eq!(pool(&response)["last_reset_at"], "2026-12-17T07:00:00Z");
    let closing = history(&server, cycle_id(&first));
    assert_eq!(closing["next_reset_at"], RESET);
    close_to(&closing["tracked_cost_usd"], 0.0);
    close_to(&pool(&response)["tracked_cost_usd"], 30.0);
}

#[test]
fn transition_at_full_quota_can_start_with_an_estimated_reset() {
    let server = Server::new();
    let previous = server.sync("Alice", vec![gemini(BEFORE, RESET, 0.83, 2)], vec![]);
    let provisional = snapshot("gemini", "2026-12-03T08:00:00Z", None, 1.0, 3);
    let new = server.sync("Alice", vec![provisional], vec![]);
    assert_ne!(cycle_id(&new), cycle_id(&previous));
    assert_eq!(pool(&new)["last_reset_at"], RESET);
    assert_eq!(pool(&new)["next_reset_at"], "2026-12-10T08:00:00Z");
    let official = server.sync(
        "Bob",
        vec![gemini("2026-12-03T11:00:00Z", SECOND_RESET, 0.98, 2)],
        vec![],
    );
    assert_eq!(cycle_id(&official), cycle_id(&new));
    assert_eq!(pool(&official)["last_reset_at"], RESET);
    assert_eq!(pool(&official)["next_reset_at"], SECOND_RESET);
    assert_eq!(
        server.json("GET", "/api/v1/history", None, 200)["cycles"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn mid_week_quota_refill_keeps_deadline_splits_events_and_prevents_double_split() {
    let server = Server::new();
    let refill_at = "2026-11-30T10:00:00Z";
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.25, 2)],
        vec![
            event(1, "2026-11-30T09:59:59Z", 1_000_000),
            event(2, refill_at, 2_000_000),
        ],
    );
    let first_id = cycle_id(&first);

    // Mid-week quota refill: remaining jumps 0.25 -> 1.0 while next_reset_at stays RESET.
    let refilled = server.sync(
        "Alice",
        vec![gemini(refill_at, RESET, 1.0, 3)],
        vec![
            event(3, "2026-11-30T09:58:00Z", 3_000_000),
            event(4, "2026-11-30T10:05:00Z", 4_000_000),
        ],
    );
    let refill_cycle_id = cycle_id(&refilled);
    assert_ne!(refill_cycle_id, first_id);
    assert_eq!(refilled["ingest"]["archived_cycle_events"], 1);
    assert_eq!(pool(&refilled)["last_reset_at"], refill_at);
    assert_eq!(pool(&refilled)["next_reset_at"], RESET);
    close_to(&pool(&refilled)["official_remaining_fraction"], 1.0);
    close_to(&pool(&refilled)["tracked_cost_usd"], 90.0);

    let archived_first = history(&server, first_id);
    assert_eq!(archived_first["status"], "archived");
    assert_eq!(archived_first["last_reset_at"], START);
    assert_eq!(archived_first["next_reset_at"], refill_at);
    close_to(&archived_first["tracked_cost_usd"], 60.0);
    assert!(
        std::path::Path::new(archived_first["archive_json_path"].as_str().unwrap()).is_file()
    );

    // Stale pre-refill snapshot (observed < refill_at) is ignored and must not pollute reports.
    let stale = server.sync(
        "Charlie",
        vec![gemini(
            "2026-11-30T09:30:00Z",
            "2026-12-03T07:06:00Z",
            0.20,
            3,
        )],
        vec![event(5, "2026-11-30T09:00:00Z", 1_000_000)],
    );
    assert_eq!(cycle_id(&stale), refill_cycle_id);
    assert_eq!(pool(&stale)["last_reset_at"], refill_at);
    assert_eq!(pool(&stale)["next_reset_at"], RESET);
    assert_eq!(pool(&stale)["reset_reporters"], 1);
    close_to(&pool(&stale)["official_remaining_fraction"], 1.0);
    assert_eq!(stale["ingest"]["archived_cycle_events"], 1);
    close_to(&history(&server, first_id)["tracked_cost_usd"], 75.0);

    // Subsequent same-cycle sync preserves last_reset_at = refill_at.
    let same_cycle = server.sync(
        "Alice",
        vec![gemini("2026-11-30T10:10:00Z", RESET, 0.98, 2)],
        vec![],
    );
    assert_eq!(cycle_id(&same_cycle), refill_cycle_id);
    assert_eq!(pool(&same_cycle)["last_reset_at"], refill_at);
    assert_eq!(pool(&same_cycle)["next_reset_at"], RESET);

    // Second member comes online 20 minutes later with 0.95 / confidence=3: no double split.
    let second_member = server.sync(
        "Bob",
        vec![gemini("2026-11-30T10:20:00Z", RESET, 0.95, 3)],
        vec![event(6, "2026-11-30T10:15:00Z", 1_000_000)],
    );
    assert_eq!(cycle_id(&second_member), refill_cycle_id);
    assert_eq!(pool(&second_member)["last_reset_at"], refill_at);
    assert_eq!(pool(&second_member)["next_reset_at"], RESET);
    assert_eq!(pool(&second_member)["reset_reporters"], 2);
    close_to(&pool(&second_member)["official_remaining_fraction"], 0.95);
    close_to(&pool(&second_member)["tracked_cost_usd"], 105.0);

    // Normal weekly rollover at RESET opens [RESET, SECOND_RESET] and archives [refill_at, RESET].
    let rolled = server.sync(
        "Alice",
        vec![gemini("2026-12-03T08:00:00Z", SECOND_RESET, 0.99, 3)],
        vec![event(7, RESET, 1_000_000)],
    );
    assert_ne!(cycle_id(&rolled), refill_cycle_id);
    assert_eq!(pool(&rolled)["last_reset_at"], RESET);
    assert_eq!(pool(&rolled)["next_reset_at"], SECOND_RESET);
    close_to(&pool(&rolled)["tracked_cost_usd"], 15.0);

    let archived_second = history(&server, refill_cycle_id);
    assert_eq!(archived_second["last_reset_at"], refill_at);
    assert_eq!(archived_second["next_reset_at"], RESET);
    close_to(&archived_second["tracked_cost_usd"], 105.0);
}

#[test]
fn cold_start_small_refill_with_confidence_2_splits_cycle_without_double_split() {
    let server = Server::new();
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.90, 2)],
        vec![event(1, BEFORE, 1_000_000)],
    );
    let first_id = cycle_id(&first);

    // Cold-start member (confidence = 2) syncs first after small refill 0.90 -> 1.00.
    let anchor = "2026-11-30T12:00:00Z";
    let mut cold_refill = gemini("2026-11-30T12:05:00Z", RESET, 1.0, 2);
    cold_refill["last_reset_at"] = json!(anchor);
    let refilled = server.sync(
        "Bob",
        vec![cold_refill],
        vec![event(2, "2026-11-30T12:02:00Z", 2_000_000)],
    );
    let refill_cycle_id = cycle_id(&refilled);
    assert_ne!(refill_cycle_id, first_id);
    assert_eq!(pool(&refilled)["last_reset_at"], anchor);
    assert_eq!(pool(&refilled)["next_reset_at"], RESET);
    assert_eq!(pool(&refilled)["reset_confidence"], 2);
    close_to(&pool(&refilled)["official_remaining_fraction"], 1.0);
    close_to(&pool(&refilled)["tracked_cost_usd"], 30.0);

    let archived = history(&server, first_id);
    assert_eq!(archived["last_reset_at"], START);
    assert_eq!(archived["next_reset_at"], anchor);
    close_to(&archived["tracked_cost_usd"], 15.0);

    // Original member later reports 0.95 / confidence = 3: stays in the refilled cycle.
    let followup = server.sync(
        "Alice",
        vec![gemini("2026-11-30T12:25:00Z", RESET, 0.95, 3)],
        vec![],
    );
    assert_eq!(cycle_id(&followup), refill_cycle_id);
    assert_eq!(pool(&followup)["last_reset_at"], anchor);
    assert_eq!(pool(&followup)["next_reset_at"], RESET);
    assert_eq!(pool(&followup)["reset_confidence"], 3);
    assert_eq!(pool(&followup)["reset_reporters"], 2);
    close_to(&pool(&followup)["official_remaining_fraction"], 0.95);
}

#[test]
fn usage_math_distinguishes_benchmark_normalized_and_unattributed() {
    let server = Server::new();
    let quota = gemini(BEFORE, RESET, 0.40, 2);
    let empty = server.sync("Alice", vec![quota.clone()], vec![]);
    close_to(&pool(&empty)["unattributed_pct"], 60.0);
    close_to(&pool(&empty)["unattributed_cost_usd"], 72.0);
    assert!(pool(&empty)["implied_full_usd"].is_null());
    let low = server.sync("Alice", vec![], vec![event(1, BEFORE, 2_000_000)]);
    close_to(&pool(&low)["unattributed_pct"], 35.0);
    close_to(&pool(&low)["unattributed_cost_usd"], 42.0);
    close_to(&pool(&low)["unattributed_cost_cny"], 279.72);
    close_to(&pool(&low)["implied_full_usd"], 50.0);
    close_to(
        &low["summary"]["overall"]["members"][0]["by_pool"]["gemini"]["relative_share_pct"],
        100.0,
    );
    let high = server.sync("Bob", vec![], vec![event(2, BEFORE, 8_000_000)]);
    close_to(&pool(&high)["tracked_benchmark_pct"], 125.0);
    close_to(&pool(&high)["unattributed_pct"], 0.0);
    close_to(&pool(&high)["members"][0]["normalized_share_pct"], 48.0);
    close_to(&pool(&high)["members"][1]["normalized_share_pct"], 12.0);
    close_to(&pool(&high)["members"][0]["relative_share_pct"], 80.0);
    let overall_members = high["summary"]["overall"]["members"].as_array().unwrap();
    for (member, name, share) in [
        (&overall_members[0], "Bob", 80.0),
        (&overall_members[1], "Alice", 20.0),
    ] {
        assert_eq!(member["display_name"], name);
        close_to(&member["by_pool"]["gemini"]["relative_share_pct"], share);
    }
    let total_share: f64 = overall_members
        .iter()
        .map(|member| {
            member["by_pool"]["gemini"]["relative_share_pct"]
                .as_f64()
                .unwrap()
        })
        .sum();
    close_to(&json!(total_share), 100.0);
    close_to(&high["summary"]["overall"]["combined_benchmark_pct"], 125.0);
    let mut claude_event = event(3, BEFORE, 1_000_000);
    claude_event["pool_id"] = json!("claude_gpt");
    claude_event["model_name"] = json!("Claude Opus");
    let below_threshold = server.sync(
        "Alice",
        vec![
            gemini(BEFORE, RESET, 0.9975, 2),
            snapshot("claude_gpt", BEFORE, Some(RESET), 0.5, 2),
        ],
        vec![claude_event],
    );
    assert!(pool(&below_threshold)["implied_full_usd"].is_null());
    let alice = below_threshold["summary"]["overall"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["display_name"] == "Alice")
        .unwrap();
    close_to(&alice["by_pool"]["gemini"]["relative_share_pct"], 20.0);
    close_to(&alice["by_pool"]["claude_gpt"]["relative_share_pct"], 100.0);
}

fn config_writes() -> [(&'static str, Value); 3] {
    [
        ("/api/v1/config", json!({"usd_to_cny": 9})),
        (
            "/api/v1/config/pricing",
            json!({"models": [model("neon", 30.0)]}),
        ),
        (
            "/api/v1/config/quota-budget",
            json!({"weekly_quota_usd": {"gemini": 40, "claude_gpt": 90}}),
        ),
    ]
}

fn assert_config_writes_forbidden(server: &Server, headers: &[(&str, &str)]) {
    let before = server.summary();
    for (path, body) in config_writes() {
        let (status, response) =
            server.request_with_headers("PUT", path, Some(TOKEN), Some(body), headers);
        assert_eq!(status, 403, "{path} with {headers:?}: {response}");
        assert_eq!(
            serde_json::from_str::<Value>(&response).unwrap(),
            json!({
                "error": "forbidden",
                "message": "Pricing and quota benchmarks can only be modified locally on the server host"
            })
        );
    }
    assert_eq!(server.summary(), before);
    let stored: String = server
        .db()
        .query_row(
            "SELECT value_json FROM server_config WHERE key = 'pricing_config'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&stored).unwrap(),
        before["pricing_config"]
    );
}

#[test]
fn local_config_writes_reject_forwarding_headers_and_require_bearer_auth() {
    let server = Server::new();
    for header in [
        ("X-Forwarded-For", "127.0.0.1"),
        ("Forwarded", "for=127.0.0.1"),
        ("X-Real-IP", ""),
        ("CF-Connecting-IP", "127.0.0.1"),
        ("True-Client-IP", "127.0.0.1"),
    ] {
        assert_config_writes_forbidden(&server, &[header]);
    }
    for (path, body) in config_writes() {
        for token in [None, Some("wrong")] {
            assert_eq!(
                server.request("PUT", path, token, Some(body.clone())).0,
                401,
                "{path}"
            );
        }
    }
}

#[test]
fn non_loopback_peers_can_sync_and_read_but_cannot_write_config() {
    // Resolve the local network interface using the all-hosts multicast route without sending a packet.
    let probe = UdpSocket::bind("0.0.0.0:0").unwrap();
    if probe.connect("224.0.0.1:9").is_err() {
        eprintln!("Skipping TCP integration check: no non-loopback route");
        return;
    }
    let ip = probe.local_addr().unwrap().ip();
    assert!(!ip.is_loopback() && !ip.is_unspecified());
    let server = Server::bind(SocketAddr::new(ip, 0));
    let first = server.sync("Alice", vec![gemini(BEFORE, RESET, 0.5, 2)], vec![]);
    let id = cycle_id(&first);
    let next = server.sync(
        "Alice",
        vec![gemini("2026-12-03T08:00:00Z", SECOND_RESET, 0.95, 3)],
        vec![],
    );
    assert_ne!(cycle_id(&next), id);
    assert_config_writes_forbidden(&server, &[]);
    server.json("GET", "/api/v1/config", None, 200);
    server.json("GET", "/api/v1/history", None, 200);
    assert_eq!(history(&server, id)["cycle_id"], id);
    server.json("POST", &format!("/api/v1/history/{id}/export"), None, 200);
}

#[test]
fn config_puts_validate_reprice_and_survive_restart() {
    let mut server = Server::new();
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.5, 2)],
        vec![event(1, BEFORE, 1_000_000)],
    );
    let id = cycle_id(&first);
    close_to(&pool(&first)["tracked_cost_usd"], 15.0);
    let new_pricing = server.json(
        "PUT",
        "/api/v1/config/pricing",
        Some(json!({
            "usd_to_cny": 8.0, "models": [model("custom-neon", 20.0)]
        })),
        200,
    );
    assert_eq!(new_pricing["pricing_config"]["version"], 2);
    assert_eq!(new_pricing["pricing_config"]["models"][1]["key"], "default");
    let hot = server.summary();
    assert_eq!(hot, new_pricing);
    close_to(&pool(&hot)["tracked_cost_cny"], 160.0);
    close_to(&pool(&hot)["by_model"][0]["output_per_1m"], 20.0);
    close_to(&pool(&hot)["members"][0]["by_model"][0]["cost_usd"], 20.0);

    let budgets = server.json(
        "PUT",
        "/api/v1/config/quota-budget",
        Some(json!({
            "weekly_quota_usd": {"gemini": 40, "claude_gpt": 90},
            "plan_hint": "Updated plan"
        })),
        200,
    );
    assert_eq!(budgets["pricing_config"]["version"], 3);
    assert_eq!(cycle_id(&budgets), id);
    let hot = server.summary();
    assert_eq!(hot, budgets);
    close_to(&pool(&hot)["tracked_benchmark_pct"], 50.0);
    close_to(
        &hot["summary"]["pools"]["claude_gpt"]["benchmark_usd"],
        90.0,
    );

    let combined = server.json(
        "PUT",
        "/api/v1/config",
        Some(json!({
            "usd_to_cny": 9, "reset_tolerance_sec": 120
        })),
        200,
    );
    assert_eq!(combined["pricing_config"]["version"], 4);
    close_to(&pool(&combined)["tracked_cost_cny"], 180.0);
    assert_eq!(server.summary(), combined);
    assert_eq!(
        server.json("GET", "/api/v1/config", None, 200)["pricing_config"],
        combined["pricing_config"],
    );

    for body in [
        json!({"models": []}),
        json!({"models": [model("neon", -1.0)]}),
        json!({"models": [model("neon", 1.0), model("neon", 2.0)]}),
        json!({"models": [model("neon", 1.0)], "usd_to_cny": 0}),
        json!({"models": [model("neon", 1.0)], "usd_to_cny": null}),
        json!({"models": [{"key":"neon", "pool_id": "argon", "label": "x", "patterns": [], "input_per_1m": 2,
            "output_per_1m": 2, "cache_read_per_1m": 2}]}),
    ] {
        server.json("PUT", "/api/v1/config/pricing", Some(body), 400);
    }
    for body in [
        json!({"weekly_quota_usd": {"gemini": 0, "claude_gpt": 1}}),
        json!({"weekly_quota_usd": {"gemini": 1, "claude_gpt": -1}}),
        json!({"weekly_quota_usd": {"gemini": 1}}),
    ] {
        server.json("PUT", "/api/v1/config/quota-budget", Some(body), 400);
    }
    for tolerance in [59, 7201] {
        server.json(
            "PUT",
            "/api/v1/config",
            Some(json!({"reset_tolerance_sec": tolerance})),
            400,
        );
    }
    let (status, _) = server.request(
        "PUT",
        "/api/v1/config",
        Some(TOKEN),
        Some(json!({"invalid": 1})),
    );
    assert_eq!(status, 400);

    server.restart(&[
        "--gemini-weekly-usd",
        "333",
        "--claude-weekly-usd",
        "321",
        "--usd-to-cny",
        "10",
    ]);
    let after = server.json("GET", "/api/v1/config", None, 200);
    assert_eq!(after["pricing_config"], combined["pricing_config"]);
    close_to(&pool(&server.summary())["benchmark_usd"], 40.0);
    close_to(&pool(&server.summary())["tracked_cost_cny"], 180.0);
}

#[test]
fn export_writes_both_formats_for_active_and_archived_cycles() {
    let server = Server::new();
    let first = server.sync("Alice", vec![gemini(BEFORE, RESET, 0.3, 2)], vec![]);
    let id = cycle_id(&first);
    let empty = server.json(
        "POST",
        &format!("/api/v1/history/{id}/export?format=markdown"),
        None,
        200,
    );
    assert!(
        empty["markdown"]
            .as_str()
            .unwrap()
            .contains("| Alice | $0.00 | ¥0.00 | 0.00% | — |")
    );
    server.sync("Alice", vec![], vec![event(1, BEFORE, 800_000)]);
    let active = server.json(
        "POST",
        &format!("/api/v1/history/{id}/export?format=json"),
        None,
        200,
    );
    assert_eq!(active["cycle_id"], id);
    let markdown = active["markdown"].as_str().unwrap();
    assert!(markdown.contains("周基准占比 | 已追踪占比"));
    assert!(markdown.contains("| Alice | $12.00 | ¥79.92 | 10.00% | 100.00% |"));
    let json_path = active["json_path"].as_str().unwrap();
    let markdown_path = active["markdown_path"].as_str().unwrap();
    let archived: Value = serde_json::from_slice(&fs::read(json_path).unwrap()).unwrap();
    assert_eq!(archived["status"], "active");
    assert_eq!(
        fs::read_to_string(markdown_path).unwrap(),
        active["markdown"].as_str().unwrap()
    );
    assert_eq!(
        server.json("GET", "/api/v1/history?limit=0", None, 200)["cycles"],
        json!([])
    );

    server.sync(
        "Alice",
        vec![gemini("2026-12-03T08:00:00Z", SECOND_RESET, 0.95, 3)],
        vec![],
    );
    server.json(
        "PUT",
        "/api/v1/config/pricing",
        Some(json!({
            "usd_to_cny": 9, "models": [model("neon", 30.0)]
        })),
        200,
    );
    server.sync("Bob", vec![], vec![event(1, BEFORE, 200_000)]);
    let frozen = history(&server, id);
    close_to(&frozen["tracked_cost_usd"], 15.0);
    close_to(&frozen["tracked_cost_cny"], 99.9);
    fs::remove_file(json_path).unwrap();
    fs::remove_file(markdown_path).unwrap();
    let archived = server.json(
        "POST",
        &format!("/api/v1/history/{id}/export?format=markdown"),
        None,
        200,
    );
    assert_eq!(archived["cycle_id"], id);
    assert_eq!(archived["json_path"], json_path);
    assert_eq!(archived["markdown_path"], markdown_path);
    let markdown = archived["markdown"].as_str().unwrap();
    assert!(markdown.contains("周基准占比 | 已追踪占比"));
    assert!(markdown.contains("| Bob | $3.00 | ¥19.98 | 2.50% | 20.00% |"));
    assert!(fs::metadata(json_path).is_ok());
    assert!(fs::metadata(markdown_path).is_ok());
    server.json("POST", "/api/v1/history/999/export", None, 404);
}

#[test]
fn nonweekly_data_is_ignored_and_non_utc_input_is_transactionally_rejected() {
    let server = Server::new();
    let initialized = server.sync(
        "Alice",
        vec![
            json!({"pool_id": "gemini-5h", "remaining_fraction": 100}),
            json!({"pool_id": "argon", "observed_at": "invalid"}),
            gemini(BEFORE, RESET, 0.6, 2),
        ],
        vec![json!({"pool_id": "5h"}), event(1, BEFORE, 1_000_000)],
    );
    assert_eq!(initialized["ingest"]["inserted_events"], 1);
    assert_eq!(pool(&initialized)["reset_reporters"], 1);
    let invalid = upload(
        "Bob",
        vec![],
        vec![
            event(2, BEFORE, 1_000_000),
            event(3, "2026-11-28T15:00:00+00:00", 1_000_000),
        ],
    );
    server.json("POST", "/api/v1/sync", Some(invalid), 400);
    close_to(&pool(&server.summary())["tracked_cost_usd"], 15.0);
    assert_eq!(
        server
            .db()
            .query_row("SELECT COUNT(*) FROM members", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn rollover_exports_recover_on_restart_after_filesystem_failure() {
    let mut server = Server::new();
    let first = server.sync(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.3, 2)],
        vec![event(1, BEFORE, 1_000_000)],
    );
    let old_id = cycle_id(&first);
    let history_dir = server.dir.join("history");
    fs::write(&history_dir, "temporarily blocks archive output").unwrap();
    server.json(
        "POST",
        "/api/v1/sync",
        Some(upload(
            "Alice",
            vec![gemini("2026-12-03T08:00:00Z", SECOND_RESET, 0.99, 3)],
            vec![event(2, RESET, 2_000_000)],
        )),
        500,
    );
    let new = server.summary();
    assert_ne!(cycle_id(&new), old_id);
    close_to(&pool(&new)["tracked_cost_usd"], 30.0);
    fs::remove_file(history_dir).unwrap();
    server.restart(&[]);
    assert_eq!(cycle_id(&server.summary()), cycle_id(&new));
    let detail = history(&server, old_id);
    close_to(&detail["tracked_cost_usd"], 15.0);
    for name in ["archive_json_path", "archive_md_path"] {
        assert!(std::path::Path::new(detail[name].as_str().unwrap()).is_file());
    }
}

#[test]
fn legacy_device_merge_is_guarded_and_idempotent() {
    let mut server = Server::new();
    let input = upload(
        "Alice",
        vec![gemini(BEFORE, RESET, 0.5, 2)],
        vec![event(1, BEFORE, 10)],
    );
    let account = input["member"]["member_id"].as_str().unwrap().to_owned();
    let account = account.as_str();
    let device = "dev_legacy_merge";
    server.json("POST", "/api/v1/sync", Some(input.clone()), 200);
    let mut anonymous = input;
    anonymous["member"]["member_id"] = json!(device);
    anonymous["member"]["identity_source"] = json!("device_id");
    server.json("POST", "/api/v1/sync", Some(anonymous), 400);
    server.stop();

    let db = server.db();
    db.execute(
        "INSERT INTO members SELECT ?1, 'Member', 'device_id', ?1, 'cli', tier_name,
                first_seen_at_ms, last_sync_at_ms FROM members WHERE member_id = ?2",
        [device, account],
    )
    .unwrap();
    for step in [1, 2] {
        db.execute(
            "INSERT INTO usage_events SELECT ?1, conv_id_hash, ?3, cycle_id, pool_id,
                    occurred_at_ms, model_name, pricing_profile_key, input_tokens,
                    cache_read_tokens, output_tokens, client_cost_usd, updated_at_ms
             FROM usage_events WHERE member_id = ?2 AND step_index = 1",
            rusqlite::params![device, account, step],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO cycle_reset_reports SELECT cycle_id, ?1, last_reset_at_ms,
                next_reset_at_ms, confidence, reported_at_ms FROM cycle_reset_reports WHERE member_id = ?2",
        [device, account],
    ).unwrap();

    let merge = |expected: &str, apply: bool| {
        let mut command = Command::new(BINARY);
        command
            .args(["merge-member", "--data-dir"])
            .arg(&server.dir)
            .args([
                "--device-id",
                device,
                "--account-id",
                account,
                "--expect-events",
                expected,
            ]);
        if apply {
            command.arg("--apply");
        }
        command.output().unwrap()
    };
    assert!(!merge("1", true).status.success());
    let dry_run = merge("2", false);
    assert!(dry_run.status.success(), "{dry_run:?}");
    let plan: Value = serde_json::from_slice(&dry_run.stdout).unwrap();
    assert_eq!(plan["move_events"], 1);
    assert_eq!(plan["duplicate_events"], 1);
    let count = |table: &str, owner: &str| {
        db.query_row(
            &format!("SELECT count(*) FROM {table} WHERE member_id = ?1"),
            [owner],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(count("usage_events", device), 2);
    let applied = merge("2", true);
    assert!(applied.status.success(), "{applied:?}");
    assert_eq!(count("usage_events", device), 0);
    assert_eq!(count("usage_events", account), 2);
    assert_eq!(count("cycle_reset_reports", account), 1);
    assert_eq!(count("members", device), 0);
    let repeated = merge("2", true);
    assert!(repeated.status.success(), "{repeated:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&repeated.stdout).unwrap()["already_merged"],
        true
    );
}
