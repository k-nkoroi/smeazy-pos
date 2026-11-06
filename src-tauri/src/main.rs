// SMEazy POS — Tauri 2 desktop binary entry point
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    smeazy_pos_app_lib::run();
}