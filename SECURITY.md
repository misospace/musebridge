# Security Policy

## Reporting a vulnerability

Report suspected security vulnerabilities privately through **GitHub Private
Vulnerability Reporting**, which is enabled for this repository: open the
repository's **Security** tab and choose **Report a vulnerability**.

Do not open a public issue, discussion, or pull request with exploit details,
and do not disclose details publicly until a coordinated disclosure date has
been agreed where practical.

Reports are acknowledged within **3 business days** and receive an initial
triage or status response within **7 business days**. Remediation and
disclosure are coordinated privately with the reporter. Resolution time
depends on severity and complexity, so no fixed patch deadline is promised.

## Supported versions

- The `main` branch is supported.
- The published GHCR image `ghcr.io/misospace/marketplace-mcp` is supported:
  the `main`, semantic version, and SHA image tags. Older images are not
  guaranteed security fixes.

## Scope

Musebridge is a Node.js monorepo. Its marketplace service is a Model Context
Protocol server. The default fixture backend returns synthetic listings and
makes no remote requests. An explicitly selected Facebook backend supports
search and listing fetch through a persistent browser session. The opt-in
Messenger scope adds one write-class tool, `messenger_send`, gated by a
single-use, issuer-signed approval grant. The write path is not
production-enabled.

Reports that cross a security boundary are in scope, for example:

- approval grant bypass, replay, or forgery that lets a write tool run
  without a valid grant;
- `messenger_send` sending messages outside an approved thread or scope;
- leakage of Facebook session credentials or tokens into logs, tool output,
  or MCP responses;
- MCP tool input crossing a boundary into unauthorized remote action or
  local file access.

The distinction is impact, not whether a model was involved. Tool output that
looks wrong but stays inside the approved scope is not a security
vulnerability. Action that crosses an authorization or credential boundary
is.

## Not security vulnerabilities

These belong in normal GitHub issues instead:

- inaccurate synthetic fixture data;
- ordinary CI failures;
- feature requests;
- ordinary bugs with no security impact.
