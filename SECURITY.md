# Security policy

Cinder guards application data, sign-in and file storage.
We take reports seriously and ask you to tell us privately first.

## Reporting a vulnerability

**Do not open a public GitHub issue, discussion or pull request for a security problem.**

Report it in one of these ways:

- Email **moe@convocore.app**
- Or use GitHub's private vulnerability reporting ("Report a vulnerability" on the Security tab of this repository) once it is enabled.

Please include:

- the affected package and version or commit;
- a description of the problem and its impact;
- steps or a proof of concept to reproduce it;
- any known workaround.

## What to expect

- We acknowledge your report within 3 working days.
- We send a first assessment within 7 working days.
- We aim to release a fix within 90 days, sooner for critical issues, and we will keep you informed.
- We credit reporters in the release notes unless you ask us not to.

Please give us reasonable time to fix the issue before any public disclosure, and do not access, modify or delete data that is not yours while testing.
Testing against any deployment you do not own, including services run by the maintainers, is not authorized.

## Supported versions

Cinder is pre-1.0.
Only the latest released minor version receives security fixes.

## Scope

In scope: code in this repository, including the WebSocket gateway, REST server, policy engine, auth server, storage signed URLs and the migration tools.

Out of scope: vulnerabilities in third-party dependencies that are already public (report those upstream), misconfiguration of your own deployment, and denial of service by sheer traffic volume.
