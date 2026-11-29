use std::{collections::HashSet, sync::LazyLock};

use serde::{Deserialize, Deserializer, Serialize};

use crate::db::{now_ms, utc};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Pool {
    Gemini,
    ClaudeGpt,
}

impl Pool {
    pub const ALL: [Self; 2] = [Self::Gemini, Self::ClaudeGpt];

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|pool| pool.id() == value)
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Gemini => "gemini",
            Self::ClaudeGpt => "claude_gpt",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Gemini => "Gemini Models",
            Self::ClaudeGpt => "Claude & GPT",
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuotaBudget {
    pub gemini: f64,
    pub claude_gpt: f64,
}

impl QuotaBudget {
    pub fn get(self, pool: Pool) -> f64 {
        match pool {
            Pool::Gemini => self.gemini,
            Pool::ClaudeGpt => self.claude_gpt,
        }
    }

    fn validate(self) -> Result<(), String> {
        positive(self.gemini, "weekly_quota_usd.gemini")?;
        positive(self.claude_gpt, "weekly_quota_usd.claude_gpt")
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub key: String,
    pub label: String,
    pub pool_id: Pool,
    pub patterns: Vec<String>,
    pub input_per_1m: f64,
    pub cache_read_per_1m: f64,
    pub output_per_1m: f64,
}

#[derive(Clone, Copy, Default)]
pub struct Tokens {
    pub input: i64,
    pub cache_read: i64,
    pub output: i64,
}

impl Model {
    pub fn usd(&self, tokens: Tokens) -> f64 {
        (tokens.input as f64 / 1_000_000.0) * self.input_per_1m
            + (tokens.cache_read as f64 / 1_000_000.0) * self.cache_read_per_1m
            + (tokens.output as f64 / 1_000_000.0) * self.output_per_1m
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct PricingConfig {
    pub version: u64,
    pub updated_at: String,
    pub usd_to_cny: f64,
    pub plan_hint: String,
    pub weekly_quota_usd: QuotaBudget,
    pub reset_tolerance_sec: i64,
    pub models: Vec<Model>,
}

impl PricingConfig {
    pub fn seed(
        usd_to_cny: f64,
        weekly_quota_usd: QuotaBudget,
        tolerance: i64,
    ) -> Result<Self, String> {
        positive(usd_to_cny, "usd_to_cny")?;
        weekly_quota_usd.validate()?;
        validate_tolerance(tolerance)?;
        Ok(Self {
            version: 1,
            updated_at: utc(now_ms()),
            usd_to_cny,
            plan_hint: "Google AI Pro".into(),
            weekly_quota_usd,
            reset_tolerance_sec: tolerance,
            models: default_models(),
        })
    }

    pub fn resolve(&self, model_name: &str) -> &Model {
        let raw = model_name.trim().to_lowercase();
        if !raw.is_empty() && raw != "auto" {
            for profile in self.models.iter().filter(|model| model.key != "default") {
                if raw == profile.key.to_lowercase()
                    || (raw == "gemini-pro-orchestrator" && profile.key == "gemini-4-carbon")
                    || profile
                        .patterns
                        .iter()
                        .any(|pattern| raw.contains(&pattern.to_lowercase()))
                {
                    return profile;
                }
            }
        }
        static FALLBACK: LazyLock<Model> = LazyLock::new(default_model);
        self.models
            .iter()
            .find(|model| model.key == "default")
            .unwrap_or(&FALLBACK)
    }

    pub fn apply(&mut self, patch: ConfigPatch, now: i64) -> Result<(), String> {
        if let Some(value) = patch.usd_to_cny {
            positive(value, "usd_to_cny")?;
            self.usd_to_cny = value;
        }
        if let Some(budget) = patch.weekly_quota_usd {
            budget.validate()?;
            self.weekly_quota_usd = budget;
        }
        if let Some(value) = patch.plan_hint {
            crate::db::validate_metadata([value.as_str()]).map_err(|error| error.to_string())?;
            self.plan_hint = value;
        }
        if let Some(value) = patch.reset_tolerance_sec {
            validate_tolerance(value)?;
            self.reset_tolerance_sec = value;
        }
        if let Some(mut models) = patch.models {
            validate_models(&models)?;
            let mut fallback = models
                .iter()
                .position(|model| model.key.eq_ignore_ascii_case("default"))
                .map(|index| models.remove(index))
                .unwrap_or_else(default_model);
            fallback.key = "default".into();
            models.push(fallback);
            self.models = models;
        }

        self.version = self
            .version
            .checked_add(1)
            .ok_or("pricing version overflow")?;
        self.updated_at = utc(now);
        Ok(())
    }

    pub fn tolerance_ms(&self) -> i64 {
        self.reset_tolerance_sec * 1000
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigPatch {
    #[serde(default, deserialize_with = "provided")]
    pub usd_to_cny: Option<f64>,
    #[serde(default, deserialize_with = "provided")]
    pub weekly_quota_usd: Option<QuotaBudget>,
    #[serde(default, deserialize_with = "provided")]
    pub plan_hint: Option<String>,
    #[serde(default, deserialize_with = "provided")]
    pub reset_tolerance_sec: Option<i64>,
    #[serde(default, deserialize_with = "provided")]
    pub models: Option<Vec<Model>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PricingUpdate {
    #[serde(default, deserialize_with = "provided")]
    pub usd_to_cny: Option<f64>,
    pub models: Vec<Model>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BudgetUpdate {
    pub weekly_quota_usd: QuotaBudget,
    #[serde(default, deserialize_with = "provided")]
    pub plan_hint: Option<String>,
}

fn provided<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn positive(value: f64, field: &str) -> Result<(), String> {
    if !value.is_finite() || value <= 0.0 {
        return Err(format!("{field} must be finite and greater than 0"));
    }
    Ok(())
}

fn validate_tolerance(value: i64) -> Result<(), String> {
    if !(60..=7200).contains(&value) {
        return Err("reset_tolerance_sec must be between 60 and 7200".into());
    }
    Ok(())
}

fn validate_models(models: &[Model]) -> Result<(), String> {
    if models.is_empty() {
        return Err("models must be non-empty".into());
    }
    let mut keys = HashSet::new();
    for model in models {
        crate::db::validate_metadata(
            [model.key.as_str(), model.label.as_str()]
                .into_iter()
                .chain(model.patterns.iter().map(String::as_str)),
        )
        .map_err(|error| error.to_string())?;
        if model.key.trim().is_empty() || !keys.insert(model.key.to_lowercase()) {
            return Err("model keys must be non-empty and unique".into());
        }
        if model
            .patterns
            .iter()
            .any(|pattern| pattern.trim().is_empty())
        {
            return Err("model patterns must be non-empty strings".into());
        }
        if [
            model.input_per_1m,
            model.cache_read_per_1m,
            model.output_per_1m,
        ]
        .into_iter()
        .any(|rate| !rate.is_finite() || rate < 0.0)
        {
            return Err("model rates must be finite and non-negative".into());
        }
    }
    Ok(())
}

fn model(key: &str, label: &str, pool_id: Pool, patterns: &[&str], rates: [f64; 3]) -> Model {
    let [input_per_1m, cache_read_per_1m, output_per_1m] = rates;
    Model {
        key: key.into(),
        label: label.into(),
        pool_id,
        patterns: patterns.iter().map(|pattern| (*pattern).into()).collect(),
        input_per_1m,
        cache_read_per_1m,
        output_per_1m,
    }
}

fn default_model() -> Model {
    model(
        "default",
        "Default (Auto)",
        Pool::Gemini,
        &[],
        [1.5, 0.075, 7.5],
    )
}

fn default_models() -> Vec<Model> {
    use Pool::{ClaudeGpt, Gemini};
    vec![
        model(
            "gemini-4-carbon",
            "Gemini 4 Carbon",
            Gemini,
            &["carbon"],
            [4.0, 0.20, 20.0],
        ),
        model(
            "gemini-4-argon",
            "Gemini 4 Argon",
            Gemini,
            &["argon"],
            [4.0, 0.20, 20.0],
        ),
        model(
            "gemini-4-neon",
            "Gemini 4 Neon",
            Gemini,
            &["neon"],
            [3.0, 0.15, 15.0],
        ),
        model(
            "gemini-4-hydrogen",
            "Gemini 4 Hydrogen",
            Gemini,
            &["hydrogen"],
            [1.5, 0.075, 7.5],
        ),
        model(
            "gemini-3.8-flash",
            "Gemini 3.8 / 3.6 Flash",
            Gemini,
            &["3.8-flash", "3.8 flash", "3.6-flash", "3.6 flash"],
            [0.75, 0.075, 3.75],
        ),
        model(
            "gemini-pro",
            "Gemini 3.1 / 2.5 Pro",
            Gemini,
            &[
                "gemini-3.1-pro",
                "gemini-3",
                "gemini-2.5-pro",
                "pro",
                "ultra",
                "gemini-4",
            ],
            [2.0, 0.20, 12.0],
        ),
        model(
            "gemini-flash",
            "Gemini Flash",
            Gemini,
            &["flash", "lite", "gemini-2.5-flash"],
            [0.30, 0.03, 2.50],
        ),
        model(
            "claude-opus",
            "Claude Opus 5.5",
            ClaudeGpt,
            &["opus"],
            [4.0, 0.20, 20.0],
        ),
        model(
            "claude-sonnet",
            "Claude Sonnet 5.5 / Haiku",
            ClaudeGpt,
            &["claude", "sonnet", "haiku"],
            [2.0, 0.10, 10.0],
        ),
        model(
            "gpt",
            "GPT / o-series / Codex",
            ClaudeGpt,
            &["gpt", "o1", "o3", "o4", "codex"],
            [2.0, 0.10, 10.0],
        ),
        default_model(),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_order_and_calculates_each_token_rate() {
        let mut config = PricingConfig::seed(
            6.66,
            QuotaBudget {
                gemini: 120.0,
                claude_gpt: 120.0,
            },
            600,
        )
        .unwrap();
        let profile = config.resolve("  GEMINI 4 NEON pro ");
        assert_eq!(profile.key, "gemini-4-neon");
        let cost = profile.usd(Tokens {
            input: 12_000,
            cache_read: 180_000,
            output: 2_400,
        });
        assert!((cost - 0.099).abs() < 1e-12);
        assert_eq!(config.resolve("Claude Sonnet Opus").key, "claude-opus");
        assert_eq!(config.resolve("auto").key, "default");
        assert_eq!(config.resolve("").key, "default");
        assert_eq!(config.resolve("unknown").key, "default");
        config.models.clear();
        assert_eq!(config.resolve("unknown").output_per_1m, 7.5);
    }

    #[test]
    fn prices_gemini_variants_and_orchestrators_by_their_matched_profile() {
        let config = PricingConfig::seed(
            6.66,
            QuotaBudget {
                gemini: 120.0,
                claude_gpt: 120.0,
            },
            600,
        )
        .unwrap();
        let tokens = Tokens {
            input: 500_000,
            cache_read: 2_000_000,
            output: 250_000,
        };
        for (name, key, rates, usd) in [
            ("gemini-4-carbon", "gemini-4-carbon", [4.0, 0.20, 20.0], 7.4),
            (
                "gemini-pro-orchestrator",
                "gemini-4-carbon",
                [4.0, 0.20, 20.0],
                7.4,
            ),
            (
                "gemini-pro-orchestrator-argon",
                "gemini-4-argon",
                [4.0, 0.20, 20.0],
                7.4,
            ),
            (
                "gemini-pro-orchestrator-neon",
                "gemini-4-neon",
                [3.0, 0.15, 15.0],
                5.55,
            ),
            (
                "gemini-4-hydrogen",
                "gemini-4-hydrogen",
                [1.5, 0.075, 7.5],
                2.775,
            ),
            (
                "gemini-3.8-flash",
                "gemini-3.8-flash",
                [0.75, 0.075, 3.75],
                1.4625,
            ),
            (
                "Gemini 3.6 Flash",
                "gemini-3.8-flash",
                [0.75, 0.075, 3.75],
                1.4625,
            ),
            (
                "gemini-pro-orchestrator-unclassified",
                "gemini-pro",
                [2.0, 0.20, 12.0],
                4.4,
            ),
            (
                "gemini-2.5-flash",
                "gemini-flash",
                [0.30, 0.03, 2.50],
                0.835,
            ),
        ] {
            let profile = config.resolve(name);
            assert_eq!(profile.key, key, "{name}");
            assert_eq!(profile.pool_id, Pool::Gemini, "{name}");
            assert_eq!(
                [
                    profile.input_per_1m,
                    profile.cache_read_per_1m,
                    profile.output_per_1m
                ],
                rates,
                "{name}"
            );
            assert!((profile.usd(tokens) - usd).abs() < 1e-12, "{name}");
        }
    }
}
