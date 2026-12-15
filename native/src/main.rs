// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod bridge;
pub mod hook;
mod manifest;
mod math;
mod platform;
mod renderer;
mod rig;
mod sfx;
mod skins;
mod ui;
mod uia_watcher;
mod vfx;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--hook") {
        hook::run_hook_cli();
        return;
    }

    if args.iter().any(|a| a == "--install-hook") {
        match hook::install_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--uninstall-hook") {
        match hook::uninstall_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    app::run_native_app();
}
