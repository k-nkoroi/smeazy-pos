//! SMEazy POS API: Windows sidecar binary. All logic lives in lib.rs.

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    smeazy_api::start_server().await
}
