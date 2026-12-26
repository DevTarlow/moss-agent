use std::collections::HashMap;

use crate::protocol::{ModelProfile, ModelServerInfo, Sampling, SamplingModeInfo};

pub fn reference_model() -> ModelProfile {
    let mut modes = HashMap::new();
    modes.insert(
        "thinking".to_string(),
        SamplingModeInfo {
            label: "Thinking".to_string(),
            note: "The model reasons before it answers. Best for anything that needs a plan or a tool.".to_string(),
            sampling: Sampling {
                temperature: Some(1.0),
                top_p: Some(0.95),
                min_p: Some(0.0),
                top_k: None,
                repeat_penalty: None,
            },
        },
    );
    modes.insert(
        "creative".to_string(),
        SamplingModeInfo {
            label: "Creative".to_string(),
            note: "For prose, names and wording, where a flatter answer is the wrong one.".to_string(),
            sampling: Sampling {
                temperature: Some(0.7),
                top_p: Some(0.95),
                min_p: Some(0.0),
                top_k: None,
                repeat_penalty: Some(1.05),
            },
        },
    );
    modes.insert(
        "direct".to_string(),
        SamplingModeInfo {
            label: "Direct".to_string(),
            note: "Skips the reasoning block. Faster for a question with one right answer.".to_string(),
            sampling: Sampling {
                temperature: Some(0.7),
                top_p: Some(0.8),
                min_p: Some(0.0),
                top_k: Some(20),
                repeat_penalty: None,
            },
        },
    );
    ModelProfile {
        id: "minicpm5-15b-a2p5b".to_string(),
        label: "MiniCPM5 15B A2.5B".to_string(),
        match_fragments: vec!["minicpm5".to_string(), "minicpm-5".to_string()],
        default_mode: "thinking".to_string(),
        modes,
        server: ModelServerInfo {
            command: "llama-server -m MiniCPM5-15B-A2.5B-Q4_K_M.gguf -a MiniCPM5-15B-A2.5B --port 8080 -ngl 99 -fa on --min-p 0 -c 32768 --jinja".to_string(),
            notes: vec![
                "`--min-p 0` is not optional. llama.cpp’s own default is 0.05, and this model repeats itself at that value.".to_string(),
                "`--jinja` is what lets the template render tool calls. Without it a request that carries tools is refused outright.".to_string(),
                "`-c` is the window, and it is what your free memory decides: the Q4_K_M weights are 8.49 GiB, and the cache comes out of what is left.".to_string(),
                "Tool calls need a llama.cpp build with the MiniCPM5 XML tool parser. A stock build without it answers prose where a call was wanted.".to_string(),
            ],
        },
    }
}

pub fn profile_for(model: Option<&str>) -> Option<ModelProfile> {
    let name = model?.to_lowercase();
    let ref_model = reference_model();
    if ref_model
        .match_fragments
        .iter()
        .any(|frag| name.contains(frag))
    {
        Some(ref_model)
    } else {
        None
    }
}

pub fn sampling_for(model: Option<&str>, mode: Option<&str>) -> Option<Sampling> {
    let profile = profile_for(model)?;
    if let Some(m) = mode.and_then(|k| profile.modes.get(k)) {
        return Some(m.sampling.clone());
    }
    profile
        .modes
        .get(&profile.default_mode)
        .map(|m| m.sampling.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn min_p_zero_survives_serialization_and_unknown_omits_sampling() {
        let s = sampling_for(Some("MiniCPM5-15B-A2.5B"), Some("thinking"))
            .expect("known profile");
        assert_eq!(s.min_p, Some(0.0));
        let json = serde_json::to_value(&s).expect("serialize sampling");
        assert_eq!(json.get("minP").and_then(|v| v.as_f64()), Some(0.0));
        assert!(sampling_for(Some("some-unknown-model-7b"), Some("thinking")).is_none());
        assert!(sampling_for(None, None).is_none());
    }
}
