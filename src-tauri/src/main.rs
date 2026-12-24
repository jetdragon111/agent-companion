// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn attach_parent_console_if_needed() {
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> i32;
    }
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

#[cfg(not(windows))]
fn attach_parent_console_if_needed() {}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--hook") {
        agent_companion_lib::hook::run_hook_cli();
        return;
    }

    if args.iter().any(|a| a == "--hook-codex") {
        agent_companion_lib::hook::run_codex_hook_cli();
        return;
    }

    if args.iter().any(|a| a == "--install-hook") {
        attach_parent_console_if_needed();
        match agent_companion_lib::hook::install_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--uninstall-hook") {
        attach_parent_console_if_needed();
        match agent_companion_lib::hook::uninstall_global_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--install-codex-hook") {
        attach_parent_console_if_needed();
        match agent_companion_lib::hook::install_codex_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--uninstall-codex-hook") {
        attach_parent_console_if_needed();
        match agent_companion_lib::hook::uninstall_codex_hook() {
            Ok(msg) => println!("{msg}"),
            Err(err) => {
                eprintln!("[error] {err}");
                std::process::exit(1);
            }
        }
        return;
    }

    agent_companion_lib::run();
}
