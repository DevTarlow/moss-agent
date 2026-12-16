use crate::model::profiles::{profile_for, reference_model};
use crate::protocol::{ModelProfile, ModelStatus, ReferenceServer, SetupCheck, SetupReport};
use crate::tools::limits::read_limit_bytes;

const SMALL_WINDOW: u64 = 4096;

fn severity_rank(state: &str) -> u8 {
    match state {
        "problem" => 0,
        "warn" => 1,
        "unknown" => 2,
        _ => 3,
    }
}

pub fn setup_report(status: &ModelStatus, mode_name: Option<&str>) -> SetupReport {
    let profile = profile_for(status.model.as_deref());
    let mode = profile.as_ref().and_then(|p| {
        let key = mode_name.unwrap_or(&p.default_mode);
        p.modes
            .get(key)
            .or_else(|| p.modes.get(&p.default_mode))
            .cloned()
    });
    let read_limit = read_limit_bytes(status.context_tokens) as u64;
    let mut checks = vec![
        reachable(status),
        model_line(status, profile.as_ref()),
    ];

    if status.ok {
        checks.extend(window_lines(status, read_limit));
        checks.push(tools_line(status));
        checks.push(sampling_line(status, profile.as_ref()));
    }

    checks.push(SetupCheck {
        id: "read-limit".to_string(),
        owner: "app".to_string(),
        state: "ok".to_string(),
        title: format!("A read returns at most {} KB", (read_limit + 512) / 1024),
        detail: "The cap follows the window, so one read cannot ask for more than a turn can hold. A cut read says how much it kept.".to_string(),
        fix: None,
    });
    checks.push(SetupCheck {
        id: "compaction".to_string(),
        owner: "app".to_string(),
        state: "ok".to_string(),
        title: "A conversation that outgrows the window is summarised".to_string(),
        detail: "Between turns, as a new line in the log — never by rewriting it, so a card raised before a summary is still answerable after one.".to_string(),
        fix: None,
    });

    checks.sort_by_key(|c| severity_rank(&c.state));
    let ref_model = reference_model();
    SetupReport {
        checks,
        profile,
        mode,
        read_limit,
        start: ReferenceServer {
            label: ref_model.label,
            command: ref_model.server.command,
            notes: ref_model.server.notes,
        },
    }
}

fn reachable(status: &ModelStatus) -> SetupCheck {
    if status.ok {
        return SetupCheck {
            id: "reachable".to_string(),
            owner: "app".to_string(),
            state: "ok".to_string(),
            title: "The server answered".to_string(),
            detail: format!("It is at {}, and this app starts and stops nothing there.", status.url),
            fix: None,
        };
    }
    let err_part = match status.error.as_deref() {
        Some(e) => format!(": {e}."),
        None => ".".to_string(),
    };
    SetupCheck {
        id: "reachable".to_string(),
        owner: "person".to_string(),
        state: "problem".to_string(),
        title: "Nothing answered at that address".to_string(),
        detail: format!("Nothing answered at {}{err_part}", status.url),
        fix: Some("Start a model server, then press Test connection again. Below is the one this app is built around, ready to paste; any server that speaks the OpenAI API will do instead.".to_string()),
    }
}

fn model_line(status: &ModelStatus, profile: Option<&ModelProfile>) -> SetupCheck {
    if !status.ok {
        return SetupCheck {
            id: "model".to_string(),
            owner: "person".to_string(),
            state: "unknown".to_string(),
            title: "The model is unknown until the server answers".to_string(),
            detail: "This line is what the server reports it loaded, not a setting.".to_string(),
            fix: None,
        };
    }
    let Some(model_name) = status.model.as_deref() else {
        return SetupCheck {
            id: "model".to_string(),
            owner: "person".to_string(),
            state: "unknown".to_string(),
            title: "The server did not name its model".to_string(),
            detail: "Turns still run, and no sampling profile is applied, so the server’s own settings stand.".to_string(),
            fix: None,
        };
    };
    let Some(prof) = profile else {
        return SetupCheck {
            id: "model".to_string(),
            owner: "person".to_string(),
            state: "unknown".to_string(),
            title: format!("{model_name} — this app has no profile for that model"),
            detail: "It will work, and it is sent no sampling at all: your server’s settings decide how it answers. Nothing here is a refusal.".to_string(),
            fix: None,
        };
    };
    SetupCheck {
        id: "model".to_string(),
        owner: "app".to_string(),
        state: "ok".to_string(),
        title: format!("{} — the model this app is tuned for", prof.label),
        detail: format!("A turn sends {}’s own sampling, from its authors’ notes.", prof.label),
        fix: None,
    }
}

