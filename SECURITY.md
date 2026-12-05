# Security

Pi Console runs a local server that can start Pi sessions, run shell commands through Pi, and read and write your
Pi credentials. A flaw in it can let another program or another account on the same computer act as you, so reports
are welcome.

## Reporting a problem

Report it privately: on this repository's **Security** tab, choose **Report a vulnerability**. Please don't open a
public issue, pull request or discussion for it.

Include what you can of:

- what an attacker can do, and from where (a web page, another local program, another account on the computer);
- the steps or a proof of concept;
- the Pi Console version or commit, the OS, and the Pi version.

This is a volunteer project. A report gets a reply as soon as the maintainer can manage. A fix comes before any
public description, and you are credited in the advisory unless you ask not to be.

## Supported versions

Only the latest release gets security fixes.

## What the design relies on

These are the protections a report is most likely to break; see **Safety** and **Access link** in the README.

- The server listens on 127.0.0.1 only, answers only a local `Host`, and refuses cross-site requests.
- Every `/api/` request needs the access token, which is kept in a file only you can open. The desktop app checks
  that the server knows the token (an HMAC of a fresh nonce) before it sends it or opens a window.
- Pages get a Content-Security-Policy that blocks remote images, scripts and framing.
- API keys go to the OS secret store, and a key never goes on a command line. Keys and other secrets shown in the
  page are masked.

Out of scope: an attacker who already runs code as you, or as an administrator, on the same computer. Plugins also
run with your rights (see **Plugins** in the README).
