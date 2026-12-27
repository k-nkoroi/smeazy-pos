//! AES-256-GCM Secret Encryption Helper for Local At-Rest Credentials.
//!
//! Used by `sync_engine.rs` and `sync.rs` to encrypt Supabase Auth access & refresh tokens
//! locally inside SQLite (`sync_config`). Preserves the exact KDF domain prefix so previously
//! encrypted local tokens remain seamlessly decryptable across upgrades.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::RngCore;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use sha2::{Digest, Sha256};

const ENC_PREFIX: &str = "enc:v1:";

fn derive_aes_key(master_secret: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    // Preserve original KDF salt so existing encrypted local sync tokens continue decrypting
    hasher.update(b"smeazy-fiscal-byok-v1|");
    hasher.update(master_secret.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest[..32]);
    key
}

/// Encrypt a sensitive local secret (e.g. Supabase Auth access/refresh token) using AES-256-GCM.
pub fn encrypt_secret(master_secret: &str, plaintext: &str) -> Result<String, String> {
    let raw_key = derive_aes_key(master_secret);
    let unbound = UnboundKey::new(&AES_256_GCM, &raw_key)
        .map_err(|_| "Failed to initialize AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);

    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "AES-256-GCM encryption failed".to_string())?;

    let mut combined = Vec::with_capacity(12 + in_out.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&in_out);
    Ok(format!("{}{}", ENC_PREFIX, B64.encode(combined)))
}

/// Decrypt a stored AES-256-GCM secret.
pub fn decrypt_secret(master_secret: &str, stored: &str) -> Result<String, String> {
    let payload_b64 = stored
        .strip_prefix(ENC_PREFIX)
        .ok_or_else(|| "Unsupported secret ciphertext format".to_string())?;
    let combined = B64
        .decode(payload_b64.trim())
        .map_err(|_| "Invalid base64 ciphertext".to_string())?;
    if combined.len() <= 12 + 16 {
        return Err("Ciphertext too short".into());
    }
    let (nonce_bytes, ct) = combined.split_at(12);
    let mut nonce_arr = [0u8; 12];
    nonce_arr.copy_from_slice(nonce_bytes);

    let raw_key = derive_aes_key(master_secret);
    let unbound = UnboundKey::new(&AES_256_GCM, &raw_key)
        .map_err(|_| "Failed to initialize AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(nonce_arr);

    let mut buf = ct.to_vec();
    let pt = key
        .open_in_place(nonce, Aad::empty(), &mut buf)
        .map_err(|_| "Secret decryption failed (invalid key or tampered ciphertext)".to_string())?;
    String::from_utf8(pt.to_vec()).map_err(|_| "Decrypted secret is not UTF-8".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_gcm_encrypt_decrypt_roundtrip_and_tamper_reject() {
        let master = "unit-test-master-secret-at-least-32-chars!!";
        let plain = "sb_refresh_token_secret_123456";
        let ct = encrypt_secret(master, plain).expect("encrypt");
        assert!(ct.starts_with(ENC_PREFIX));
        assert!(!ct.contains(plain));
        assert_eq!(decrypt_secret(master, &ct).expect("decrypt"), plain);
        assert!(decrypt_secret("wrong-master-secret-32-chars-minimum!!", &ct).is_err());
        let mut tampered = ct.clone();
        tampered.push('A');
        assert!(decrypt_secret(master, &tampered).is_err());
    }
}
