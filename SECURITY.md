# Security Policy

## Supported versions

Only the latest commit on `main` is supported. There are no maintained release branches.

## Reporting a vulnerability

Please do not open a public issue for security problems. Instead, use
GitHub's private vulnerability reporting for this repository
(**Security → Report a vulnerability**), or contact the maintainer through
GitHub if that is not available to you.

Include what you found, how to reproduce it, and what an attacker could do
with it. You should get a reply within a few days.

## Scope notes

- The site is a static frontend plus a small data layer over public
  realtime feeds; it holds no user accounts and no personal data.
- If you find a way to inject content into the page through feed data
  (vehicle or stop names are third-party strings), that is in scope.
