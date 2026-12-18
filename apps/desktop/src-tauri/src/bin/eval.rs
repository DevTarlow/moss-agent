//! CLI runner for the Moss Agent live-model evaluation suite.

use std::path::PathBuf;
use std::time::Duration;

use moss_agent_lib::eval::{eval_jobs, format_report, run_suite_with_options};

fn print_help() {
    println!(
        "Usage: eval [OPTIONS]\n\n\
         Options:\n  \
           --url <URL>       OpenAI-compatible /v1 base URL (default: MOSS_EVAL_URL or http://127.0.0.1:8080/v1)\n  \
           --only <SUBSTR>   Run only jobs whose id contains SUBSTR\n  \
           --runs <N>        Run each matching job N times (default: 1)\n  \
           --timeout <SECS>  Per-turn timeout in seconds (default: 120)\n  \
           --save-dir <DIR>  Save report.json and raw trajectories under DIR\n  \
           --list            List available eval jobs and exit\n  \
           --json            Print the full report as JSON\n  \
           -h, --help        Show this help"
    );
}

#[tokio::main]
async fn main() {
    let mut url = std::env::var("MOSS_EVAL_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:8080/v1".to_string());
    let mut only: Option<String> = None;
    let mut runs: usize = 1;
    let mut timeout_secs: u64 = 120;
    let mut save_dir: Option<PathBuf> = None;
    let mut list_only = false;
    let mut as_json = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--url" => {
                let Some(val) = args.next() else {
                    eprintln!("--url requires a value");
                    std::process::exit(2);
                };
                url = val;
            }
            "--only" => {
                let Some(val) = args.next() else {
                    eprintln!("--only requires a job name");
                    std::process::exit(2);
                };
                only = Some(val);
            }
            "--runs" => {
                let Some(val) = args.next() else {
                    eprintln!("--runs requires an integer");
                    std::process::exit(2);
                };
                runs = val.parse().unwrap_or_else(|_| {
                    eprintln!("invalid --runs value: {val}");
                    std::process::exit(2);
                });
                if runs == 0 {
                    eprintln!("--runs must be at least 1");
                    std::process::exit(2);
                }
            }
            "--timeout" => {
                let Some(val) = args.next() else {
                    eprintln!("--timeout requires seconds");
                    std::process::exit(2);
                };
                timeout_secs = val.parse().unwrap_or_else(|_| {
                    eprintln!("invalid --timeout value: {val}");
                    std::process::exit(2);
                });
            }
            "--save-dir" => {
                let Some(val) = args.next() else {
                    eprintln!("--save-dir requires a directory path");
                    std::process::exit(2);
                };
                save_dir = Some(PathBuf::from(val));
            }
            "--list" => list_only = true,
            "--json" => as_json = true,
            "-h" | "--help" => {
                print_help();
                return;
            }
            other => {
                eprintln!("Unknown argument: {other}");
                print_help();
                std::process::exit(2);
            }
        }
    }

    if list_only {
        for job in eval_jobs() {
            println!("{:<24} {}", job.id, job.description);
        }
        return;
    }

    match run_suite_with_options(
        &url,
        only.as_deref(),
        runs,
        Duration::from_secs(timeout_secs),
        save_dir.as_deref(),
    )
    .await
    {
        Ok(report) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                print!("{}", format_report(&report));
            }
            if report.passed != report.total {
                std::process::exit(1);
            }
        }
        Err(err) => {
            eprintln!("eval failed: {err}");
            std::process::exit(1);
        }
    }
}
