// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--hook") {
        mecha_shark_companion_lib::hook::run_hook_cli();
        return;
    }

    if args.iter().any(|a| a == "--install-hook") {
        match mecha_shark_companion_lib::hook::install_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--uninstall-hook") {
        match mecha_shark_companion_lib::hook::uninstall_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    mecha_shark_companion_lib::run();
}