fn window_lines(status: &ModelStatus, read_limit: u64) -> Vec<SetupCheck> {
    let Some(window) = status.context_tokens else {
        return vec![SetupCheck {
            id: "window".to_string(),
            owner: "person".to_string(),
            state: "unknown".to_string(),
            title: "The window is unknown".to_string(),
            detail: "This build assumes 32,768 tokens and compacts earlier than it needs to.".to_string(),
            fix: Some("Start the server with -c 32768, or see the command below.".to_string()),
        }];
    };
    if status.context_source.as_deref() == Some("settings") {
        return vec![SetupCheck {
            id: "window".to_string(),
            owner: "person".to_string(),
            state: "warn".to_string(),
            title: format!("{window} tokens, but that is this app’s assumption"),
            detail: "The server did not report a window, so this number is the fallback. A server that reports one is read from /props.".to_string(),
            fix: Some("Start the server with -c and a size your machine can hold.".to_string()),
        }];
    }
    if window < SMALL_WINDOW {
        return vec![SetupCheck {
            id: "window".to_string(),
            owner: "person".to_string(),
            state: "warn".to_string(),
            title: format!("{window} tokens is a very small window"),
            detail: format!("A read is capped at {} KB here, and a conversation will reach a summary quickly.", (read_limit + 512) / 1024),
            fix: Some("Raise -c if there is memory for it.".to_string()),
        }];
    }
    vec![SetupCheck {
        id: "window".to_string(),
        owner: "app".to_string(),
        state: "ok".to_string(),
        title: format!("{window} tokens, reported by the server"),
        detail: "Every limit that depends on the window is taken from here, so nothing has to be kept in step by hand.".to_string(),
        fix: None,
    }]
}

fn tools_line(status: &ModelStatus) -> SetupCheck {
    match status.tools {
        None => SetupCheck {
            id: "tools".to_string(),
            owner: "person".to_string(),
            state: "unknown".to_string(),
            title: "The template’s tool support is unknown".to_string(),
            detail: "The server did not say, so a turn may be offered tools it cannot call.".to_string(),
            fix: Some("Start the server with --jinja and check again.".to_string()),
        },
        Some(false) => SetupCheck {
            id: "tools".to_string(),
            owner: "person".to_string(),
            state: "problem".to_string(),
            title: "This template cannot render tool calls".to_string(),
            detail: "The agent will answer in prose and never touch a file. This is the app’s hardest failure to notice, because everything else looks fine.".to_string(),
            fix: Some("Start the server with --jinja, and use a model whose template renders tools.".to_string()),
        },
        Some(true) => SetupCheck {
            id: "tools".to_string(),
            owner: "app".to_string(),
            state: "ok".to_string(),
            title: "The template renders tool calls".to_string(),
            detail: "A turn can read, write and search, with the cards it needs to be safe.".to_string(),
            fix: None,
        },
    }
}

fn sampling_line(status: &ModelStatus, profile: Option<&ModelProfile>) -> SetupCheck {
    let Some(min_p) = status.sampling.as_ref().and_then(|s| s.min_p) else {
        return SetupCheck {
            id: "sampling".to_string(),
            owner: if profile.is_none() { "person" } else { "app" }.to_string(),
            state: "unknown".to_string(),
            title: "The server’s default sampling is unknown".to_string(),
            detail: if profile.is_none() {
                "This app sent no sampling, because it has no profile for that model."
            } else {
                "Few servers report it. A turn still sends the model’s own numbers, so this only affects what the server does on its own."
            }
            .to_string(),
            fix: None,
        };
    };
    if min_p > 0.0 {
        return SetupCheck {
            id: "sampling".to_string(),
            owner: "person".to_string(),
            state: "warn".to_string(),
            title: format!("The server’s default min_p is {min_p}"),
            detail: "llama.cpp ships 0.05, and this model repeats itself at that value. A turn sends min_p 0 so the app is not affected, but anything else talking to this server will be.".to_string(),
            fix: Some("Restart the server with --min-p 0.".to_string()),
        };
    }
    SetupCheck {
        id: "sampling".to_string(),
        owner: "person".to_string(),
        state: "ok".to_string(),
        title: "The server’s default min_p is 0".to_string(),
        detail: "Nothing repeats itself on account of it, and a turn sends the model’s own numbers anyway.".to_string(),
        fix: None,
    }
}
