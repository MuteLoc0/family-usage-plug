mod api;
mod archive;
mod config;
mod cycle;
mod db;
mod merge;
mod pricing;
mod summary;

use std::{error::Error, net::SocketAddr};

fn main() {
    if let Err(error) = run() {
        eprintln!("agy-family-usage-server: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn Error + Send + Sync>> {
    if std::env::args().nth(1).as_deref() == Some("merge-member") {
        return merge::run();
    }
    let Some(config) = config::RuntimeConfig::load()? else {
        return Ok(());
    };
    let state = api::State::open(&config)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(4)
        .build()?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind(&config.bind).await?;
        eprintln!("Listening on {}", listener.local_addr()?);

        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        axum::serve(
            listener,
            api::router(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
        })
        .await?;
        Ok(())
    })
}
