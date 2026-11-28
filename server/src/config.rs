use std::{collections::BTreeMap, env, path::PathBuf};

use crate::pricing::{PricingConfig, QuotaBudget};

pub struct RuntimeConfig {
    pub bind: String,
    pub data_dir: PathBuf,
    pub token: String,
    pub pricing: PricingConfig,
}

const FLAGS: [(&str, &str, &str); 7] = [
    ("--bind", "FAMILY_USAGE_BIND", "0.0.0.0:8787"),
    ("--data-dir", "FAMILY_USAGE_DATA_DIR", "./data"),
    ("--token", "FAMILY_USAGE_TOKEN", ""),
    (
        "--gemini-weekly-usd",
        "FAMILY_USAGE_GEMINI_WEEKLY_USD",
        "120.0",
    ),
    (
        "--claude-weekly-usd",
        "FAMILY_USAGE_CLAUDE_WEEKLY_USD",
        "120.0",
    ),
    ("--usd-to-cny", "FAMILY_USAGE_USD_TO_CNY", "7.25"),
    (
        "--reset-tolerance-sec",
        "FAMILY_USAGE_RESET_TOLERANCE_SEC",
        "600",
    ),
];

impl RuntimeConfig {
    pub fn load() -> Result<Option<Self>, String> {
        let mut overrides = BTreeMap::new();
        let mut allow_dev = false;
        let mut args = env::args().skip(1);
        while let Some(arg) = args.next() {
            if arg == "--help" || arg == "-h" {
                println!("Usage: agy-family-usage-server [OPTIONS]");
                for (flag, variable, default) in FLAGS {
                    if default.is_empty() {
                        println!("  {flag} VALUE ({variable}, required)");
                    } else {
                        println!("  {flag} VALUE ({variable}, default {default})");
                    }
                }
                println!(
                    "  --allow-insecure-dev-token (use dev-token when no token is configured)"
                );
                return Ok(None);
            }
            if arg == "--version" || arg == "-V" {
                println!("agy-family-usage-server {}", env!("CARGO_PKG_VERSION"));
                return Ok(None);
            }
            if arg == "--allow-insecure-dev-token" {
                allow_dev = true;
                continue;
            }
            let (flag, inline) = arg
                .split_once('=')
                .map_or((arg.as_str(), None), |(key, value)| (key, Some(value)));
            let Some(&(key, _, _)) = FLAGS.iter().find(|(key, _, _)| *key == flag) else {
                return Err(format!("unknown option {flag}; see --help"));
            };
            let value = inline
                .map(str::to_owned)
                .or_else(|| args.next().filter(|value| !value.starts_with("--")))
                .ok_or_else(|| format!("{flag} requires a value"))?;
            overrides.insert(key, value);
        }

        let mut values = BTreeMap::new();
        for (flag, variable, default) in FLAGS {
            let value = match overrides.remove(flag) {
                Some(value) => value,
                None => match env::var(variable) {
                    Ok(value) => value,
                    Err(env::VarError::NotPresent) => default.to_owned(),
                    Err(env::VarError::NotUnicode(_)) => {
                        return Err(format!("{variable} must contain valid UTF-8"));
                    }
                },
            };
            values.insert(flag, value);
        }

        let mut token = values.remove("--token").unwrap();
        if token.is_empty() {
            if !allow_dev {
                return Err("set --token or FAMILY_USAGE_TOKEN, or pass --allow-insecure-dev-token for local testing".into());
            }
            token = "dev-token".into();
        }
        if !token.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err("the group token must contain only visible ASCII characters".into());
        }

        let number = |flag: &str| {
            values[flag]
                .parse::<f64>()
                .map_err(|_| format!("{flag} requires a number"))
        };
        let budget = QuotaBudget {
            gemini: number("--gemini-weekly-usd")?,
            claude_gpt: number("--claude-weekly-usd")?,
        };
        let rate = number("--usd-to-cny")?;
        let tolerance = values["--reset-tolerance-sec"]
            .parse()
            .map_err(|_| "--reset-tolerance-sec requires an integer")?;
        let pricing = PricingConfig::seed(rate, budget, tolerance)?;

        Ok(Some(Self {
            bind: values.remove("--bind").unwrap(),
            data_dir: values.remove("--data-dir").unwrap().into(),
            token,
            pricing,
        }))
    }
}
