`cogmo setup` asks which type of key signs the coding pipeline's commits: ECDSA P-384 (the default), ECDSA P-521, RSA-4096, or the post-quantum hybrid ML-DSA-44 + Ed25519. Non-interactive setup reads it from `COGMO_GITHUB_SIGNING_KEY_TYPE`. Plain Ed25519, which NIST deprecated, is no longer offered; a stored Ed25519 identity keeps signing, with no migration.

The wizard can replace the signing key and keep the stored PAT. The old key stays in use until the operator says the new one is installed on GitHub.

GitHub doesn't accept the hybrid (`ssh-mldsa44-ed25519`) yet, so its commits show as unverified, and setup says so. Signing with it takes OpenSSH 10.6 or later: the devbase image carries an `ssh-keygen` from Debian's backports, and a task on an image that can't sign with the key fails before its session starts, naming the key type and the version.
