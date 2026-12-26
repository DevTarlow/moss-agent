use keyring::Entry;

const KEYRING_SERVICE: &str = "com.moss.agent";

pub struct SecretVault;

impl Default for SecretVault {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretVault {
    pub fn new() -> Self {
        Self
    }

    pub fn resolve(&self, reference: Option<&str>) -> Option<String> {
        let trimmed = reference?.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(var_name) = trimmed.strip_prefix("env:") {
            let name = var_name.trim();
            if name.is_empty() {
                return None;
            }
            return std::env::var(name).ok().filter(|v| !v.is_empty());
        }
        if let Some(key) = trimmed.strip_prefix("keychain:") {
            let k = key.trim();
            if k.is_empty() {
                return None;
            }
            let entry = Entry::new(KEYRING_SERVICE, k).ok()?;
            return entry.get_password().ok().filter(|v| !v.is_empty());
        }
        None
    }

    pub fn set(&self, key: &str, plaintext: &str) -> Result<String, String> {
        let entry = Entry::new(KEYRING_SERVICE, key).map_err(|_| {
            "OS keychain encryption is not available on this machine. Reference an environment variable as env:MY_API_KEY instead.".to_string()
        })?;
        entry.set_password(plaintext).map_err(|_| {
            "OS keychain encryption is not available on this machine. Reference an environment variable as env:MY_API_KEY instead.".to_string()
        })?;
        Ok(format!("keychain:{key}"))
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        if let Ok(entry) = Entry::new(KEYRING_SERVICE, key) {
            let _ = entry.delete_credential();
        }
        Ok(())
    }

    pub async fn resolve_async(&self, reference: Option<String>) -> Option<String> {
        let trimmed = reference?.trim().to_string();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(var_name) = trimmed.strip_prefix("env:") {
            let name = var_name.trim();
            if name.is_empty() {
                return None;
            }
            return std::env::var(name).ok().filter(|v| !v.is_empty());
        }
        if let Some(key) = trimmed.strip_prefix("keychain:") {
            let k = key.trim().to_string();
            if k.is_empty() {
                return None;
            }
            return tokio::task::spawn_blocking(move || {
                let entry = Entry::new(KEYRING_SERVICE, &k).ok()?;
                entry.get_password().ok().filter(|v| !v.is_empty())
            })
            .await
            .ok()
            .flatten();
        }
        None
    }

    pub async fn set_async(&self, key: String, plaintext: String) -> Result<String, String> {
        tokio::task::spawn_blocking(move || {
            let entry = Entry::new(KEYRING_SERVICE, &key).map_err(|_| {
                "OS keychain encryption is not available on this machine. Reference an environment variable as env:MY_API_KEY instead.".to_string()
            })?;
            entry.set_password(&plaintext).map_err(|_| {
                "OS keychain encryption is not available on this machine. Reference an environment variable as env:MY_API_KEY instead.".to_string()
            })?;
            Ok(format!("keychain:{key}"))
        })
        .await
        .map_err(|_| "OS keychain operation failed.".to_string())?
    }

    pub async fn delete_async(&self, key: String) -> Result<(), String> {
        tokio::task::spawn_blocking(move || {
            if let Ok(entry) = Entry::new(KEYRING_SERVICE, &key) {
                let _ = entry.delete_credential();
            }
            Ok(())
        })
        .await
        .map_err(|_| "OS keychain operation failed.".to_string())?
    }
}
