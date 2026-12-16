# GitHub Actions pins

Every `uses:` in `.github/workflows/` is pinned to a full commit SHA with a version comment.
The `gh actions-lock` workflow lockfile (`documentation/sdk-publishing.md` section 7 in the
email-awesome-api repository) is generated at the first release, once the repository exists on
GitHub and `gh` is available.

| Action                           | Pinned SHA                               | Version | Used in                                 |
| -------------------------------- | ---------------------------------------- | ------- | --------------------------------------- |
| actions/checkout                 | 3d3c42e5aac5ba805825da76410c181273ba90b1 | v7.0.1  | ci, codeql, release, smoke              |
| actions/setup-node               | 949feb2413d6458794dcd2491c4babbbce0c15c1 | v7.1.0  | ci, release, smoke                      |
| actions/upload-artifact          | cf430e030ddbb5b0abf93d22962f4752f3646cd9 | v7.0.2  | release                                 |
| actions/download-artifact        | 9000827ccba6bdab643e8b6fd33ac0654aef8333 | v8.0.2  | release                                 |
| actions/dependency-review-action | 2031cfc080254a8a887f58cffee85186f0e49e48 | v4.9.0  | ci                                      |
| github/codeql-action/init        | 915412ff23e8b7659517e607487dbeae018f2934 | v4.39.5 | codeql (javascript-typescript, actions) |
| github/codeql-action/analyze     | 915412ff23e8b7659517e607487dbeae018f2934 | v4.39.5 | codeql (javascript-typescript, actions) |
