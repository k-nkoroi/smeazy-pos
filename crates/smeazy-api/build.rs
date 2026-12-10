fn main() {
    // Ensure Cargo re-runs sqlx::migrate!("../../migrations") whenever a migration is added.
    println!("cargo:rerun-if-changed=../../migrations");
}
