# Security Policy

## Supported versions

Security fixes are provided for the latest minor release (`0.x` latest tag) on the `main` branch.

## Reporting a vulnerability

Please **do not open a public issue** for exploitable vulnerabilities (authentication bypass, cross-repository IDOR, branch-protection bypass, path/symlink escape, unintended credential leakage, or remote command execution).

Use GitHub's private vulnerability reporting:

**https://github.com/Jedi-ming/vibegit/security/advisories/new**

Include reproduction steps, required user role/permissions, impact, and (ideally) a minimal test case. We will acknowledge receipt and coordinate remediation and disclosure. Please give maintainers reasonable time to investigate before public disclosure.

## Important trust and deployment boundaries

VibeGit is Git-native self-hosted software. Operators must understand these boundaries before exposing an instance to third parties:

1. **Built-in CI runner**: `run` steps execute in host `/bin/sh` on the server. VibeGit applies environment-variable allowlisting, workspace path checks, timeouts and process-group cleanup, **but not container or microVM isolation**. Do not enable the host runner for untrusted multi-tenant code; connect an external container-isolated CI system via commit statuses / Check Runs.
2. **Agent `command` execution**: Starting an agent with an immediate `command` runs on the host worktree and is restricted to repository admins. Treat repository admin as equivalent to code-execution privilege on a trusted host runner.
3. **SSH**: SSH transport uses your system OpenSSH `sshd` plus the included forced-command bridge (`bin/vg-ssh.js`). Restrict `authorized_keys` options to the generated forced-command lines and run the bridge under a dedicated non-root OS user.
4. **Network exposure**: Run behind HTTPS (Caddy/Nginx), set strong `VIBEGIT_SECRET` (>=24 chars) and `VIBEGIT_ADMIN_PASSWORD` (>=12 chars), bind to loopback behind a reverse proxy, and restrict Webhook URLs if internal network SSRF is a concern.
5. **Repository CI runner safety in VibeGit itself**: Keep CI disabled or isolated for repositories accepting anonymous/untrusted code pushes that include workflow files.
