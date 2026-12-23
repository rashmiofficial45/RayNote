use minisign_verify::{PublicKey, Signature};
use std::{env, fs, process::ExitCode};

fn matches_version(comment: &str, expected: &str) -> bool {
    let mut versions = comment
        .split('\t')
        .filter_map(|field| field.strip_prefix("version:"));
    !expected.is_empty() && versions.next() == Some(expected) && versions.next().is_none()
}

fn verify() -> Result<(), String> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [archive, key_file, signature_file, version] = args.as_slice() else {
        return Err("Usage: verify-updater ARCHIVE PUBLIC_KEY_FILE SIGNATURE_FILE VERSION".into());
    };
    let version = version.to_str().ok_or("Expected a UTF-8 version")?;
    let key = PublicKey::from_file(key_file).map_err(|e| format!("Invalid public key: {e}"))?;
    let signature =
        Signature::from_file(signature_file).map_err(|e| format!("Invalid signature file: {e}"))?;
    let data = fs::read(archive).map_err(|e| format!("Cannot read updater archive: {e}"))?;

    // Require modern Minisign signatures. Only read the version after the
    // verifier has authenticated both the archive and the trusted comment.
    key.verify(&data, &signature, false)
        .map_err(|e| format!("Updater verification failed: {e}"))?;
    if !matches_version(signature.trusted_comment(), version) {
        return Err("The signature must bind exactly one matching release version".into());
    }
    Ok(())
}

fn main() -> ExitCode {
    match verify() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::matches_version;

    #[test]
    fn requires_one_exact_signed_version() {
        let version = "0.1.14";
        assert!(matches_version("timestamp:123\tversion:0.1.14", version));
        for invalid in [
            "",
            "file:version:0.1.14",
            "version:0.1.140",
            "version:0.1.14\tversion:0.1.14",
            "version:0.1.13\tversion:0.1.14",
            "version:0.1.14\tversion:0.1.13",
        ] {
            assert!(!matches_version(invalid, version));
        }
    }
}
